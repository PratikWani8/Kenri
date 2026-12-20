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

export class KenriClient {
  constructor(baseUrl, fetchImpl = globalThis.fetch, options = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetch = fetchImpl;
    // Requests time out after 10s by default, same as the Python SDK;
    // pass timeoutMs: 0 (or null) to disable.
    this.timeoutMs = options.timeoutMs === undefined ? 10000 : options.timeoutMs;
  }

  async _request(path, options = {}) {
    const { timeoutMs = this.timeoutMs, signal, ...rest } = options;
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
    // A proxy or gateway can answer with plain text or HTML, so a body that
    // is not JSON must still become a KenriApiError, not a SyntaxError.
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      const err = body?.error || {};
      throw new KenriApiError(res.status, err.code || 'unknown_error', err.message || res.statusText, err.details);
    }
    return body;
  }

  listSchemes(params = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    }
    const qs = q.toString();
    return this._request(`/v1/schemes${qs ? `?${qs}` : ''}`);
  }

  getSchemeVersions(id) {
    return this._request(`/v1/schemes/${encodeURIComponent(id)}/versions`);
  }

  evaluate(rulepack, inputs, asOf) {
    return this._request('/v1/evaluate', {
      method: 'POST',
      body: JSON.stringify({ rulepack, inputs, as_of: asOf }),
    });
  }

  screen(rulepacks, inputs, asOf) {
    return this._request('/v1/screen', {
      method: 'POST',
      body: JSON.stringify({ rulepacks, inputs, as_of: asOf }),
    });
  }

  generatePacket(schemeId, version, inputs, asOf, consent) {
    return this._request('/v1/packets', {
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
    this._initPromise = null;
  }

  async _ensureEvaluator() {
    if (this._evaluator) {
      return this._evaluator;
    }
    if (!this._initPromise) {
      this._initPromise = Promise.resolve()
        .then(() => this._loadEngine())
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

  async evaluate(rulepack, inputs, asOf) {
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
    const raw = evaluator(
      JSON.stringify(rulepack),
      JSON.stringify(inputs),
      asOf,
    );
    const decision = JSON.parse(raw);
    return { data: decision };
  }

  async screen(rulepacks, inputs, asOf) {
    if (!Array.isArray(rulepacks)) {
      throw new TypeError('rulepacks must be an array.');
    }
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
      throw new TypeError('inputs must be a non-null object.');
    }
    if (typeof asOf !== 'string' || asOf.trim() === '') {
      throw new TypeError('asOf must be a non-empty ISO date string.');
    }

    const evaluator = await this._ensureEvaluator();
    const inputsJson = JSON.stringify(inputs);
    const data = rulepacks.map((rulepack) => {
      if (!rulepack || typeof rulepack !== 'object' || Array.isArray(rulepack)) {
        throw new TypeError('Each rulepack must be a non-null object.');
      }
      const raw = evaluator(JSON.stringify(rulepack), inputsJson, asOf);
      return JSON.parse(raw);
    });
    return { data };
  }
}
