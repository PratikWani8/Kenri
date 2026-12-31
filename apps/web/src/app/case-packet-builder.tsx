"use client";

import { useMemo, useState } from "react";
import {
  buildCasePacket,
  buildCasePacketHtml,
  tryBuildCasePacketQrSvg,
} from "../lib/case-packet";
import type { LiveProgram } from "../lib/cloud-programs";
import { triggerBlobDownload } from "../lib/download";
import { useI18n } from "./locale-provider";

export function CasePacketBuilder({ programs }: { programs: readonly LiveProgram[] }) {
  const { t, locale, dir } = useI18n();
  const [selectedIds, setSelectedIds] = useState<string[]>(() => programs.map((p) => p.id));
  const [includeQr, setIncludeQr] = useState(true);

  const selectedPrograms = useMemo(
    () => programs.filter((p) => selectedIds.includes(p.id)),
    [programs, selectedIds],
  );

  const packet = useMemo(
    () => buildCasePacket(selectedPrograms, { includeQr }),
    [selectedPrograms, includeQr],
  );

  const qrResult = useMemo(
    () => (packet.qrFragment ? tryBuildCasePacketQrSvg(packet.qrFragment) : { svg: "" }),
    [packet.qrFragment],
  );

  function toggle(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  function handlePrint() {
    if (packet.schemes.length === 0) return;
    const html = buildCasePacketHtml(packet, { t, lang: locale, dir });
    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.setAttribute("aria-hidden", "true");
    iframe.srcdoc = html;
    iframe.onload = () => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } finally {
        setTimeout(() => iframe.remove(), 1000);
      }
    };
    document.body.appendChild(iframe);
  }

  function handleDownload() {
    if (packet.schemes.length === 0) return;
    const html = buildCasePacketHtml(packet, { t, lang: locale, dir });
    triggerBlobDownload("kenri-case-packet.html", "text/html;charset=utf-8", html);
  }

  return (
    <section className="panel" aria-labelledby="case-packet-heading" dir={dir}>
      <h2 id="case-packet-heading">{t("packet.heading")}</h2>
      <p className="muted">{t("packet.description")}</p>
      <p className="checker-message">{t("packet.privacy_note")}</p>

      <div className="no-print">
        <fieldset>
          <legend>{t("packet.schemes_heading")}</legend>
          {programs.map((program) => (
            <label key={program.id}>
              <input
                type="checkbox"
                checked={selectedIds.includes(program.id)}
                onChange={() => toggle(program.id)}
              />{" "}
              {program.title}
            </label>
          ))}
        </fieldset>

        <label>
          <input
            type="checkbox"
            checked={includeQr}
            onChange={(e) => setIncludeQr(e.target.checked)}
          />{" "}
          {t("packet.include_qr")}
        </label>

        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={packet.schemes.length === 0}
            onClick={handlePrint}
          >
            {t("packet.print_button")}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={packet.schemes.length === 0}
            onClick={handleDownload}
          >
            {t("packet.download_button")}
          </button>
        </div>
      </div>

      {packet.schemes.length === 0 ? (
        <p className="muted">{t("packet.no_schemes")}</p>
      ) : (
        <>
          <h3>{t("packet.documents_heading")}</h3>
          {packet.documents.length === 0 ? (
            <p className="muted">{t("packet.no_documents")}</p>
          ) : (
            <ul>
              {packet.documents.map((doc) => (
                <li key={doc.id}>
                  <strong>{doc.label}</strong>{" "}
                  <span className="muted">
                    ({t("packet.for_schemes")}: {doc.schemeTitles.join(", ")}
                    {doc.clauses.length > 0 ? ` · ${t("packet.clauses_label")}: ${doc.clauses.join(", ")}` : ""})
                  </span>
                </li>
              ))}
            </ul>
          )}

          {qrResult.error && (
            <p className="checker-message" role="alert">
              {qrResult.error}
            </p>
          )}
          {packet.qrFragment && qrResult.svg && (
            <div className="checker-message">
              <h3>{t("packet.qr_heading")}</h3>
              <p className="muted">{t("packet.qr_privacy_note")}</p>
              <div role="img" aria-label={t("packet.qr_heading")} dangerouslySetInnerHTML={{ __html: qrResult.svg }} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
