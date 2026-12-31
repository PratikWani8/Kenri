// Offline batch verification for multiple eligibility receipt JSON blobs or
// #receipt= fragments. Everything runs locally via WebCrypto with zero network calls.
import {
  importReceiptPublicKeyJwk,
  verifyEligibilityReceipt,
} from "../../../../packages/consent/receipts.mjs";
import {
  decodeReceiptFragment,
  parseEligibilityReceipt,
} from "../../../../packages/packet/eligibility_receipt.mjs";

export const MAX_BATCH_RECEIPTS = 25;

export type BatchReceiptStatus =
  | "trusted_ok"
  | "embedded_ok"
  | "invalid"
  | "parse_failed";

export interface BatchReceiptEntryResult {
  index: number;
  input: string;
  status: BatchReceiptStatus;
  schemeId?: string;
  outcome?: string;
}

export interface BatchReceiptVerificationSummary {
  total: number;
  passed: number;
  failed: number;
  truncated: number;
  results: BatchReceiptEntryResult[];
}

export function splitBatchReceiptInputs(
  raw: string,
  maxItems = MAX_BATCH_RECEIPTS,
): { items: string[]; truncated: number } {
  const safeMax = Math.max(0, Math.floor(maxItems));
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length <= safeMax) {
    return { items: lines, truncated: 0 };
  }
  return {
    items: lines.slice(0, safeMax),
    truncated: lines.length - safeMax,
  };
}

function normalizeBatchLine(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (trimmed.includes("#receipt=") || trimmed.startsWith("receipt=")) {
    return decodeReceiptFragment(trimmed).json;
  }
  return trimmed;
}

function summarizeResults(
  results: BatchReceiptEntryResult[],
  truncated: number,
): BatchReceiptVerificationSummary {
  let passed = 0;
  let failed = 0;
  for (const result of results) {
    if (result.status === "trusted_ok" || result.status === "embedded_ok") {
      passed += 1;
    } else {
      failed += 1;
    }
  }
  return {
    total: results.length,
    passed,
    failed,
    truncated,
    results,
  };
}

export async function verifyReceiptBatch(
  raw: string,
  overrideTrustedKey = "",
  maxItems = MAX_BATCH_RECEIPTS,
): Promise<BatchReceiptVerificationSummary> {
  const { items, truncated } = splitBatchReceiptInputs(raw, maxItems);
  if (items.length === 0) {
    return { total: 0, passed: 0, failed: 0, truncated: 0, results: [] };
  }

  const trimmedKey = overrideTrustedKey.trim();
  let parsedOverrideKey: JsonWebKey | null = null;
  let overrideKeyPromise: Promise<CryptoKey> | null = null;

  if (trimmedKey) {
    try {
      parsedOverrideKey = JSON.parse(trimmedKey) as JsonWebKey;
      overrideKeyPromise = importReceiptPublicKeyJwk(parsedOverrideKey);
      // Pre-validate the override key so malformed keys fail fast and cleanly.
      await overrideKeyPromise;
    } catch {
      const failedResults: BatchReceiptEntryResult[] = items.map((input, idx) => ({
        index: idx + 1,
        input,
        status: "parse_failed",
      }));
      return summarizeResults(failedResults, truncated);
    }
  }

  const results: BatchReceiptEntryResult[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const input = items[i];
    try {
      const normalizedJson = normalizeBatchLine(input);
      const { receipt, publicKey } = parseEligibilityReceipt(normalizedJson);
      const imported = overrideKeyPromise
        ? await overrideKeyPromise
        : await importReceiptPublicKeyJwk(publicKey);
      const valid = await verifyEligibilityReceipt(imported, receipt);
      const status: BatchReceiptStatus = !valid
        ? "invalid"
        : parsedOverrideKey
          ? "trusted_ok"
          : "embedded_ok";
      results.push({
        index: i + 1,
        input,
        status,
        schemeId: typeof receipt.payload?.scheme_id === "string" ? receipt.payload.scheme_id : undefined,
        outcome: typeof receipt.payload?.outcome === "string" ? receipt.payload.outcome : undefined,
      });
    } catch {
      results.push({
        index: i + 1,
        input,
        status: "parse_failed",
      });
    }
  }

  return summarizeResults(results, truncated);
}
