import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  MANUAL_COPY_HINT_KEY,
  clearManualCopyHint,
  createRevisionGuard,
  detectQrScanSupport,
  getBarcodeDetectorConstructor,
  tryWriteClipboard,
} from "../src/lib/receipt-capabilities.ts";

const panelPath = "apps/web/src/app/programs/detail/eligibility-receipt-panel.tsx";
const NEW_KEYS = [
  "receipt.copy_manual_label",
  "receipt.copy_manual_hint",
  "receipt.qr_scan_unavailable_hint",
  "receipt.qr_scan_partial_hint",
];

class FakeBarcodeDetector {
  async detect() {
    return [];
  }
}

test("tryWriteClipboard writes text when the clipboard API is available", async () => {
  const written = [];
  const scope = { navigator: { clipboard: { writeText: async (text) => { written.push(text); } } } };
  assert.equal(await tryWriteClipboard("receipt-json", scope), true);
  assert.deepEqual(written, ["receipt-json"]);
});

test("tryWriteClipboard returns false instead of throwing when the clipboard is missing", async () => {
  // Non-secure contexts expose no navigator.clipboard at all.
  assert.equal(await tryWriteClipboard("x", { navigator: {} }), false);
  assert.equal(await tryWriteClipboard("x", { navigator: { clipboard: {} } }), false);
  assert.equal(await tryWriteClipboard("x", {}), false);
  assert.equal(await tryWriteClipboard("x", undefined), false);
});

test("tryWriteClipboard returns false when the browser rejects the write", async () => {
  const scope = {
    navigator: { clipboard: { writeText: async () => { throw new DOMException("denied", "NotAllowedError"); } } },
  };
  assert.equal(await tryWriteClipboard("x", scope), false);
});

test("QR scanning is reported unavailable without BarcodeDetector (Firefox, Safari)", () => {
  const scope = {
    createImageBitmap: async () => ({}),
    navigator: { mediaDevices: { getUserMedia: async () => ({}) } },
  };
  assert.equal(getBarcodeDetectorConstructor(scope), null);
  assert.deepEqual(detectQrScanSupport(scope), { image: false, camera: false });
  assert.deepEqual(detectQrScanSupport(undefined), { image: false, camera: false });
});

test("QR scanning paths are reported separately when BarcodeDetector exists", () => {
  const full = {
    BarcodeDetector: FakeBarcodeDetector,
    createImageBitmap: async () => ({}),
    navigator: { mediaDevices: { getUserMedia: async () => ({}) } },
  };
  assert.equal(getBarcodeDetectorConstructor(full), FakeBarcodeDetector);
  assert.deepEqual(detectQrScanSupport(full), { image: true, camera: true });

  const noCamera = { BarcodeDetector: FakeBarcodeDetector, createImageBitmap: async () => ({}), navigator: {} };
  assert.deepEqual(detectQrScanSupport(noCamera), { image: true, camera: false });

  const notAConstructor = { ...full, BarcodeDetector: {} };
  assert.deepEqual(detectQrScanSupport(notAConstructor), { image: false, camera: false });
});

test("receipt panel routes clipboard writes through the guard and gates scan controls", () => {
  const ui = fs.readFileSync(panelPath, "utf8");
  assert.doesNotMatch(ui, /navigator\.clipboard\.writeText/);
  assert.match(ui, /tryWriteClipboard\(/);
  assert.match(ui, /disabled=\{busy \|\| !scanSupport\?\.camera\}/);
  assert.match(ui, /disabled=\{!scanSupport\?\.image\}/);
  assert.match(ui, /readOnly\s+value=\{manualCopy\.text\}/);
  // The manual-copy hint key is exported from the capabilities module as MANUAL_COPY_HINT_KEY.
  const lib = fs.readFileSync("apps/web/src/lib/receipt-capabilities.ts", "utf8");
  for (const key of NEW_KEYS) {
    assert.ok(ui.includes(`"${key}"`) || lib.includes(`"${key}"`), `${key} should be used by the panel`);
  }
  assert.match(ui, /setMessageKey\(MANUAL_COPY_HINT_KEY\)/);
});

test("new receipt fallback strings exist in every locale", () => {
  for (const file of fs.readdirSync("apps/web/src/i18n").filter((name) => name.endsWith(".json"))) {
    const dict = JSON.parse(fs.readFileSync(`apps/web/src/i18n/${file}`, "utf8"));
    for (const key of NEW_KEYS) {
      assert.equal(typeof dict[key], "string", `${file}:${key}`);
      assert.ok(dict[key].trim().length > 0, `${file}:${key}`);
    }
  }
  const en = JSON.parse(fs.readFileSync("apps/web/src/i18n/en.json", "utf8"));
  assert.match(en["receipt.qr_scan_unavailable_hint"], /#receipt=/);
  assert.match(en["receipt.qr_scan_unavailable_hint"], /JSON/);
});

test("a copy that fails after the receipt changed does not bring the old text back", async () => {
  // Mirrors copyWithFallback: the result is applied only if the attempt is still current.
  const guard = createRevisionGuard();
  let rejectWrite;
  const scope = {
    navigator: { clipboard: { writeText: () => new Promise((_, reject) => { rejectWrite = reject; }) } },
  };
  let manualCopy = null;
  const attempt = guard.next();
  const pending = tryWriteClipboard("receipt A", scope).then((copied) => {
    if (!guard.isCurrent(attempt)) return;
    if (!copied) manualCopy = { text: "receipt A", attempt };
  });
  guard.invalidate(); // user pastes receipt B before the clipboard answers
  rejectWrite(new DOMException("denied", "NotAllowedError"));
  await pending;
  assert.equal(manualCopy, null);
});

test("a newer copy attempt makes the older one stale", () => {
  const guard = createRevisionGuard();
  const first = guard.next();
  const second = guard.next();
  assert.equal(guard.isCurrent(first), false);
  assert.equal(guard.isCurrent(second), true);
  guard.invalidate();
  assert.equal(guard.isCurrent(second), false);
});

test("clearing the manual-copy field clears only its own hint", () => {
  assert.equal(MANUAL_COPY_HINT_KEY, "receipt.copy_manual_hint");
  assert.equal(clearManualCopyHint("receipt.copy_manual_hint"), "");
  assert.equal(clearManualCopyHint("receipt.exported_msg"), "receipt.exported_msg");
  assert.equal(clearManualCopyHint(""), "");
});

test("receipt panel reselects on every failure and drops stale copy results", () => {
  const ui = fs.readFileSync(panelPath, "utf8");
  // A fresh object per failure re-runs the focus/select effect even for the same text.
  assert.match(ui, /setManualCopy\(\{ text, attempt \}\)/);
  assert.match(ui, /\}, \[manualCopy\]\);/);
  // The clipboard result is ignored once the attempt is stale.
  assert.match(ui, /const copied = await tryWriteClipboard\(text\);\s+if \(!copyGuard\.isCurrent\(attempt\)\) return;/);
  // Clearing the field invalidates pending copies and removes its hint.
  assert.match(ui, /function clearManualCopy\(\) \{\s+copyGuard\.invalidate\(\);\s+setManualCopy\(null\);\s+setMessageKey\(clearManualCopyHint\);/);
  const onReceiptChange = ui.slice(ui.indexOf("function onReceiptChange"), ui.indexOf("async function encryptForCaseworker"));
  assert.match(onReceiptChange, /clearManualCopy\(\);/);
  assert.doesNotMatch(ui, /setManualCopyText/);
});
