"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { triggerBlobDownload } from "../../../lib/download";
import type { WasmDecision } from "../../../lib/wasm-engine";
import {
  generateReceiptKeyPair, signEligibilityReceipt, verifyEligibilityReceipt,
  exportReceiptPublicKeyJwk, importReceiptPublicKeyJwk,
} from "../../../../../../packages/consent/receipts.mjs";
import {
  encryptForRecipient, importECDHPublicKeyJwk,
} from "../../../../../../packages/consent/sharing.mjs";
import {
  serializeEligibilityReceipt, parseEligibilityReceipt,
} from "../../../../../../packages/packet/eligibility_receipt.mjs";
import { useI18n } from "../../locale-provider";

function downloadReceipt(json: string) {
  triggerBlobDownload("kenri-eligibility-receipt.json", "application/json", json);
}

export function EligibilityReceiptPanel({ decision }: { decision: WasmDecision }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [receiptJson, setReceiptJson] = useState("");
  const [signerKey, setSignerKey] = useState("");
  const [trustedKey, setTrustedKey] = useState("");
  const [messageKey, setMessageKey] = useState("");
  const [verificationKey, setVerificationKey] = useState("");
  const [caseworkerKey, setCaseworkerKey] = useState("");
  const [encryptedPayload, setEncryptedPayload] = useState("");
  const [shareMessageKey, setShareMessageKey] = useState("");
  const encryptRevision = useRef(0);

  function invalidateEncryptedPayload() {
    encryptRevision.current += 1;
    setEncryptedPayload("");
    setShareMessageKey("");
  }

  async function exportReceipt() {
    setBusy(true);
    setMessageKey("");
    invalidateEncryptedPayload();
    try {
      // Ephemeral, non-extractable private key stays inside this browser tab.
      // It does NOT make the check an official, issuer-verified determination.
      const pair = await generateReceiptKeyPair();
      const signed = await signEligibilityReceipt(pair.privateKey, decision);
      const publicJwk = await exportReceiptPublicKeyJwk(pair.publicKey);
      const json = serializeEligibilityReceipt(signed, publicJwk);
      setReceiptJson(json);
      setSignerKey(JSON.stringify(publicJwk));
      downloadReceipt(json);
      setMessageKey("receipt.exported_msg");
    } catch {
      setMessageKey("receipt.export_failed");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    setVerificationKey("");
    try {
      const { receipt, publicKey } = parseEligibilityReceipt(receiptJson);
      const key = trustedKey.trim() ? JSON.parse(trustedKey) as JsonWebKey : publicKey;
      const imported = await importReceiptPublicKeyJwk(key);
      const valid = await verifyEligibilityReceipt(imported, receipt);
      if (!valid) {
        setVerificationKey("receipt.verify_invalid");
      } else if (trustedKey.trim()) {
        setVerificationKey("receipt.verify_trusted_ok");
      } else {
        setVerificationKey("receipt.verify_embedded_ok");
      }
    } catch {
      setVerificationKey("receipt.verify_parse_failed");
    } finally {
      setBusy(false);
    }
  }

  async function copyReceipt() {
    try {
      await navigator.clipboard.writeText(receiptJson);
      setMessageKey("receipt.copied_msg");
    } catch {
      setMessageKey("receipt.copy_failed");
    }
  }

  function onReceiptChange(event: ChangeEvent<HTMLTextAreaElement>) {
    setReceiptJson(event.target.value);
    setVerificationKey("");
    invalidateEncryptedPayload();
  }

  async function encryptForCaseworker() {
    const revision = ++encryptRevision.current;
    setBusy(true);
    setShareMessageKey("");
    setEncryptedPayload("");
    try {
      const trimmed = caseworkerKey.trim();
      if (!trimmed) {
        setShareMessageKey("receipt.caseworker_key_missing");
        return;
      }
      const jwk = JSON.parse(trimmed) as JsonWebKey;
      const recipientKey = await importECDHPublicKeyJwk(jwk);
      const source = receiptJson.trim()
        ? JSON.parse(receiptJson)
        : await (async () => {
          const pair = await generateReceiptKeyPair();
          const signed = await signEligibilityReceipt(pair.privateKey, decision);
          const publicJwk = await exportReceiptPublicKeyJwk(pair.publicKey);
          const json = serializeEligibilityReceipt(signed, publicJwk);
          if (revision === encryptRevision.current) {
            setReceiptJson(json);
            setSignerKey(JSON.stringify(publicJwk));
          }
          return JSON.parse(json);
        })();
      const envelope = await encryptForRecipient(recipientKey, source);
      if (revision !== encryptRevision.current) {
        return;
      }
      setEncryptedPayload(JSON.stringify(envelope, null, 2));
      setShareMessageKey("receipt.encrypted_ok");
    } catch {
      if (revision !== encryptRevision.current) {
        return;
      }
      setShareMessageKey("receipt.encrypt_failed");
    } finally {
      setBusy(false);
    }
  }

  async function copyEncrypted() {
    try {
      await navigator.clipboard.writeText(encryptedPayload);
      setShareMessageKey("receipt.encrypted_copied");
    } catch {
      setShareMessageKey("receipt.copy_failed");
    }
  }

  function downloadEncrypted() {
    triggerBlobDownload("kenri-encrypted-receipt.json", "application/json", encryptedPayload);
  }

  return (
    <details className="panel">
      <summary>{t("receipt.summary")}</summary>
      <p className="muted">{t("receipt.description")}</p>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => void exportReceipt()}>{t("receipt.export")}</button>
        <button type="button" className="secondary" disabled={!receiptJson || busy} onClick={() => void copyReceipt()}>{t("receipt.copy_qr")}</button>
      </div>
      {signerKey && (
        <details>
          <summary>{t("receipt.view_key")}</summary>
          <p className="muted">{t("receipt.verify_key_note")}</p>
          <textarea aria-label={t("receipt.view_key")} readOnly value={signerKey} rows={3} />
        </details>
      )}
      <p role="status">{messageKey ? t(messageKey) : ""}</p>
      <h3>{t("receipt.verify_heading")}</h3>
      <p className="muted">{t("receipt.verify_description")}</p>
      <label className="question">
        {t("receipt.json_label")}
        <textarea value={receiptJson} onChange={onReceiptChange} rows={5} autoComplete="off" />
      </label>
      <label className="question">
        {t("receipt.trusted_key_label")}
        <textarea value={trustedKey} onChange={(event) => setTrustedKey(event.target.value)} rows={3} autoComplete="off" />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !receiptJson.trim()} onClick={() => void verify()}>{t("receipt.verify_button")}</button>
      </div>
      <p role="status">{verificationKey ? t(verificationKey) : ""}</p>
      <h3>{t("receipt.encrypt_heading")}</h3>
      <p className="muted">{t("receipt.encrypt_description")}</p>
      <label className="question">
        {t("receipt.caseworker_key_label")}
        <textarea
          value={caseworkerKey}
          onChange={(event) => {
            setCaseworkerKey(event.target.value);
            invalidateEncryptedPayload();
          }}
          rows={3}
          autoComplete="off"
        />
      </label>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy || !caseworkerKey.trim()} onClick={() => void encryptForCaseworker()}>
          {t("receipt.encrypt_button")}
        </button>
        <button type="button" className="secondary" disabled={!encryptedPayload || busy} onClick={() => void copyEncrypted()}>
          {t("receipt.copy_encrypted")}
        </button>
        <button type="button" className="secondary" disabled={!encryptedPayload || busy} onClick={downloadEncrypted}>
          {t("receipt.download_encrypted")}
        </button>
      </div>
      {encryptedPayload && (
        <label className="question">
          {t("receipt.encrypted_label")}
          <textarea aria-label={t("receipt.encrypted_label")} readOnly value={encryptedPayload} rows={6} />
        </label>
      )}
      <p role="status">{shareMessageKey ? t(shareMessageKey) : ""}</p>
    </details>
  );
}
