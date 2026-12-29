import { loadWasmEngine } from './widget/wasm-loader.mjs';

export class KenriApiError extends Error {
  constructor(status, code, message, details = []) {
    super(message);
    this.name = 'KenriApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class KenriWasmError extends Error {
  constructor(message, code = 'wasm_error') {
    super(message);
    this.name = 'KenriWasmError';
    this.code = code;
  }
}

const RETRYABLE_STATUSES = new Set([429, 503]);

function parseRetryAfterMs(header) {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, 10000);
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeMaxRetries(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError('maxRetries must be a non-negative integer.');
  }
  return value;
}

function validateBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new TypeError('baseUrl must be a non-empty http or https URL');
  }
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/?#\s]/i.test(trimmed)) {
    throw new TypeError('baseUrl must be a valid http or https URL with a hostname');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError('baseUrl must be a valid http or https URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`Unsupported baseUrl protocol: ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw new TypeError('baseUrl must include a valid hostname');
  }
  return trimmed;
}

export class KenriClient {
  constructor(baseUrl, fetchImpl = globalThis.fetch, options = {}) {
    this.baseUrl = validateBaseUrl(baseUrl);
    this.fetch = fetchImpl;
    // Requests time out after 10s by default, same as the Python SDK;
    // pass timeoutMs: 0 (or null) to disable.
    this.timeoutMs = options.timeoutMs === undefined ? 10000 : options.timeoutMs;
    this.maxRetries = options.maxRetries === undefined ? 2 : normalizeMaxRetries(options.maxRetries);
    this.retryBaseDelayMs = options.retryBaseDelayMs === undefined ? 100 : Math.max(0, options.retryBaseDelayMs);
    this.maxRetryDelayMs = options.maxRetryDelayMs === undefined ? 2000 : Math.max(0, options.maxRetryDelayMs);
  }

  async _request(path, options = {}) {
    const { timeoutMs = this.timeoutMs, signal, maxRetries = this.maxRetries, ...rest } = options;
    const retries = normalizeMaxRetries(maxRetries);

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) {
        throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
      }
      let timer;
      let fetchSignal = signal;
      if (timeoutMs) {
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), timeoutMs);
        // Honour a caller-provided signal alongside the timeout.
        fetchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      }
      let res;
      try {
        res = await this.fetch(`${this.baseUrl}${path}`, {
          ...rest,
          signal: fetchSignal,
          headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        });
      } finally {
        clearTimeout(timer);
      }

      if (RETRYABLE_STATUSES.has(res.status) && attempt < retries) {
        await res.body?.cancel?.().catch(() => {});
        const retryAfter = parseRetryAfterMs(res.headers?.get?.('Retry-After'));
        const expDelay = Math.min(this.retryBaseDelayMs * 2 ** attempt, this.maxRetryDelayMs);
        await sleepWithSignal(retryAfter ?? expDelay, signal);
        continue;
      }

      // A proxy or gateway can answer with plain text or HTML, so a body that
      // is not JSON must still become a KenriApiError, not a SyntaxError.
      // Preserve caller cancellation if the signal aborts mid-body.
      let body = null;
      let parseFailed = false;
      try {
        body = await res.json();
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason || err;
        }
        if (fetchSignal?.aborted) {
          throw fetchSignal.reason || err;
        }
        if (!(err instanceof SyntaxError)) {
          throw err;
        }
        body = null;
        parseFailed = true;
      }
      if (!res.ok) {
        const err = body?.error || {};
        throw new KenriApiError(res.status, err.code || 'unknown_error', err.message || res.statusText, err.details);
      }
      if (parseFailed) {
        throw new KenriApiError(res.status, 'invalid_json', 'expected a valid JSON response body');
      }
      return body;
    }
  }

  listSchemes(params = {}, options = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    }
    const qs = q.toString();
    return this._request(`/v1/schemes${qs ? `?${qs}` : ''}`, options);
  }

  getSchemeVersions(id, options = {}) {
    return this._request(`/v1/schemes/${encodeURIComponent(id)}/versions`, options);
  }

  evaluate(rulepack, inputs, asOf, options = {}) {
    const { includeHints, ...requestOptions } = options;
    const payload = { rulepack, inputs, as_of: asOf };
    if (includeHints !== undefined) {
      payload.include_hints = includeHints;
    }
    return this._request('/v1/evaluate', {
      ...requestOptions,
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  screen(rulepacks, inputs, asOf, options = {}) {
    const { includeHints, ...requestOptions } = options;
    const payload = { rulepacks, inputs, as_of: asOf };
    if (includeHints !== undefined) {
      payload.include_hints = includeHints;
    }
    return this._request('/v1/screen', {
      ...requestOptions,
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  generatePacket(schemeId, version, inputs, asOf, consent, options = {}) {
    return this._request('/v1/packets', {
      ...options,
      method: 'POST',
      body: JSON.stringify({ scheme_id: schemeId, version, inputs, as_of: asOf, consent }),
    });
  }
}

export class KenriLocalClient {
  constructor(options = {}) {
    this._loadEngine =
      typeof options.loadEngine === 'function' ? options.loadEngine : loadWasmEngine;
    this._evaluator =
      typeof options.evaluator === 'function' ? options.evaluator : null;
    this._screener =
      typeof options.screener === 'function' ? options.screener : null;
    this._hasCustomEngine =
      typeof options.evaluator === 'function' || typeof options.loadEngine === 'function';
    this._expectedSha256 =
      typeof options.expectedSha256 === 'string' && options.expectedSha256.trim() !== ''
        ? options.expectedSha256.trim()
        : undefined;
    this._initPromise = null;
  }

  async _ensureEvaluator() {
    if (this._evaluator) {
      return this._evaluator;
    }
    if (!this._initPromise) {
      const load = () =>
        this._expectedSha256 !== undefined
          ? this._loadEngine({ expectedSha256: this._expectedSha256 })
          : this._loadEngine();
      this._initPromise = Promise.resolve()
        .then(load)
        .then((fn) => {
          if (typeof fn !== 'function') {
            throw new Error('Eligibility engine initialization failed.');
          }
          this._evaluator = fn;
          return fn;
        })
        .catch((err) => {
          this._initPromise = null;
          throw err;
        });
    }
    return this._initPromise;
  }

  async evaluate(rulepack, inputs, asOf, options = {}) {
    if (!rulepack || typeof rulepack !== 'object' || Array.isArray(rulepack)) {
      throw new TypeError('rulepack must be a non-null object.');
    }
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
      throw new TypeError('inputs must be a non-null object.');
    }
    if (typeof asOf !== 'string' || asOf.trim() === '') {
      throw new TypeError('asOf must be a non-empty ISO date string.');
    }

    const evaluator = await this._ensureEvaluator();
    const wasmOpts =
      options.includeHints !== undefined
        ? JSON.stringify({ include_hints: Boolean(options.includeHints) })
        : undefined;
    const raw =
      wasmOpts !== undefined
        ? evaluator(JSON.stringify(rulepack), JSON.stringify(inputs), asOf, wasmOpts)
        : evaluator(JSON.stringify(rulepack), JSON.stringify(inputs), asOf);
    const decision = JSON.parse(raw);
    if (decision && typeof decision === 'object' && 'error' in decision && decision.error) {
      throw new KenriWasmError(String(decision.error));
    }
    return { data: decision };
  }

  async screen(rulepacks, inputs, asOf, options = {}) {
    if (!Array.isArray(rulepacks)) {
      throw new TypeError('rulepacks must be an array.');
    }
    for (const rulepack of rulepacks) {
      if (!rulepack || typeof rulepack !== 'object' || Array.isArray(rulepack)) {
        throw new TypeError('Each rulepack must be a non-null object.');
      }
    }
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
      throw new TypeError('inputs must be a non-null object.');
    }
    if (typeof asOf !== 'string' || asOf.trim() === '') {
      throw new TypeError('asOf must be a non-empty ISO date string.');
    }

    const wasmOpts =
      options.includeHints !== undefined
        ? JSON.stringify({ include_hints: Boolean(options.includeHints) })
        : undefined;
    const jurisdiction = typeof options.jurisdiction === 'string' ? options.jurisdiction : '';

    let screener = this._screener;
    let evaluator = null;
    if (!screener) {
      evaluator = await this._ensureEvaluator();
      if (!this._hasCustomEngine) {
        if (typeof globalThis.kenriScreenExplicit === 'function') {
          screener = globalThis.kenriScreenExplicit;
        } else if (typeof globalThis.kenriScreen === 'function') {
          screener = globalThis.kenriScreen;
        }
      }
    }

    if (screener) {
      const raw =
        wasmOpts !== undefined
          ? screener(
              JSON.stringify(rulepacks),
              jurisdiction,
              JSON.stringify(inputs),
              asOf,
              wasmOpts,
            )
          : screener(JSON.stringify(rulepacks), jurisdiction, JSON.stringify(inputs), asOf);
      const parsed = JSON.parse(raw);
      if (parsed && !Array.isArray(parsed) && typeof parsed === 'object' && 'error' in parsed && parsed.error) {
        throw new KenriWasmError(String(parsed.error));
      }
      return { data: parsed };
    }

    const normalizedJurisdiction = jurisdiction.trim().toUpperCase();
    const targetRulepacks = normalizedJurisdiction
      ? rulepacks.filter(
          (rp) => String(rp.jurisdiction ?? '').trim().toUpperCase() === normalizedJurisdiction,
        )
      : rulepacks;

    const inputsJson = JSON.stringify(inputs);
    const data = targetRulepacks.map((rulepack) => {
      const raw =
        wasmOpts !== undefined
          ? evaluator(JSON.stringify(rulepack), inputsJson, asOf, wasmOpts)
          : evaluator(JSON.stringify(rulepack), inputsJson, asOf);
      const decision = JSON.parse(raw);
      if (decision && typeof decision === 'object' && 'error' in decision && decision.error) {
        throw new KenriWasmError(String(decision.error));
      }
      return decision;
    });
    return { data };
  }
}
