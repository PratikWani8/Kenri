"use client";

import { useState } from "react";
import { verifyConfiguredBundle, type ConfiguredBundleCheck } from "../../lib/bundle-verify";
import { useI18n } from "../locale-provider";

type BundleVerifyPanelProps = {
  /** Externally configured ECDSA P-256 SPKI public key PEM. */
  publicKeyPem?: string;
};

function readConfiguredPublicKey(propKey?: string): string {
  const explicit = propKey?.trim();
  if (explicit) return explicit;
  const envKey =
    typeof process !== "undefined" ? process.env?.NEXT_PUBLIC_BUNDLE_PUBLIC_KEY_PEM?.trim() : undefined;
  return envKey ?? "";
}

function formatTemplate(template: string, values: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/**
 * Optional local-only rulepack bundle verifier. Checks SHA-256 entry digests
 * and ECDSA P-256 signatures entirely in the browser via WebCrypto against an
 * externally configured public key (never a key embedded inside the bundle).
 */
export function BundleVerifyPanel({ publicKeyPem }: BundleVerifyPanelProps) {
  const { t } = useI18n();
  const [manifestJson, setManifestJson] = useState("");
  const [entryPath, setEntryPath] = useState("");
  const [entryContent, setEntryContent] = useState("");
  const [result, setResult] = useState<ConfiguredBundleCheck | null>(null);
  const [parseError, setParseError] = useState(false);
  const [busy, setBusy] = useState(false);

  const configuredKey = readConfiguredPublicKey(publicKeyPem);

  async function runVerification() {
    setParseError(false);
    setResult(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestJson);
    } catch {
      setParseError(true);
      return;
    }
    const files: Record<string, string> = {};
    if (entryPath.trim()) {
      files[entryPath.trim()] = entryContent;
    }
    setBusy(true);
    try {
      setResult(await verifyConfiguredBundle(parsed, files, configuredKey));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="checker-message">
      <summary>{t("bundle.verify_summary")}</summary>
      <div className="filters">
        <p>
          {t("bundle.verify_intro")}{" "}
          {configuredKey ? t("bundle.verify_key_active") : t("bundle.verify_key_missing")}
        </p>
        <label>
          {t("bundle.verify_manifest_label")}
          <textarea
            rows={4}
            value={manifestJson}
            onChange={(e) => setManifestJson(e.target.value)}
            placeholder='{"entries": {...}, "rulepacks": [...], "signature_hex": "..."}'
          />
        </label>
        <label>
          {t("bundle.verify_entry_path_label")}
          <input
            type="text"
            value={entryPath}
            onChange={(e) => setEntryPath(e.target.value)}
            placeholder="rulepacks/in/example/0.1.0.yaml"
          />
        </label>
        <label>
          {t("bundle.verify_entry_content_label")}
          <textarea
            rows={4}
            value={entryContent}
            onChange={(e) => setEntryContent(e.target.value)}
            placeholder={t("bundle.verify_entry_placeholder")}
          />
        </label>
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy || !manifestJson.trim()}
            onClick={() => void runVerification()}
          >
            {busy ? t("bundle.verify_busy") : t("bundle.verify_button")}
          </button>
        </div>
        {parseError && <p role="alert">{t("bundle.verify_invalid_json")}</p>}
        {result && (
          <div role={result.status === "failed" ? "alert" : "status"}>
            {result.status === "verified" && (
              <p>{formatTemplate(t("bundle.verify_ok"), { count: result.rulepackCount })}</p>
            )}
            {result.status === "unverified" && (
              <p>{formatTemplate(t("bundle.verify_unverified"), { count: result.rulepackCount })}</p>
            )}
            {result.status === "failed" && (
              <>
                <p>{t("bundle.verify_failed")}</p>
                <ul>
                  {result.errors.map((err, idx) => (
                    <li key={idx}>{err}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>
    </details>
  );
}
