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
  const value = header?.trim();
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return seconds < 0 ? null : Math.min(seconds * 1000, 10000);
  }

  const now = Date.now();
  const retryAt = parseHttpDate(value, now);
  return retryAt === null ? null : Math.max(0, Math.min(retryAt - now, 10000));
}

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

function parseHttpDate(value, now) {
  // Normalize IMF-fixdate, RFC 850 and asctime to the same UTC fields.
  const imf = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([a-z]{3}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/i.exec(value);
  const obsolete = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([a-z]{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/i.exec(value);
  let fields = imf || obsolete;
  if (!fields) {
    const match = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([a-z]{3}) ( [1-9]|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/i.exec(value);
    if (!match) return null;
    const [, month, day, time, year] = match;
    fields = [value, day, month, year, time];
  }

  const day = Number(fields[1]);
  const month = MONTHS.indexOf(fields[2].toLowerCase());
  let year = Number(fields[3]);
  const [hour, minute, second] = fields[4].split(':').map(Number);
  if (month < 0 || hour > 23 || minute > 59 || second > 59) return null;

  const date = new Date(0);
  date.setUTCHours(hour, minute, second);
  if (obsolete) {
    // RFC 9110: choose the latest matching year at most 50 years ahead.
    const limit = new Date(now);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    year += Math.floor((limit.getUTCFullYear() - year) / 100) * 100;
    date.setUTCFullYear(year, month, day);
    if (date > limit) year -= 100;
  }
  date.setUTCFullYear(year, month, day);
  // Date silently rolls impossible days into an adjacent month.
  if (date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
  return date.getTime();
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
    const { timeoutMs = this.timeoutMs, signal, maxRetries = this.maxRetries, headers, ...rest } = options;
    // Content-Type only when there is a body: a GET with it is not a "simple"
    // request, so browsers would send a CORS preflight for every list call.
    const requestHeaders = {
      ...(rest.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(headers || {}),
    };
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
          headers: requestHeaders,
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
    const { includeHints, jurisdiction, ...requestOptions } = options;
    const payload = { rulepacks, inputs, as_of: asOf };
    if (typeof jurisdiction === 'string' && jurisdiction !== '') {
      payload.jurisdiction = jurisdiction;
    }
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

function validateLocalInputs(rulepack, inputs) {
  if (!rulepack || typeof rulepack !== 'object' || Array.isArray(rulepack)) {
    throw new TypeError('rulepack must be a non-null object.');
  }
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
    throw new TypeError('inputs must be a non-null object.');
  }
}

function localOptions({ includeHints, provenances }) {
  if (includeHints === undefined && provenances === undefined) return undefined;
  return JSON.stringify({
    include_hints: includeHints === undefined ? undefined : Boolean(includeHints),
    provenances,
  });
}

function parseWasmResult(raw) {
  const data = JSON.parse(raw);
  if (data?.error) throw new KenriWasmError(String(data.error));
  return data;
}

export class KenriLocalClient {
  constructor(options = {}) {
    this._loadEngine =
      typeof options.loadEngine === 'function' ? options.loadEngine : loadWasmEngine;
    this._evaluator =
      typeof options.evaluator === 'function' ? options.evaluator : null;
    this._screener =
      typeof options.screener === 'function' ? options.screener : null;
    this._simulator = typeof options.simulator === 'function' ? options.simulator : null;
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
    validateLocalInputs(rulepack, inputs);
    if (typeof asOf !== 'string' || asOf.trim() === '') {
      throw new TypeError('asOf must be a non-empty ISO date string.');
    }

    const evaluator = await this._ensureEvaluator();
    const wasmOpts = localOptions(options);
    const raw =
      wasmOpts !== undefined
        ? evaluator(JSON.stringify(rulepack), JSON.stringify(inputs), asOf, wasmOpts)
        : evaluator(JSON.stringify(rulepack), JSON.stringify(inputs), asOf);
    return { data: parseWasmResult(raw) };
  }

  async simulate(rulepack, inputs, from, to, step = '') {
    validateLocalInputs(rulepack, inputs);
    if (typeof from !== 'string' || !from.trim() || typeof to !== 'string' || !to.trim()) {
      throw new TypeError('from and to must be non-empty ISO date strings.');
    }
    if (typeof step !== 'string') throw new TypeError('step must be a string.');

    let simulator = this._simulator;
    if (!simulator && !this._hasCustomEngine) {
      await this._ensureEvaluator();
      simulator = globalThis.kenriSimulate;
    }
    if (typeof simulator !== 'function') {
      throw new KenriWasmError('kenriSimulate is unavailable. Load a compatible engine or provide a simulator.');
    }
    const raw = simulator(JSON.stringify(rulepack), JSON.stringify(inputs), from, to, step);
    return { data: parseWasmResult(raw) };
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

    const wasmOpts = localOptions(options);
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
      return { data: parseWasmResult(raw) };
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
      return parseWasmResult(raw);
    });
    return { data };
  }
}
