"use client";
import { useEffect, useState } from "react";
import { triggerBlobDownload } from "../lib/download";
import {
  cacheRegionalBundle,
  downloadSameOriginWasm,
  parseRegionalBundle,
  REGIONAL_BUNDLES_CHANGED_EVENT,
  serializeRegionalBundle,
  signedBundleRegion,
  verifiedImportedWasm,
  verifyRegionalBundle,
  type CachedRegionalBundle,
} from "../lib/regional-bundle";
import { configuredPublisherTrust, isPublisherTrustConfigured } from "../lib/bundle-verify";
import { useI18n } from "./locale-provider";
import { deleteRegionalBundle, listRegionalBundles, saveRegionalBundle } from "../lib/vault-idb";

function notifyBundlesChanged() {
  window.dispatchEvent(new Event(REGIONAL_BUNDLES_CHANGED_EVENT));
}

function formatTemplate(template: string, values: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

type BundleMessage = {
  key: string;
  values?: Record<string, string | number>;
  detail?: string;
};

export function RegionalBundlePanel() {
  const { t } = useI18n();
  const [bundles, setBundles] = useState<CachedRegionalBundle[]>([]);
  const [online, setOnline] = useState(true);
  const [message, setMessage] = useState<BundleMessage | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const pinnedKeysJson = process.env.NEXT_PUBLIC_BUNDLE_PUBLISHER_KEYS;
  const publicKey = process.env.NEXT_PUBLIC_BUNDLE_PUBLIC_KEY_PEM;
  const trustConfigured = isPublisherTrustConfigured(pinnedKeysJson, publicKey);
  const wasmSha256 = process.env.NEXT_PUBLIC_KENRI_WASM_SHA256;

  async function refresh() {
    try { setBundles(await listRegionalBundles<CachedRegionalBundle>()); } catch { setMessage({ key: "bundle.storage_unavailable" }); }
  }
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update(); void refresh();
    window.addEventListener("online", update); window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);

  async function importBundle(file: File) {
    setBusy(true); setMessage(null);
    try {
      const bundle = parseRegionalBundle(JSON.parse(await file.text()));
      // Malformed pinned-key JSON throws here and fails the import.
      await verifyRegionalBundle(bundle, configuredPublisherTrust(pinnedKeysJson, publicKey));
      // The envelope WASM payload is unauthenticated: keep it only if
      // it matches the configured digest, otherwise drop it.
      const importedWasm = await verifiedImportedWasm(bundle, wasmSha256);
      // Save the verified bundle first so a stalled optional WASM
      // download can never delay or block the import.
      let cached = cacheRegionalBundle(bundle, new Date().toISOString(), importedWasm);
      await saveRegionalBundle(cached); await refresh(); notifyBundlesChanged();
      setMessage({
        key: "bundle.imported_summary",
        values: {
          count: bundle.manifest.rulepacks.length,
          region: signedBundleRegion(bundle),
        },
      });
      if (!importedWasm) {
        const downloaded = await downloadSameOriginWasm(5000, wasmSha256);
        if (downloaded) {
          cached = { ...cached, wasm_base64: downloaded.base64, wasm_source: downloaded.source };
          await saveRegionalBundle(cached); await refresh(); notifyBundlesChanged();
        }
      }
    } catch (error) {
      setMessage({
        key: "bundle.import_error",
        detail: error instanceof Error && error.message.trim() ? error.message : undefined,
      });
    }
    finally { setBusy(false); }
  }

  const renderedMessage = message
    ? `${message.values ? formatTemplate(t(message.key), message.values) : t(message.key)}${message.detail ? ` (${message.detail})` : ""}`
    : "";

  return <details className="panel regional-bundle-panel" aria-labelledby="regional-bundle-title">
    <summary id="regional-bundle-title">
      <span><strong>{t("bundle.title")}</strong> <span className="muted">{t("bundle.subtitle")}</span></span>
      <span className="tag">{online ? t("bundle.online") : t("bundle.offline")}</span>
    </summary>
    <div className="regional-bundle-body">
      <p role="status">{online ? t("bundle.status_online") : t("bundle.status_offline")} {t("bundle.no_telemetry")}</p>
      <label>{t("bundle.load_label")} <input type="file" accept="application/json,.json" disabled={busy || !trustConfigured} onChange={(e) => { const f = e.target.files?.[0]; if (f) void importBundle(f); e.target.value = ""; }} /></label>
      {!trustConfigured && <p className="muted">{t("bundle.not_enabled")}</p>}
      {renderedMessage && <p role="status">{renderedMessage}</p>}
      {bundles.map((bundle) => {
        const wasmStatus = bundle.wasm_base64 && bundle.wasm_source === "verified-digest"
          ? t("bundle.wasm_verified_digest")
          : bundle.wasm_base64 && bundle.wasm_source === "same-origin"
            ? t("bundle.wasm_same_origin")
            : t("bundle.wasm_unavailable");
        return <article key={bundle.id} className="checker-message">
          <h3>{formatTemplate(t("bundle.rulepacks_heading"), { region: signedBundleRegion(bundle), count: bundle.manifest.rulepacks.length })}</h3>
          <p>{formatTemplate(t("bundle.verification_detail"), { region: bundle.region })} {t("bundle.last_synced")} <time dateTime={bundle.last_synced_at}>{new Date(bundle.last_synced_at).toLocaleString()}</time>. {formatTemplate(t("bundle.wasm_cached"), { status: wasmStatus })}</p>
          <ul>{bundle.manifest.rulepacks.map((r) => <li key={`${r.id}-${r.version ?? ""}`}>{r.id}{r.version ? ` ${r.version}` : ""}</li>)}</ul>
          <div className="actions">
            <button type="button" className="secondary" onClick={() => triggerBlobDownload(`kenri-${signedBundleRegion(bundle)}-regional-bundle.json`, "application/json", serializeRegionalBundle(bundle))}>{t("bundle.export")}</button>
            {confirmRemoveId === bundle.id ? (
              <>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setConfirmRemoveId(null);
                    setBusy(true);
                    void deleteRegionalBundle(bundle.id)
                      .then(async () => {
                        await refresh();
                        notifyBundlesChanged();
                      })
                      .catch(() => {
                        setMessage({ key: "bundle.storage_unavailable" });
                      })
                      .finally(() => {
                        setBusy(false);
                      });
                  }}
                >
                  Confirm
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmRemoveId(null)}>
                  Cancel
                </button>
              </>
            ) : (
              <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmRemoveId(bundle.id)}>{t("bundle.remove")}</button>
            )}
          </div>
        </article>;
      })}
    </div>
  </details>;
}
