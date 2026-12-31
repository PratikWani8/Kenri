import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  buildCasePacket,
  buildCasePacketHtml,
  buildCasePacketQrSvg,
} from "../src/lib/case-packet.ts";
import {
  LOCALE_DICTIONARIES,
  LOCALE_METADATA,
  SUPPORTED_LOCALES,
  createTranslator,
} from "../src/lib/i18n.ts";

const schemeA = {
  id: "scheme-a",
  slug: "scheme-a",
  title: "Housing Grant",
  region: "India",
  category: "Housing",
  authority: "Ministry A",
  description: "Support for housing costs.",
  source: "https://example.gov/housing",
  published_at: "2026-01-01T00:00:00Z",
  // Injected sensitive fields that must never leak into exports.
  answers: { income: 12345, ssn: "SECRET-999" },
  outcome: "eligible",
  decision_digest: "SECRET-DIGEST",
  rulepack_spec: {
    id: "in.example.housing",
    version: "1.0.0",
    criteria: [
      { id: "id_proof", kind: "verify", label: "Government ID", clause: "Sec 4(1)" },
      { id: "income_proof", kind: "verify", label: "Income certificate", clause: "Sec 4(2)" },
    ],
  },
};

const schemeB = {
  id: "scheme-b",
  slug: "scheme-b",
  title: "Energy Rebate",
  region: "India",
  category: "Energy",
  authority: "Ministry B",
  description: "Discount on utility bills.",
  source: "https://example.gov/energy",
  published_at: "2026-02-01T00:00:00Z",
  rulepack_spec: {
    id: "in.example.energy",
    version: "2.0.0",
    criteria: [
      // Duplicate ID (different casing) — must deduplicate and merge metadata.
      { id: "ID_PROOF", kind: "verify", label: "Government ID", clause: "Rule 9" },
      // Distinct ID with similar display label — must NOT merge.
      { id: "income_proof_recent", kind: "verify", label: "Income certificate", clause: "Rule 10" },
    ],
  },
};

test("buildCasePacket deduplicates by stable ID and preserves all scheme references and clauses", () => {
  const packet = buildCasePacket([schemeA, schemeB], {
    includeQr: true,
    generatedAt: "2026-12-31T00:00:00.000Z",
  });

  assert.equal(packet.schemes.length, 2);
  assert.equal(packet.documents.length, 3);

  const idProof = packet.documents.find((d) => d.id.toLowerCase() === "id_proof");
  assert.ok(idProof);
  assert.deepEqual(idProof.schemeIds, ["scheme-a", "scheme-b"]);
  assert.deepEqual(idProof.schemeTitles, ["Housing Grant", "Energy Rebate"]);
  assert.deepEqual(idProof.sources, ["https://example.gov/housing", "https://example.gov/energy"]);
  assert.deepEqual(idProof.clauses, ["Sec 4(1)", "Rule 9"]);

  // Distinct IDs with identical labels remain separate.
  assert.ok(packet.documents.some((d) => d.id === "income_proof"));
  assert.ok(packet.documents.some((d) => d.id === "income_proof_recent"));
});

test("buildCasePacket never leaks sensitive answers, outcomes, or digests into packet, HTML, or QR", () => {
  const packet = buildCasePacket([schemeA, schemeB], {
    includeQr: true,
    generatedAt: "2026-12-31T00:00:00.000Z",
  });
  const packetJson = JSON.stringify(packet);
  assert.doesNotMatch(packetJson, /SECRET-999|SECRET-DIGEST|12345|"outcome"|"answers"/);

  assert.ok(packet.qrFragment?.startsWith("#receipt="));
  assert.deepEqual(Object.keys(packet.qrPayload).sort(), [
    "document_count",
    "format",
    "generated_at",
    "scheme_ids",
  ]);

  const svg = buildCasePacketQrSvg(packet.qrFragment);
  assert.match(svg, /^<svg\b/);
  assert.match(svg, /<path\b/);

  const html = buildCasePacketHtml(packet, {
    t: createTranslator("en"),
    lang: "en",
    dir: "ltr",
  });
  assert.doesNotMatch(html, /SECRET-999|SECRET-DIGEST|12345/);
  assert.match(html, /@media print/);
  assert.match(html, /break-inside:\s*avoid/);
  assert.match(html, /display:\s*none\s*!important/);
});

test("case packet HTML and packet.* keys support all 7 locales including RTL", () => {
  const packetKeys = Object.keys(LOCALE_DICTIONARIES.en).filter((k) => k.startsWith("packet."));
  assert.ok(packetKeys.length >= 15);

  const packet = buildCasePacket([schemeA], {
    includeQr: true,
    generatedAt: "2026-12-31T00:00:00.000Z",
  });

  for (const locale of SUPPORTED_LOCALES) {
    for (const key of packetKeys) {
      assert.ok(
        typeof LOCALE_DICTIONARIES[locale][key] === "string" &&
          LOCALE_DICTIONARIES[locale][key].trim().length > 0,
        `Missing ${locale}:${key}`,
      );
    }
    const dir = LOCALE_METADATA[locale].dir;
    const html = buildCasePacketHtml(packet, { t: createTranslator(locale), lang: locale, dir });
    assert.match(html, new RegExp(`lang="${locale}" dir="${dir}"`));
  }

  for (const file of [
    "apps/web/src/lib/case-packet.ts",
    "apps/web/src/app/case-packet-builder.tsx",
  ]) {
    const src = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(src, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/, file);
  }
});
