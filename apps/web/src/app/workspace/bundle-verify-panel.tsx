"use client";

import { useState } from "react";
import { verifyConfiguredBundle, type ConfiguredBundleCheck } from "../../lib/bundle-verify";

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

/**
 * Optional local-only rulepack bundle verifier. Checks SHA-256 entry digests
 * and ECDSA P-256 signatures entirely in the browser via WebCrypto against an
 * externally configured public key (never a key embedded inside the bundle).
 */
export function BundleVerifyPanel({ publicKeyPem }: BundleVerifyPanelProps) {
  const [manifestJson, setManifestJson] = useState("");
  const [entryPath, setEntryPath] = useState("");
  const [entryContent, setEntryContent] = useState("");
  const [result, setResult] = useState<ConfiguredBundleCheck | null>(null);
  const [parseError, setParseError] = useState("");
  const [busy, setBusy] = useState(false);

  const configuredKey = readConfiguredPublicKey(publicKeyPem);

  async function runVerification() {
    setParseError("");
    setResult(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestJson);
    } catch {
      setParseError("Bundle manifest must be valid JSON.");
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
      <summary>Verify signed rulepack bundle locally (optional)</summary>
      <div className="filters">
        <p>
          Checks SHA-256 digests and ECDSA P-256 signatures in this tab using WebCrypto.{" "}
          {configuredKey
            ? "A configured verification key is active."
            : "No public key is configured (set NEXT_PUBLIC_BUNDLE_PUBLIC_KEY_PEM to enable signature verification)."}
        </p>
        <label>
          Bundle manifest JSON
          <textarea
            rows={4}
            value={manifestJson}
            onChange={(e) => setManifestJson(e.target.value)}
            placeholder='{"entries": {...}, "rulepacks": [...], "signature_hex": "..."}'
          />
        </label>
        <label>
          Rulepack entry path (optional)
          <input
            type="text"
            value={entryPath}
            onChange={(e) => setEntryPath(e.target.value)}
            placeholder="rulepacks/in/example/0.1.0.yaml"
          />
        </label>
        <label>
          Rulepack file content (optional)
          <textarea
            rows={4}
            value={entryContent}
            onChange={(e) => setEntryContent(e.target.value)}
            placeholder="Paste raw YAML file contents matching the entry path above"
          />
        </label>
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy || !manifestJson.trim()}
            onClick={() => void runVerification()}
          >
            {busy ? "Verifying…" : "Verify bundle"}
          </button>
        </div>
        {parseError && <p role="alert">{parseError}</p>}
        {result && (
          <div role={result.status === "failed" ? "alert" : "status"}>
            {result.status === "verified" && (
              <p>Verified {result.rulepackCount} rulepack(s) against the configured public key.</p>
            )}
            {result.status === "unverified" && (
              <p>
                Unverified: no public key is configured ({result.rulepackCount} rulepack(s) parsed).
              </p>
            )}
            {result.status === "failed" && (
              <>
                <p>Bundle verification failed:</p>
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
