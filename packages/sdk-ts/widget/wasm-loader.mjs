let enginePromise = null;

const runtimeUrl = new URL(
  "./kenri-wasm-runtime.js",
  import.meta.url,
);

const wasmUrl = new URL(
  "./kenri.wasm",
  import.meta.url,
);

const DEFAULT_READY_TIMEOUT_MS = 5000;

function normalizeHexDigest(expected) {
  const trimmed = String(expected).trim().toLowerCase();
  return trimmed.startsWith("sha256:") ? trimmed.slice(7) : trimmed;
}

async function verifyWasmSha256(bytes, expectedSha256) {
  if (!expectedSha256) {
    return;
  }
  const expected = normalizeHexDigest(expectedSha256);
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error("Invalid expectedSha256 digest format.");
  }
  if (!globalThis.crypto?.subtle?.digest) {
    throw new Error("Web Crypto API is unavailable for WASM integrity verification.");
  }
  const hashBuffer = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const actual = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (actual !== expected) {
    throw new Error("WASM integrity check failed: SHA-256 digest mismatch.");
  }
}

async function waitForEvaluator(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (typeof globalThis.kenriEvaluate !== "function") {
    if (Date.now() >= deadline) {
      throw new Error("Eligibility engine initialization timed out.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return globalThis.kenriEvaluate;
}

async function initializeEngine(options = {}) {
  if (typeof globalThis.kenriEvaluate === "function") {
    return globalThis.kenriEvaluate;
  }

  // Load the Go runtime if it is not already available.
  if (typeof globalThis.Go !== "function") {
    await import(runtimeUrl.href);
  }

  if (typeof globalThis.Go !== "function") {
    throw new Error("Go WASM runtime is unavailable.");
  }

  const go = new globalThis.Go();

  const response = await fetch(wasmUrl.href, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });

  if (!response.ok) {
    throw new Error("Could not load the eligibility engine.");
  }

  const bytes = await response.arrayBuffer();
  await verifyWasmSha256(bytes, options.expectedSha256);

  const { instance } = await WebAssembly.instantiate(
    bytes,
    go.importObject,
  );

  // Go continues running to expose its JavaScript functions.
  void Promise.resolve(go.run(instance)).catch(() => {
    enginePromise = null;
  });

  const timeoutMs =
    typeof options.readyTimeoutMs === "number" && options.readyTimeoutMs > 0
      ? options.readyTimeoutMs
      : DEFAULT_READY_TIMEOUT_MS;

  return waitForEvaluator(timeoutMs);
}

export function loadWasmEngine(options = {}) {
  if (!enginePromise) {
    enginePromise = initializeEngine(options).catch((error) => {
      enginePromise = null;
      throw error;
    });
  }

  return enginePromise;
}
