import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  ensureWasmEngine,
  getLastWasmLoadResult,
  loadWasmEngine,
} from "../src/lib/wasm-engine.ts";

// Minimal valid WASM binary header: magic "\0asm" + version 1.
const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function withMockWindow(fn) {
  const prevWindow = globalThis.window;
  const mockWin = {};
  globalThis.window = mockWin;
  return Promise.resolve()
    .then(() => fn(mockWin))
    .finally(() => {
      if (prevWindow === undefined) {
        delete globalThis.window;
      } else {
        globalThis.window = prevWindow;
      }
    });
}

function makeResponse({ ok = true, status = 200, contentType = "application/wasm", bytes = MINIMAL_WASM } = {}) {
  return {
    ok,
    status,
    headers: new Headers(contentType ? { "content-type": contentType } : {}),
    arrayBuffer: async () => bytes.slice().buffer,
  };
}

test("loadWasmEngine reports missing_go_runtime when window.Go is absent (#318)", async () => {
  await withMockWindow(async () => {
    const res = await loadWasmEngine({ fetchImpl: async () => makeResponse() });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "missing_go_runtime");
    assert.deepEqual(getLastWasmLoadResult(), res);
  });
});

test("loadWasmEngine distinguishes network errors (HTTP error and thrown fetch) (#318)", async () => {
  await withMockWindow(async (win) => {
    win.Go = class {
      importObject = {};
      run() {}
    };
    const httpErr = await loadWasmEngine({
      fetchImpl: async () => makeResponse({ ok: false, status: 503 }),
    });
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.reason, "network");
    assert.match(httpErr.detail ?? "", /503/);

    const throwErr = await loadWasmEngine({
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(throwErr.ok, false);
    assert.equal(throwErr.reason, "network");
    assert.match(throwErr.detail ?? "", /offline/);
  });
});

test("loadWasmEngine reports mime error on non-wasm Content-Type (#318)", async () => {
  await withMockWindow(async (win) => {
    win.Go = class {
      importObject = {};
      run() {}
    };
    const res = await loadWasmEngine({
      fetchImpl: async () => makeResponse({ contentType: "text/html; charset=utf-8" }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "mime");
    assert.match(res.detail ?? "", /text\/html/);
  });
});

test("loadWasmEngine reports integrity error on SHA-256 mismatch or bad digest (#318)", async () => {
  await withMockWindow(async (win) => {
    win.Go = class {
      importObject = {};
      run() {}
    };
    const badHex = await loadWasmEngine({
      fetchImpl: async () => makeResponse(),
      expectedSha256: "not-hex",
    });
    assert.equal(badHex.ok, false);
    assert.equal(badHex.reason, "integrity");

    const mismatch = await loadWasmEngine({
      fetchImpl: async () => makeResponse(),
      expectedSha256: "0".repeat(64),
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.reason, "integrity");
    assert.match(mismatch.detail ?? "", /SHA-256 mismatch/);
  });
});

test("loadWasmEngine distinguishes instantiate and missing_entrypoint errors (#318)", async () => {
  await withMockWindow(async (win) => {
    win.Go = class {
      importObject = {};
      run() {}
    };
    const badWasm = await loadWasmEngine({
      fetchImpl: async () => makeResponse({ bytes: new Uint8Array([1, 2, 3, 4]) }),
    });
    assert.equal(badWasm.ok, false);
    assert.equal(badWasm.reason, "instantiate");

    const noEntrypoint = await loadWasmEngine({
      fetchImpl: async () => makeResponse({ bytes: MINIMAL_WASM }),
    });
    assert.equal(noEntrypoint.ok, false);
    assert.equal(noEntrypoint.reason, "missing_entrypoint");
  });
});

test("ensureWasmEngine returns true when matching SHA-256 and kenriEvaluate registers (#318)", async () => {
  const digest = createHash("sha256").update(MINIMAL_WASM).digest("hex");
  await withMockWindow(async (win) => {
    win.Go = class {
      importObject = {};
      run() {
        win.kenriEvaluate = () => "{}";
      }
    };
    const ok = await ensureWasmEngine({
      fetchImpl: async () => makeResponse({ bytes: MINIMAL_WASM }),
      expectedSha256: digest,
    });
    assert.equal(ok, true);
    assert.deepEqual(getLastWasmLoadResult(), { ok: true });
  });
});
