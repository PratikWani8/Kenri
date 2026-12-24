"use client";

import { useCallback, useEffect, useState, type RefObject } from "react";
import {
  VAULT_VERSION_DUAL,
  VAULT_VERSION_DUAL_AAD,
  decryptVault,
  decryptVaultDualSlotWithPassphrase,
  decryptVaultDualSlotWithPRF,
  decryptVaultWithPRF,
  encryptVault,
  encryptVaultDualSlot,
  encryptVaultWithPRF,
  type DualSlotVaultEnvelope,
  type VaultEnvelope,
} from "../../../../../../packages/consent/vault.mjs";
import {
  clearVault,
  deleteVaultEnvelope,
  listVaultKeys,
  loadVaultEnvelope,
  saveVaultEnvelope,
} from "../../../lib/vault-idb";
import { useI18n } from "../../locale-provider";

type Props = {
  formRef: RefObject<HTMLFormElement | null>;
  checkId: string;
  programTitle?: string;
  inputIds: string[];
  ready: boolean;
  onRestore: (count: number) => void;
};

type AnyVaultEnvelope = VaultEnvelope | DualSlotVaultEnvelope;

const PRF_SALT = new TextEncoder().encode("kenri-webauthn-prf-salt-v1");

type PrfSupport = "checking" | "supported" | "unsupported";

async function detectPrfSupport(): Promise<boolean> {
  if (typeof window === "undefined" || !window.PublicKeyCredential || !navigator.credentials?.create) {
    return false;
  }
  const getClientCapabilities = (window.PublicKeyCredential as unknown as {
    getClientCapabilities?: () => Promise<Record<string, unknown>>;
  }).getClientCapabilities;
  if (typeof getClientCapabilities === "function") {
    try {
      const caps = await getClientCapabilities.call(window.PublicKeyCredential);
      if (typeof caps?.["extension:prf"] === "boolean") return caps["extension:prf"];
    } catch {
      // fall through to basic WebAuthn availability
    }
  }
  return true;
}

function extractPrfBytes(credential: PublicKeyCredential | null): Uint8Array {
  const prfResults = (
    credential?.getClientExtensionResults?.() as
      | { prf?: { results?: { first?: ArrayBuffer } } }
      | undefined
  )?.prf?.results;
  if (!prfResults?.first || prfResults.first.byteLength !== 32) {
    throw new Error("This passkey did not return a 32-byte PRF secret.");
  }
  return new Uint8Array(prfResults.first);
}

async function createPasskeyPRF(): Promise<Uint8Array> {
  if (typeof window === "undefined" || !window.PublicKeyCredential || !navigator.credentials?.create) {
    throw new Error("Passkey setup is not supported in this browser.");
  }
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const credential = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: "Kenri" },
      user: {
        id: userId,
        name: "local-vault",
        displayName: "Kenri local vault",
      },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
      extensions: {
        prf: {
          eval: {
            first: PRF_SALT,
          },
        },
      },
    } as PublicKeyCredentialCreationOptions,
  }) as PublicKeyCredential | null;

  return extractPrfBytes(credential);
}

async function requestPasskeyPRF(): Promise<Uint8Array> {
  if (typeof window === "undefined" || !window.PublicKeyCredential || !navigator.credentials?.get) {
    throw new Error("Passkeys are not supported in this browser.");
  }
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge,
      userVerification: "required",
      extensions: {
        prf: {
          eval: {
            first: PRF_SALT,
          },
        },
      },
    } as PublicKeyCredentialRequestOptions,
  }) as PublicKeyCredential | null;

  return extractPrfBytes(assertion);
}

function isDualSlotVersion(version: number | undefined): boolean {
  return version === VAULT_VERSION_DUAL || version === VAULT_VERSION_DUAL_AAD;
}

function envelopeSupportsPRF(envelope: AnyVaultEnvelope | null): boolean {
  if (!envelope || typeof envelope !== "object") return false;
  if (isDualSlotVersion(envelope.version)) {
    return Boolean((envelope as DualSlotVaultEnvelope).slots?.prf);
  }
  return (envelope as VaultEnvelope).kdf === "HKDF-SHA256-PRF";
}

export function VaultPanel({ formRef, checkId, programTitle, inputIds, ready, onRestore }: Props) {
  const { t } = useI18n();
  const [passphrase, setPassphrase] = useState("");
  const [messageKey, setMessageKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [savedKeys, setSavedKeys] = useState<string[]>([]);
  const [hasPrfUnlock, setHasPrfUnlock] = useState(false);
  const [prfSupport, setPrfSupport] = useState<PrfSupport>("checking");
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  // Answers are stored per checker: the same input name can mean a different limit elsewhere.
  const key = `answers:${checkId}`;
  const currentLabel = programTitle || checkId;

  const refreshKeys = useCallback(async () => {
    try {
      const [keys, current] = await Promise.all([
        listVaultKeys(),
        loadVaultEnvelope<AnyVaultEnvelope>(key),
      ]);
      setSavedKeys(keys.sort());
      setHasPrfUnlock(envelopeSupportsPRF(current));
    } catch {
      setSavedKeys([]);
      setHasPrfUnlock(false);
    }
  }, [key]);

  useEffect(() => {
    void refreshKeys();
  }, [refreshKeys]);

  useEffect(() => {
    let active = true;
    void detectPrfSupport().then((supported) => {
      if (active) setPrfSupport(supported ? "supported" : "unsupported");
    });
    return () => { active = false; };
  }, []);

  async function attempt(action: () => Promise<string>, failureKey: string) {
    setBusy(true);
    setMessageKey("vault.working");
    try {
      setMessageKey(await action());
    } catch {
      setMessageKey(failureKey);
    } finally {
      setBusy(false);
    }
  }

  function restoreAnswersToForm(answers: Record<string, unknown>): number {
    const form = formRef.current;
    if (!form) throw new Error("No form");
    // A question ID such as "reset" or "elements" would shadow these form members.
    HTMLFormElement.prototype.reset.call(form);
    const controls = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")!.get!.call(form) as HTMLFormControlsCollection;
    let count = 0;
    for (const id of inputIds) {
      const value = answers[id];
      const field = controls.namedItem(id);
      if (typeof value !== "string") continue;
      if (field instanceof RadioNodeList || field instanceof HTMLInputElement) {
        field.value = value;
        count += 1;
      }
    }
    onRestore(count);
    return count;
  }

  function collectFormAnswers(): Record<string, string> {
    const form = formRef.current;
    if (!form) throw new Error("No form");
    const data = new FormData(form);
    const answers: Record<string, string> = {};
    for (const id of inputIds) {
      const value = data.get(id);
      if (typeof value === "string" && value) answers[id] = value;
    }
    return answers;
  }

  function save() {
    void attempt(async () => {
      const answers = collectFormAnswers();
      if (!Object.keys(answers).length) return "vault.need_answer";
      await saveVaultEnvelope(key, await encryptVault(passphrase, answers));
      setPassphrase("");
      await refreshKeys();
      return "vault.saved_ok";
    }, "vault.save_failed");
  }

  function saveWithPasskey() {
    void attempt(async () => {
      const answers = collectFormAnswers();
      if (!Object.keys(answers).length) return "vault.need_answer";
      const prfBytes = await createPasskeyPRF();
      const useDualSlot = passphrase.length >= 8;
      const envelope = useDualSlot
        ? await encryptVaultDualSlot(answers, { passphrase, prfOutputBytes: prfBytes })
        : await encryptVaultWithPRF(prfBytes, answers);
      await saveVaultEnvelope(key, envelope);
      setPassphrase("");
      await refreshKeys();
      return useDualSlot ? "vault.saved_dual_ok" : "vault.saved_passkey_ok";
    }, "vault.passkey_save_failed");
  }

  function unlock() {
    void attempt(async () => {
      const envelope = await loadVaultEnvelope<AnyVaultEnvelope>(key);
      if (!envelope) return "vault.none_saved";
      const answers = (
        isDualSlotVersion(envelope.version)
          ? await decryptVaultDualSlotWithPassphrase(passphrase, envelope as DualSlotVaultEnvelope)
          : await decryptVault(passphrase, envelope as VaultEnvelope)
      ) as Record<string, unknown>;
      restoreAnswersToForm(answers);
      setPassphrase("");
      return "vault.unlocked_ok";
    }, "vault.unlock_failed");
  }

  function unlockWithPasskey() {
    void attempt(async () => {
      const envelope = await loadVaultEnvelope<AnyVaultEnvelope>(key);
      if (!envelope) return "vault.none_saved";
      const prfBytes = await requestPasskeyPRF();
      const answers = (
        isDualSlotVersion(envelope.version)
          ? await decryptVaultDualSlotWithPRF(prfBytes, envelope as DualSlotVaultEnvelope)
          : await decryptVaultWithPRF(prfBytes, envelope as VaultEnvelope)
      ) as Record<string, unknown>;
      restoreAnswersToForm(answers);
      return "vault.unlocked_passkey_ok";
    }, "vault.unlock_passkey_failed");
  }

  function deleteOne(entryKey: string) {
    setConfirmDeleteKey(null);
    void attempt(async () => {
      await deleteVaultEnvelope(entryKey);
      await refreshKeys();
      return "vault.deleted_ok";
    }, "vault.delete_failed");
  }

  function clear() {
    setConfirming(false);
    void attempt(async () => {
      await clearVault();
      setPassphrase("");
      setSavedKeys([]);
      setHasPrfUnlock(false);
      return "vault.cleared_ok";
    }, "vault.clear_failed");
  }

  return (
    <details className="panel">
      <summary>{t("vault.summary")}</summary>
      <p className="muted">{t("vault.description")}</p>
      <p className="muted">{t("vault.program_label")}: <strong>{currentLabel}</strong></p>
      <p className="muted">
        {t("vault.passkey_support_label")}: {prfSupport === "checking" ? t("vault.passkey_checking") : prfSupport === "supported" ? t("vault.passkey_supported") : t("vault.passkey_unsupported")}
      </p>
      <label className="question">
        {t("vault.passphrase_label")}
        <input type="password" autoComplete="off" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !ready || passphrase.length < 8} onClick={save}>{t("vault.save")}</button>
        <button type="button" className="secondary" disabled={busy || !ready || prfSupport === "unsupported"} onClick={saveWithPasskey}>{t("vault.save_passkey")}</button>
        <button type="button" className="secondary" disabled={busy || !ready || !passphrase} onClick={unlock}>{t("vault.unlock")}</button>
        <button type="button" className="secondary" disabled={busy || !ready || !hasPrfUnlock || prfSupport === "unsupported"} onClick={unlockWithPasskey}>{t("vault.unlock_passkey")}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming(true)}>{t("vault.clear")}</button>
      </div>
      {confirming && (
        <div className="actions">
          <p>{t("vault.confirm_clear")}</p>
          <button type="button" className="secondary" disabled={busy} onClick={clear}>{t("vault.confirm_yes_delete")}</button>
          <button type="button" className="secondary" onClick={() => setConfirming(false)}>{t("vault.cancel")}</button>
        </div>
      )}
      {savedKeys.length > 0 && (
        <div className="workspace-actions">
          <h3>{t("vault.saved_checks_heading")}</h3>
          <ul>
            {savedKeys.map((entryKey) => {
              const entryId = entryKey.replace(/^answers:/, "");
              const label = entryKey === key ? currentLabel : entryId;
              return (
                <li key={entryKey}>
                  <span>{label}</span>{" "}
                  {confirmDeleteKey === entryKey ? (
                    <>
                      <button type="button" className="secondary" disabled={busy} onClick={() => deleteOne(entryKey)}>{t("vault.confirm_delete")}</button>
                      <button type="button" className="secondary" onClick={() => setConfirmDeleteKey(null)}>{t("vault.cancel")}</button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      aria-label={`${t("vault.delete")}: ${label}`}
                      onClick={() => setConfirmDeleteKey(entryKey)}
                    >
                      {t("vault.delete")}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <p role="status">{messageKey ? t(messageKey) : ""}</p>
    </details>
  );
}
