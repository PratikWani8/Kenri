"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useI18n } from "../locale-provider";
import { Icon } from "../ui-icon";
import {
  clearVault,
  deleteVaultEnvelope,
  listRegionalBundles,
  listVaultKeys,
} from "../../lib/vault-idb";
import type { CachedRegionalBundle } from "../../lib/regional-bundle";
import { RegionalBundlePanel } from "../regional-bundle-panel";
import { workspaceKey } from "../../lib/cloud-programs";

export default function ProfilePage() {
  const { t } = useI18n();
  const [bundleCount, setBundleCount] = useState(0);
  const [vaultKeys, setVaultKeys] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  async function refreshLocal() {
    try {
      const [bundles, keys] = await Promise.all([
        listRegionalBundles<CachedRegionalBundle>(),
        listVaultKeys(),
      ]);
      setBundleCount(bundles.length);
      setVaultKeys(keys);
    } catch {
      setStatus("Local browser storage is unavailable in this session.");
    }
  }

  useEffect(() => {
    void refreshLocal();
  }, []);

  return (
    <main id="main" className="shell content">
      <section className="page-hero" aria-labelledby="profile-heading">
        <p className="eyebrow">On-device citizen profile</p>
        <h1 id="profile-heading">Your private profile &amp; saved checks</h1>
        <p className="muted">
          Kenri never sends your eligibility answers to a server. Manage your encrypted local vault, offline bundles, and saved programs from one place.
        </p>
      </section>

      <div className="profile-hub-grid">
        <article className="panel hub-card">
          <span className="category-icon"><Icon name="shield" /></span>
          <h2>Run a private check</h2>
          <p className="muted">
            Fill out one in-tab profile to screen every matching regional program locally using Go WebAssembly.
          </p>
          <Link className="button primary" href="/screen/">
            {t("home.screen")} <Icon name="arrow" />
          </Link>
        </article>

        <article className="panel hub-card">
          <span className="category-icon"><Icon name="book" /></span>
          <h2>Browse all benefits</h2>
          <p className="muted">
            Search verified public benefits, scholarships, healthcare, and housing support across countries.
          </p>
          <Link className="button secondary" href="/programs/">
            {t("home.explore")} <Icon name="arrow" />
          </Link>
        </article>

        {workspaceKey && (
          <article className="panel hub-card">
            <span className="category-icon"><Icon name="check" /></span>
            <h2>Saved programs &amp; account</h2>
            <p className="muted">
              Sign in optionally to keep a private shortlist, compare schemes side by side, or contribute official sources.
            </p>
            <Link className="button secondary" href="/workspace/" prefetch={false}>
              {t("catalog.open_workspace")} <Icon name="arrow" />
            </Link>
          </article>
        )}
      </div>

      <section className="panel profile-summary" aria-label="Local browser storage summary">
        <dl className="workspace-summary-metrics">
          <div>
            <dt>Saved encrypted checks</dt>
            <dd>{vaultKeys.length}</dd>
          </div>
          <div>
            <dt>Offline signed bundles</dt>
            <dd>{bundleCount}</dd>
          </div>
          <div>
            <dt>Server telemetry</dt>
            <dd>None</dd>
          </div>
        </dl>
      </section>

      <section className="panel profile-vault" aria-labelledby="profile-vault-heading">
        <div className="checker-header">
          <div>
            <h2 id="profile-vault-heading">Encrypted local vault</h2>
            <p className="muted">Passphrase- and passkey-encrypted eligibility answers stored only in this browser.</p>
          </div>
          {vaultKeys.length > 0 && (
            confirmClearAll ? (
              <div className="actions">
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    void clearVault()
                      .then(async () => {
                        setConfirmClearAll(false);
                        setConfirmDeleteKey(null);
                        setStatus("Cleared all saved encrypted checks from this browser.");
                        await refreshLocal();
                      })
                      .catch(() => {
                        setConfirmClearAll(false);
                        setStatus("Could not clear local browser storage in this session.");
                      });
                  }}
                >
                  Confirm clear
                </button>
                <button type="button" className="secondary" onClick={() => setConfirmClearAll(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <button type="button" className="secondary" onClick={() => { setConfirmDeleteKey(null); setConfirmClearAll(true); }}>
                Clear local vault
              </button>
            )
          )}
        </div>
        {status && <p className="checker-message" role="status">{status}</p>}
        {vaultKeys.length === 0 ? (
          <p className="muted">No saved checks stored on this device yet. Open any program with a private check to save your answers encrypted locally.</p>
        ) : (
          <ul className="workspace-imports">
            {vaultKeys.map((key) => (
              <li key={key}>
                <span><strong>{key}</strong><small className="muted"> · encrypted locally</small></span>
                {confirmDeleteKey === key ? (
                  <div className="actions">
                    <button
                      type="button"
                      className="primary"
                      onClick={() => {
                        void deleteVaultEnvelope(key)
                          .then(async () => {
                            setConfirmDeleteKey(null);
                            setStatus(`Removed saved check "${key}" from this browser.`);
                            await refreshLocal();
                          })
                          .catch(() => {
                            setConfirmDeleteKey(null);
                            setStatus(`Could not remove saved check "${key}".`);
                          });
                      }}
                    >
                      Confirm delete
                    </button>
                    <button type="button" className="secondary" onClick={() => setConfirmDeleteKey(null)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button type="button" className="secondary" onClick={() => { setConfirmClearAll(false); setConfirmDeleteKey(key); }}>
                    Delete
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <RegionalBundlePanel />
    </main>
  );
}
