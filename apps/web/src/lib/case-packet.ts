import type { LiveProgram } from "./cloud-programs.ts";
import { encodeQrMatrix, qrMatrixToSvgPath } from "./qr-encode.mjs";

export const CASE_PACKET_ALLOWED_FIELDS = [
  "id",
  "slug",
  "title",
  "authority",
  "region",
  "description",
  "source",
  "rulepack_ref",
  "clauses",
  "documents",
] as const;

export interface PacketDocument {
  id: string;
  label: string;
  schemeIds: string[];
  schemeTitles: string[];
  sources: string[];
  clauses: string[];
}

export interface PacketScheme {
  id: string;
  slug?: string;
  title: string;
  authority: string;
  region: string;
  description: string;
  source: string;
  rulepack_ref: string;
  clauses: string[];
  documents: { id: string; label: string; clause?: string }[];
}

export interface CasePacketQrPayload {
  format: "kenri-case-packet-v1";
  scheme_ids: string[];
  document_count: number;
  generated_at: string;
}

export interface CasePacket {
  schemes: PacketScheme[];
  documents: PacketDocument[];
  qrPayload?: CasePacketQrPayload;
  qrFragment?: string;
}

type Translate = (key: string) => string;

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(url: string): string {
  return /^https:\/\//.test(url) ? escapeHtml(url) : "";
}

function extractSourceUrlMap(program: Pick<LiveProgram, "rulepack_spec">): Map<string, string> {
  const map = new Map<string, string>();
  const sources = program.rulepack_spec?.sources;
  if (!Array.isArray(sources)) return map;
  for (const item of sources) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = trimmed(rec.id);
    const url = trimmed(rec.url);
    if (id && /^https:\/\//.test(url)) {
      map.set(id, url);
    }
  }
  return map;
}

function extractVerifyDocuments(
  program: Pick<LiveProgram, "rulepack_spec">,
  sourceMap: Map<string, string>,
): {
  id: string;
  label: string;
  clause?: string;
  sourceUrl?: string;
}[] {
  const criteria = program.rulepack_spec?.criteria;
  if (!Array.isArray(criteria)) return [];
  const out: { id: string; label: string; clause?: string; sourceUrl?: string }[] = [];
  for (const item of criteria) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || rec.kind !== "verify") continue;
    const id = rec.id.trim();
    if (!id) continue;
    const label = trimmed(rec.label) || trimmed(rec.description) || id.replace(/[_-]+/g, " ");
    const clause = trimmed(rec.clause) || undefined;
    const sourceRef = trimmed(rec.source);
    const sourceUrl = sourceRef ? sourceMap.get(sourceRef) : undefined;
    out.push({ id, label, ...(clause ? { clause } : {}), ...(sourceUrl ? { sourceUrl } : {}) });
  }
  return out;
}

function extractClauses(program: Pick<LiveProgram, "rulepack_spec">): string[] {
  const criteria = program.rulepack_spec?.criteria;
  if (!Array.isArray(criteria)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of criteria) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const clause = trimmed((item as Record<string, unknown>).clause);
    if (clause && !seen.has(clause)) {
      seen.add(clause);
      out.push(clause);
    }
  }
  return out;
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Builds a privacy-first, consolidated multi-scheme case packet strictly
 * from an explicit allowlist of public listing metadata. Never reads or
 * includes eligibility answers, outcomes, or decision digests.
 */
export function buildCasePacket(
  programs: readonly LiveProgram[],
  options?: { includeQr?: boolean; generatedAt?: string },
): CasePacket {
  const schemes: PacketScheme[] = [];
  const docMap = new Map<string, PacketDocument>();

  for (const program of programs) {
    const rpId = trimmed(program.rulepack_spec?.id);
    const rpVersion = trimmed(program.rulepack_spec?.version);
    const rulepackRef = rpId && rpVersion ? `${rpId}@${rpVersion}` : rpId;
    const sourceMap = extractSourceUrlMap(program);
    const docs = extractVerifyDocuments(program, sourceMap);
    const clauses = extractClauses(program);
    const safeSource = /^https:\/\//.test(trimmed(program.source)) ? trimmed(program.source) : "";

    const scheme: PacketScheme = {
      id: program.id,
      ...(program.slug ? { slug: program.slug } : {}),
      title: trimmed(program.title),
      authority: trimmed(program.authority),
      region: trimmed(program.region),
      description: trimmed(program.description),
      source: safeSource,
      rulepack_ref: rulepackRef,
      clauses,
      documents: docs,
    };
    schemes.push(scheme);

    for (const doc of docs) {
      // Deduplicate strictly by normalized stable document ID — never by display label.
      const key = doc.id.toLowerCase();
      const docSources = [doc.sourceUrl, scheme.source].filter((u): u is string => Boolean(u));
      const existing = docMap.get(key);
      if (existing) {
        if (!existing.schemeIds.includes(scheme.id)) existing.schemeIds.push(scheme.id);
        if (scheme.title && !existing.schemeTitles.includes(scheme.title)) {
          existing.schemeTitles.push(scheme.title);
        }
        for (const src of docSources) {
          if (!existing.sources.includes(src)) existing.sources.push(src);
        }
        if (doc.clause && !existing.clauses.includes(doc.clause)) {
          existing.clauses.push(doc.clause);
        }
      } else {
        docMap.set(key, {
          id: doc.id,
          label: doc.label,
          schemeIds: [scheme.id],
          schemeTitles: scheme.title ? [scheme.title] : [],
          sources: [...new Set(docSources)],
          clauses: doc.clause ? [doc.clause] : [],
        });
      }
    }
  }

  const documents = [...docMap.values()];
  const packet: CasePacket = { schemes, documents };

  if (options?.includeQr && schemes.length > 0) {
    const generatedAt = options.generatedAt ?? new Date().toISOString();
    const qrPayload: CasePacketQrPayload = {
      format: "kenri-case-packet-v1",
      scheme_ids: schemes.map((s) => s.id),
      document_count: documents.length,
      generated_at: generatedAt,
    };
    packet.qrPayload = qrPayload;
    packet.qrFragment = `#receipt=${toBase64Url(JSON.stringify(qrPayload))}`;
  }

  return packet;
}

/**
 * Decodes an answer-free #receipt= case packet fragment back into its metadata payload.
 * Returns null if the fragment is malformed or contains unexpected fields.
 */
export function decodeCasePacketFragment(fragment: string): CasePacketQrPayload | null {
  const prefix = "#receipt=";
  if (!fragment.startsWith(prefix)) return null;
  try {
    const b64 = fragment.slice(prefix.length).replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const parsed = JSON.parse(atob(b64 + pad)) as Partial<CasePacketQrPayload>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.format !== "kenri-case-packet-v1" ||
      !Array.isArray(parsed.scheme_ids) ||
      typeof parsed.document_count !== "number" ||
      typeof parsed.generated_at !== "string"
    ) {
      return null;
    }
    return parsed as CasePacketQrPayload;
  } catch {
    return null;
  }
}

/** Encodes the packet's answer-free #receipt= fragment as an inline SVG QR code. */
export function buildCasePacketQrSvg(qrFragment: string): string {
  const matrix = encodeQrMatrix(qrFragment);
  const path = qrMatrixToSvgPath(matrix.modules);
  const size = matrix.size + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 ${size} ${size}" width="144" height="144" role="img" aria-label="QR verification"><rect x="-4" y="-4" width="${size}" height="${size}" fill="#ffffff"/><path d="${path}" fill="#1c2420"/></svg>`;
}

/** Attempts QR SVG generation without throwing on capacity overflow. */
export function tryBuildCasePacketQrSvg(qrFragment: string): { svg: string; error?: string } {
  try {
    return { svg: buildCasePacketQrSvg(qrFragment) };
  } catch (err) {
    return {
      svg: "",
      error: err instanceof Error ? err.message : "QR payload exceeds maximum capacity.",
    };
  }
}

/**
 * Generates a self-contained, print-ready, RTL-compatible HTML dossier for the
 * consolidated case packet with zero external network dependencies.
 */
export function buildCasePacketHtml(
  packet: CasePacket,
  { t, lang, dir }: { t: Translate; lang: string; dir: "ltr" | "rtl" },
): string {
  const schemesHtml = packet.schemes
    .map((s) => {
      const href = safeHref(s.source);
      const clausesHtml = s.clauses.length > 0
        ? `<p><strong>${escapeHtml(t("packet.clauses_label"))}:</strong> ${escapeHtml(s.clauses.join(", "))}</p>`
        : "";
      return `<section class="packet-card">
  <h3>${escapeHtml(s.title)}</h3>
  <p class="muted">${escapeHtml([s.authority, s.region, s.rulepack_ref].filter(Boolean).join(" · "))}</p>
  <p>${escapeHtml(s.description)}</p>
  ${href ? `<p><strong>${escapeHtml(t("packet.source_label"))}:</strong> <a href="${href}">${href}</a></p>` : ""}
  ${clausesHtml}
</section>`;
    })
    .join("\n");

  const docsHtml = packet.documents.length === 0
    ? `<p class="muted">${escapeHtml(t("packet.no_documents"))}</p>`
    : `<ul class="packet-docs">
${packet.documents
  .map((d) => {
    const meta = [
      d.schemeTitles.length > 0 ? `${t("packet.for_schemes")}: ${d.schemeTitles.join(", ")}` : "",
      d.clauses.length > 0 ? `${t("packet.clauses_label")}: ${d.clauses.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return `  <li><label><input type="checkbox" /> <strong>${escapeHtml(d.label)}</strong></label>${meta ? `<div class="muted">${escapeHtml(meta)}</div>` : ""}</li>`;
  })
  .join("\n")}
</ul>`;

  const qrResult = packet.qrFragment ? tryBuildCasePacketQrSvg(packet.qrFragment) : null;
  const qrHtml = packet.qrFragment && qrResult?.svg
    ? `<section class="packet-qr">
  <h3>${escapeHtml(t("packet.qr_heading"))}</h3>
  <p class="muted">${escapeHtml(t("packet.qr_privacy_note"))}</p>
  ${qrResult.svg}
  <p class="packet-fragment"><code>${escapeHtml(packet.qrFragment)}</code></p>
</section>`
    : "";

  return `<!doctype html>
<html lang="${escapeHtml(lang)}" dir="${dir}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(t("packet.heading"))}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 2rem; font-family: system-ui, -apple-system, sans-serif; color: #1c2420; background: #fffdfa; line-height: 1.5; }
    main { max-width: 52rem; margin: 0 auto; }
    h1 { margin: 0 0 0.5rem; font-size: 1.75rem; }
    h2 { margin: 1.75rem 0 0.75rem; font-size: 1.25rem; border-bottom: 1px solid #d9d4c7; padding-bottom: 0.25rem; }
    .muted { color: #4a5550; font-size: 0.9rem; }
    .packet-card { border: 1px solid #d9d4c7; border-radius: 0.6rem; padding: 1rem 1.25rem; margin-bottom: 0.85rem; break-inside: avoid; }
    .packet-card h3 { margin: 0 0 0.25rem; }
    .packet-docs { list-style: none; padding: 0; margin: 0; }
    .packet-docs li { border: 1px solid #e5e0d5; border-radius: 0.5rem; padding: 0.65rem 0.9rem; margin-bottom: 0.5rem; break-inside: avoid; }
    .packet-qr { margin-top: 1.5rem; border: 1px solid #d9d4c7; border-radius: 0.6rem; padding: 1rem 1.25rem; break-inside: avoid; }
    .packet-fragment { word-break: break-all; font-size: 0.75rem; }
    .packet-note { margin-top: 1.5rem; padding: 0.75rem 1rem; background: #f6f4ef; border-radius: 0.5rem; font-size: 0.875rem; break-inside: avoid; }
    @media print {
      body { padding: 0; background: #ffffff; }
      .no-print { display: none !important; }
      .packet-card, .packet-docs li, .packet-qr, .packet-note { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(t("packet.heading"))}</h1>
    <p class="muted">${escapeHtml(t("packet.privacy_note"))}</p>
    <h2>${escapeHtml(t("packet.schemes_heading"))}</h2>
    ${schemesHtml}
    <h2>${escapeHtml(t("packet.documents_heading"))}</h2>
    ${docsHtml}
    ${qrHtml}
    <p class="packet-note">${escapeHtml(t("packet.privacy_note"))}</p>
  </main>
</body>
</html>`;
}
