import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  exportReceiptPublicKeyJwk,
  generateReceiptKeyPair,
  signEligibilityReceipt,
} from "../../../packages/consent/receipts.mjs";
import {
  encodeReceiptFragment,
  serializeEligibilityReceipt,
} from "../../../packages/packet/eligibility_receipt.mjs";
import {
  MAX_BATCH_RECEIPTS,
  splitBatchReceiptInputs,
  verifyReceiptBatch,
} from "../src/lib/batch-receipt-verify.ts";
import { SUPPORTED_LOCALES } from "../src/lib/i18n.ts";

const decision = {
  scheme_id: "sample.scheme",
  version: "1.0",
  rulepack_digest: "a".repeat(64),
  decision_digest: "b".repeat(64),
  outcome: "eligible",
  as_of: "2026-12-31",
};

async function makeSignedReceipt(overrideDecision = decision) {
  const keys = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, overrideDecision);
  const publicJwk = await exportReceiptPublicKeyJwk(keys.publicKey);
  const json = serializeEligibilityReceipt(receipt, publicJwk);
  return { keys, publicJwk, receipt, json };
}

test("splitBatchReceiptInputs trims blanks and caps at MAX_BATCH_RECEIPTS", () => {
  const lines = Array.from({ length: MAX_BATCH_RECEIPTS + 5 }, (_, i) => `  line-${i + 1}  `);
  const raw = ["", "   ", ...lines, ""].join("\n");
  const { items, truncated } = splitBatchReceiptInputs(raw);
  assert.equal(items.length, MAX_BATCH_RECEIPTS);
  assert.equal(truncated, 5);
  assert.equal(items[0], "line-1");
  assert.equal(items[MAX_BATCH_RECEIPTS - 1], `line-${MAX_BATCH_RECEIPTS}`);
});

test("verifyReceiptBatch verifies JSON blobs, #receipt= fragments, and full URLs offline", async () => {
  const one = await makeSignedReceipt({ ...decision, scheme_id: "scheme.one" });
  const two = await makeSignedReceipt({ ...decision, scheme_id: "scheme.two" });
  const frag = encodeReceiptFragment(two.json);
  const url = `https://kenri.example/verify/${frag}`;

  const tamperedObj = JSON.parse(one.json);
  tamperedObj.payload = { ...tamperedObj.payload, outcome: "ineligible" };

  const raw = [one.json, frag, url, JSON.stringify(tamperedObj), "not-valid-json", ""].join("\n");
  const summary = await verifyReceiptBatch(raw);

  assert.equal(summary.total, 5);
  assert.equal(summary.passed, 3);
  assert.equal(summary.failed, 2);
  assert.equal(summary.truncated, 0);
  assert.deepEqual(
    summary.results.map((r) => r.status),
    ["embedded_ok", "embedded_ok", "embedded_ok", "invalid", "parse_failed"],
  );
  assert.equal(summary.results[0].schemeId, "scheme.one");
  assert.equal(summary.results[1].schemeId, "scheme.two");
});

test("verifyReceiptBatch validates against a supplied trusted public key", async () => {
  const trusted = await makeSignedReceipt({ ...decision, scheme_id: "scheme.trusted" });
  const other = await makeSignedReceipt({ ...decision, scheme_id: "scheme.other" });
  const raw = [trusted.json, other.json].join("\n");

  const summary = await verifyReceiptBatch(raw, JSON.stringify(trusted.publicJwk));
  assert.equal(summary.total, 2);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.results.map((r) => r.status), ["trusted_ok", "invalid"]);

  const badKeySummary = await verifyReceiptBatch(raw, "{not-json");
  assert.equal(badKeySummary.passed, 0);
  assert.equal(badKeySummary.failed, 2);
  assert.deepEqual(badKeySummary.results.map((r) => r.status), ["parse_failed", "parse_failed"]);
});

test("verifyReceiptBatch enforces empty input and batch cap cleanly", async () => {
  const empty = await verifyReceiptBatch("   \n\n  ");
  assert.deepEqual(empty, { total: 0, passed: 0, failed: 0, truncated: 0, results: [] });

  const one = await makeSignedReceipt();
  const lines = Array.from({ length: MAX_BATCH_RECEIPTS + 3 }, () => one.json).join("\n");
  const capped = await verifyReceiptBatch(lines);
  assert.equal(capped.total, MAX_BATCH_RECEIPTS);
  assert.equal(capped.passed, MAX_BATCH_RECEIPTS);
  assert.equal(capped.truncated, 3);
});

test("batch verifier makes zero network calls and all 7 locales define batch strings", () => {
  const helper = fs.readFileSync("apps/web/src/lib/batch-receipt-verify.ts", "utf8");
  assert.doesNotMatch(helper, /\bfetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|indexedDB/);

  const keys = [
    "receipt.batch_heading",
    "receipt.batch_description",
    "receipt.batch_input_label",
    "receipt.batch_verify_button",
    "receipt.batch_summary",
    "receipt.batch_truncated",
    "receipt.batch_empty",
    "receipt.batch_status_trusted_ok",
    "receipt.batch_status_embedded_ok",
    "receipt.batch_status_invalid",
    "receipt.batch_status_parse_failed",
  ];
  for (const locale of SUPPORTED_LOCALES) {
    const dict = JSON.parse(fs.readFileSync(`apps/web/src/i18n/${locale}.json`, "utf8"));
    for (const key of keys) {
      assert.equal(typeof dict[key], "string", `${locale} missing ${key}`);
      assert.ok(dict[key].trim().length > 0, `${locale} empty ${key}`);
    }
  }
});
