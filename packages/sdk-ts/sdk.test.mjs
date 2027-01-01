import test from 'node:test';
import assert from 'node:assert/strict';
import { KenriClient, KenriLocalClient, KenriApiError, KenriWasmError } from './index.mjs';

function recordingClient() {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({ data: { outcome: 'eligible' } }) };
  };
  return { calls, client: new KenriClient('http://localhost:8080/', mockFetch) };
}

test('KenriClient listSchemes and evaluate', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: { outcome: 'eligible' } }),
    };
  };
  const client = new KenriClient('http://localhost:8080/', mockFetch);
  await client.listSchemes({ jurisdiction: 'IN', page: 1 });
  assert.equal(calls[0].url, 'http://localhost:8080/v1/schemes?jurisdiction=IN&page=1');

  const res = await client.evaluate({ id: 's1' }, { enrolled: true }, '2026-06-01');
  assert.equal(res.data.outcome, 'eligible');
});

test('custom headers keep the default Content-Type and the rest of the request', async () => {
  const { calls, client } = recordingClient();
  await client._request('/v1/evaluate', {
    method: 'POST',
    body: '{"as_of":"2026-06-01"}',
    headers: { 'X-Request-Id': 'synthetic-trace' },
  });
  assert.deepEqual(calls[0].opts.headers, {
    'Content-Type': 'application/json',
    'X-Request-Id': 'synthetic-trace',
  });
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.body, '{"as_of":"2026-06-01"}');
});

test('an explicit Content-Type overrides the default', async () => {
  const { calls, client } = recordingClient();
  await client._request('/v1/schemes', { headers: { 'Content-Type': 'application/vnd.kenri+json' } });
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/vnd.kenri+json');
});

test('KenriClient throws KenriApiError on non-2xx', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    json: async () => ({ error: { code: 'scheme_not_found', message: 'scheme not found' } }),
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  await assert.rejects(
    () => client.getSchemeVersions('missing'),
    (err) => err instanceof KenriApiError && err.status === 404 && err.code === 'scheme_not_found',
  );
});

test('generatePacket posts the documented PacketRequest body', async () => {
  const { calls, client } = recordingClient();
  await client.generatePacket('pm-kisan', '2026.1', { land_holding: 1.5 }, '2026-06-01', true);
  assert.equal(calls[0].url, 'http://localhost:8080/v1/packets');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    scheme_id: 'pm-kisan',
    version: '2026.1',
    inputs: { land_holding: 1.5 },
    as_of: '2026-06-01',
    consent: true,
  });
});

test('generatePacket surfaces the documented 501 as KenriApiError', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 501,
    statusText: 'Not Implemented',
    json: async () => ({
      error: {
        code: 'packet_generation_unavailable',
        message: 'application packet generation is not yet available',
      },
    }),
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  await assert.rejects(
    () => client.generatePacket('pm-kisan', '2026.1', {}, '2026-06-01', true),
    (err) => err instanceof KenriApiError && err.status === 501 && err.code === 'packet_generation_unavailable',
  );
});

test('a non-JSON error body is still a KenriApiError, not a SyntaxError', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 502,
    statusText: 'Bad Gateway',
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  await assert.rejects(
    () => client.listSchemes(),
    (err) => err instanceof KenriApiError && err.status === 502 && err.code === 'unknown_error',
  );
});

test('a non-JSON 200 OK response throws KenriApiError with invalid_json', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  await assert.rejects(
    () => client.listSchemes(),
    (err) => err instanceof KenriApiError && err.status === 200 && err.code === 'invalid_json',
  );
});

test('requests abort after timeoutMs', async () => {
  const mockFetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const client = new KenriClient('http://localhost:8080', mockFetch, { timeoutMs: 10 });
  await assert.rejects(() => client.listSchemes(), /aborted/);
});

test('a caller AbortSignal still aborts the request', async () => {
  const mockFetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  const controller = new AbortController();
  const pending = client._request('/v1/schemes', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /aborted/);
});

test('KenriLocalClient evaluate and screen match the HTTP client contract without network calls', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', () => {
    assert.fail('KenriLocalClient must not make HTTP requests');
  });

  let initCount = 0;
  const local = new KenriLocalClient({
    loadEngine: async () => {
      initCount++;
      return (rulepackJson, inputsJson, asOf) => {
        const rp = JSON.parse(rulepackJson);
        const inp = JSON.parse(inputsJson);
        return JSON.stringify({
          scheme_id: rp.id,
          as_of: asOf,
          outcome: inp.enrolled ? 'eligible' : 'ineligible',
          criteria: [],
          missing_inputs: [],
        });
      };
    },
  });

  const [single, batch] = await Promise.all([
    local.evaluate({ id: 's1' }, { enrolled: true }, '2026-12-20'),
    local.screen([{ id: 's1' }, { id: 's2' }], { enrolled: false }, '2026-12-20'),
  ]);

  assert.equal(initCount, 1, 'concurrent calls must share one initialization');
  assert.equal(single.data.scheme_id, 's1');
  assert.equal(single.data.outcome, 'eligible');
  assert.equal(batch.data.length, 2);
  assert.equal(batch.data[0].outcome, 'ineligible');
  assert.equal(batch.data[1].scheme_id, 's2');
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('KenriLocalClient clears failed initialization so later calls can retry', async () => {
  let attempts = 0;
  const local = new KenriLocalClient({
    loadEngine: async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error('wasm load failed');
      }
      return () => JSON.stringify({ outcome: 'needs_info', criteria: [], missing_inputs: [] });
    },
  });

  await assert.rejects(() => local.evaluate({ id: 's1' }, {}, '2026-12-20'), /wasm load failed/);
  const recovered = await local.evaluate({ id: 's1' }, {}, '2026-12-20');
  assert.equal(recovered.data.outcome, 'needs_info');
  assert.equal(attempts, 2);
});

test('KenriLocalClient rejects invalid arguments cleanly', async () => {
  const local = new KenriLocalClient({
    evaluator: () => JSON.stringify({ outcome: 'eligible' }),
  });

  await assert.rejects(() => local.evaluate(null, {}, '2026-12-20'), TypeError);
  await assert.rejects(() => local.evaluate({ id: 's1' }, null, '2026-12-20'), TypeError);
  await assert.rejects(() => local.evaluate({ id: 's1' }, {}, ''), TypeError);
  await assert.rejects(() => local.screen('not-an-array', {}, '2026-12-20'), TypeError);
});

test('KenriLocalClient throws KenriWasmError when WASM returns an error payload', async () => {
  const local = new KenriLocalClient({
    evaluator: () => JSON.stringify({ error: 'bad rulepack' }),
  });

  await assert.rejects(
    () => local.evaluate({ id: 's1' }, {}, '2026-12-20'),
    (err) => err instanceof KenriWasmError && err.message === 'bad rulepack',
  );
  await assert.rejects(
    () => local.screen([{ id: 's1' }], {}, '2026-12-20'),
    (err) => err instanceof KenriWasmError && err.message === 'bad rulepack',
  );
});

test('KenriClient retries on 429 and 503 with Retry-After and stops on non-retryable errors', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Headers({ 'Retry-After': '0' }),
        json: async () => ({ error: { code: 'rate_limited', message: 'slow down' } }),
      };
    }
    if (calls === 2) {
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        headers: new Headers(),
        json: async () => ({ error: { code: 'unavailable', message: 'retry me' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ data: { outcome: 'eligible' } }),
    };
  };

  const client = new KenriClient('http://localhost:8080', mockFetch, {
    maxRetries: 2,
    retryBaseDelayMs: 1,
    maxRetryDelayMs: 5,
  });
  const res = await client.evaluate({ id: 's1' }, {}, '2026-12-20');
  assert.equal(res.data.outcome, 'eligible');
  assert.equal(calls, 3);

  let nonRetryCalls = 0;
  const badFetch = async () => {
    nonRetryCalls++;
    return {
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Headers(),
      json: async () => ({ error: { code: 'bad_request', message: 'no retry' } }),
    };
  };
  const badClient = new KenriClient('http://localhost:8080', badFetch, { maxRetries: 2, retryBaseDelayMs: 1 });
  await assert.rejects(() => badClient.listSchemes(), (err) => err instanceof KenriApiError && err.status === 400);
  assert.equal(nonRetryCalls, 1);
});

test('KenriClient respects already-aborted per-call signal', async () => {
  const { client } = recordingClient();
  const controller = new AbortController();
  controller.abort(new Error('pre-aborted'));
  await assert.rejects(() => client.listSchemes({}, { signal: controller.signal }), /pre-aborted/);
});

test('KenriClient validates maxRetries in constructor and per-call options', async () => {
  const { client } = recordingClient();
  for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new KenriClient('http://localhost:8080', undefined, { maxRetries: bad }), RangeError);
    await assert.rejects(() => client.listSchemes({}, { maxRetries: bad }), RangeError);
  }
});

test('KenriClient cancels discarded retry response body and preserves mid-body abort', async () => {
  let cancelled = false;
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Headers({ 'Retry-After': '0' }),
        body: { cancel: async () => { cancelled = true; } },
        json: async () => ({ error: { code: 'rate_limited', message: 'retry' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ data: { outcome: 'eligible' } }),
    };
  };
  const client = new KenriClient('http://localhost:8080', mockFetch, { maxRetries: 1, retryBaseDelayMs: 1 });
  const res = await client.evaluate({ id: 's1' }, {}, '2026-12-20');
  assert.equal(res.data.outcome, 'eligible');
  assert.equal(cancelled, true);

  const controller = new AbortController();
  const abortFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => {
      controller.abort(new Error('mid-body-abort'));
      throw new Error('aborted');
    },
  });
  const abortClient = new KenriClient('http://localhost:8080', abortFetch);
  await assert.rejects(() => abortClient.listSchemes({}, { signal: controller.signal }), /mid-body-abort/);
});

test('loadWasmEngine shares promise identity and enforces expectedSha256 on reuse', async () => {
  const { loadWasmEngine } = await import('./widget/wasm-loader.mjs');
  const prevEval = globalThis.kenriEvaluate;
  globalThis.kenriEvaluate = () => '{}';
  try {
    const first = loadWasmEngine();
    const second = loadWasmEngine();
    assert.equal(first, second, 'calls without expectedSha256 must return the exact same Promise');
    assert.equal(typeof (await first), 'function');

    await assert.rejects(
      () => loadWasmEngine({ expectedSha256: '0'.repeat(64) }),
      /integrity check failed/i,
    );
    await assert.rejects(
      () => loadWasmEngine({ expectedSha256: 'not-a-hex-digest' }),
      /Invalid expectedSha256/i,
    );
  } finally {
    if (prevEval === undefined) {
      delete globalThis.kenriEvaluate;
    } else {
      globalThis.kenriEvaluate = prevEval;
    }
  }
});

test('KenriClient validates baseUrl scheme and hostname parity with Python SDK', () => {
  for (const bad of ['', 'file:///etc/passwd', 'ftp://example.com', 'javascript:alert(1)', 'http:///nohost']) {
    assert.throws(() => new KenriClient(bad), TypeError);
  }
  assert.equal(new KenriClient('http://localhost:8080/').baseUrl, 'http://localhost:8080');
  assert.equal(new KenriClient('https://api.example.com').baseUrl, 'https://api.example.com');
  assert.equal(new KenriClient('HTTPS://api.example.com/').baseUrl, 'HTTPS://api.example.com');
});

test('KenriClient evaluate and screen forward includeHints without leaking into fetch init', async () => {
  const { calls, client } = recordingClient();
  await client.evaluate({ id: 's1' }, { a: 1 }, '2026-12-20', { includeHints: true });
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    rulepack: { id: 's1' },
    inputs: { a: 1 },
    as_of: '2026-12-20',
    include_hints: true,
  });
  assert.equal('includeHints' in calls[0].opts, false);

  await client.screen([{ id: 's1' }], { a: 1 }, '2026-12-20', { includeHints: false });
  assert.deepEqual(JSON.parse(calls[1].opts.body), {
    rulepacks: [{ id: 's1' }],
    inputs: { a: 1 },
    as_of: '2026-12-20',
    include_hints: false,
  });
  assert.equal('includeHints' in calls[1].opts, false);
});

test('KenriLocalClient.screen calls kenriScreen once instead of looping evaluate', async () => {
  let evalCalls = 0;
  let screenCalls = [];
  const local = new KenriLocalClient({
    evaluator: () => {
      evalCalls++;
      return JSON.stringify({ outcome: 'eligible' });
    },
    screener: (rulepacksJson, jurisdiction, inputsJson, asOf, optionsJson) => {
      screenCalls.push({
        rulepacks: JSON.parse(rulepacksJson),
        jurisdiction,
        inputs: JSON.parse(inputsJson),
        asOf,
        options: optionsJson ? JSON.parse(optionsJson) : undefined,
      });
      return JSON.stringify([
        { scheme_id: 's1', outcome: 'eligible' },
        { scheme_id: 's2', outcome: 'needs_info' },
      ]);
    },
  });

  const res = await local.screen(
    [{ id: 's1' }, { id: 's2' }],
    { age: 30 },
    '2026-12-20',
    { jurisdiction: 'IN', includeHints: true },
  );
  assert.equal(evalCalls, 0);
  assert.equal(screenCalls.length, 1);
  assert.equal(screenCalls[0].jurisdiction, 'IN');
  assert.deepEqual(screenCalls[0].options, { include_hints: true });
  assert.equal(res.data.length, 2);
  assert.equal(res.data[1].outcome, 'needs_info');

  const failing = new KenriLocalClient({
    evaluator: () => '{}',
    screener: () => JSON.stringify({ error: 'screen failed' }),
  });
  await assert.rejects(
    () => failing.screen([{ id: 's1' }], {}, '2026-12-20'),
    (err) => err instanceof KenriWasmError && err.message === 'screen failed',
  );
});

test('KenriLocalClient isolates custom engines from global kenriScreen and initializes explicit screener lazily', async () => {
  const prevScreen = globalThis.kenriScreen;
  const prevScreenExplicit = globalThis.kenriScreenExplicit;
  globalThis.kenriScreen = () => {
    assert.fail('globalThis.kenriScreen must not hijack custom evaluator clients');
  };
  globalThis.kenriScreenExplicit = () => {
    assert.fail('globalThis.kenriScreenExplicit must not hijack custom evaluator clients');
  };

  try {
    let seen = [];
    const customLocal = new KenriLocalClient({
      evaluator: (rpJson) => {
        const rp = JSON.parse(rpJson);
        seen.push(rp.id);
        return JSON.stringify({ scheme_id: rp.id, outcome: 'eligible' });
      },
    });
    const res = await customLocal.screen(
      [
        { id: 'in-1', jurisdiction: 'in' },
        { id: 'us-1', jurisdiction: 'US' },
      ],
      {},
      '2026-12-20',
      { jurisdiction: ' IN ' },
    );
    assert.deepEqual(seen, ['in-1']);
    assert.equal(res.data.length, 1);
    assert.equal(res.data[0].scheme_id, 'in-1');

    let loadCalls = 0;
    const explicitOnly = new KenriLocalClient({
      loadEngine: async () => {
        loadCalls++;
        throw new Error('evaluator loader must not run when screener is provided');
      },
      screener: () => JSON.stringify([{ scheme_id: 's1', outcome: 'eligible' }]),
    });
    const explicitRes = await explicitOnly.screen([{ id: 's1' }], {}, '2026-12-20');
    assert.equal(loadCalls, 0);
    assert.equal(explicitRes.data[0].scheme_id, 's1');
  } finally {
    if (prevScreen === undefined) delete globalThis.kenriScreen;
    else globalThis.kenriScreen = prevScreen;
    if (prevScreenExplicit === undefined) delete globalThis.kenriScreenExplicit;
    else globalThis.kenriScreenExplicit = prevScreenExplicit;
  }
});

test('Retry-After handles HTTP dates, bounds, numeric seconds and invalid headers', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 1, 0, 0, 0, 250));
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    delays.push(ms);
    queueMicrotask(callback);
  });
  for (const [header, expected] of [
    ['Thu, 01 Jan 2026 00:00:03 GMT', 2750],
    ['Thursday, 01-Jan-26 00:00:03 GMT', 2750],
    ['Thu Jan  1 00:00:03 2026', 2750],
    ['Wed, 31 Dec 2025 23:59:59 GMT', 0],
    ['Thu, 01 Jan 2026 00:01:00 GMT', 10000],
    ['Sun, 29 Feb 2026 00:00:03 GMT', 123],
    ['Tue, 29 Feb 2028 00:00:03 GMT', 10000],
    ['Sunday, 06-Nov-50 08:49:37 GMT', 10000],
    ['Mon, 06 Nov 1950 08:49:37 GMT', 0],
    ['Wednesday, 01-Jan-76 00:00:00 GMT', 10000],
    ['Thursday, 01-Jan-76 00:00:01 GMT', 0],
    ['Wed, 01 Jan 2076 00:00:01 GMT', 10000],
    ['1.5', 1500],
    ['-1', 123],
    ['invalid', 123],
    ['', 123],
  ]) {
    let attempts = 0;
    const client = new KenriClient('https://example.test', async () => {
      if (++attempts === 1) return { status: 503, headers: new Headers({ 'Retry-After': header }) };
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }, { timeoutMs: 0, retryBaseDelayMs: 123 });
    await client.listSchemes();
    assert.deepEqual(delays.splice(0), [expected], header);
  }
});

test('local evaluation and both screening paths forward provenance with optional hints', async () => {
  const provenances = { income: 'verified' };
  const calls = [];
  const evaluator = (...args) => { calls.push(args); return '{}'; };
  const screener = (...args) => { calls.push(args); return '[]'; };
  const client = new KenriLocalClient({ evaluator, screener });
  const date = '2026-01-01';
  await client.evaluate({}, {}, date, { provenances });
  await client.screen([{}], {}, date, { provenances, includeHints: false });
  await new KenriLocalClient({ evaluator }).screen([{}, {}], {}, date, { provenances, includeHints: true });
  await client.evaluate({}, {}, date);
  await client.screen([{}], {}, date);
  assert.deepEqual(JSON.parse(calls[0][3]), { provenances });
  assert.deepEqual(JSON.parse(calls[1][4]), { provenances, include_hints: false });
  for (const call of calls.slice(2, 4)) {
    assert.deepEqual(JSON.parse(call[3]), { provenances, include_hints: true });
  }
  assert.equal(calls[4].length, 3);
  assert.equal(calls[5].length, 4);
});

test('simulate waits for cold engine initialization before reading the global simulator', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network call'));
  const from = '2026-01-01';
  const to = '2026-01-31';
  const result = { from, to, step: '1w', points: [{ as_of: from, outcome: 'eligible' }] };
  const simulator = t.mock.fn(() => JSON.stringify(result));
  for (const key of ['kenriEvaluate', 'kenriSimulate']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
    delete globalThis[key];
  }
  const client = new KenriLocalClient();
  // Stub the default loader: constructor-injected engines deliberately ignore globals.
  const load = t.mock.method(client, '_loadEngine', async () => {
    await Promise.resolve();
    globalThis.kenriSimulate = simulator;
    globalThis.kenriEvaluate = () => '{}';
    return globalThis.kenriEvaluate;
  });
  const rp = { id: 'demo' };
  const inputs = { income: 42 };
  assert.deepEqual(await client.simulate(rp, inputs, from, to, '1w'), { data: result });
  assert.equal(load.mock.callCount(), 1);
  assert.deepEqual(simulator.mock.calls[0].arguments, [JSON.stringify(rp), JSON.stringify(inputs), from, to, '1w']);
  const custom = new KenriLocalClient({ evaluator: () => '{}' });
  await assert.rejects(custom.simulate(rp, inputs, from, to), KenriWasmError);
  assert.equal(simulator.mock.callCount(), 1);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('simulate validates arguments, defaults to the engine step and surfaces WASM errors', async () => {
  const simulator = (...args) => {
    assert.equal(args[4], '');
    return JSON.stringify({ error: 'invalid range' });
  };
  const client = new KenriLocalClient({ simulator });
  const date = '2026-01-01';
  await assert.rejects(client.simulate(null, {}, date, date), TypeError);
  await assert.rejects(client.simulate({}, [], date, date), TypeError);
  await assert.rejects(client.simulate({}, {}, '', date), TypeError);
  await assert.rejects(client.simulate({}, {}, date, null), TypeError);
  await assert.rejects(client.simulate({}, {}, date, date, 1), TypeError);
  await assert.rejects(client.simulate({}, {}, '2026-01-02', date), {
    name: 'KenriWasmError', message: 'invalid range',
  });
});

test('loadWasmEngine rejects non-WASM payloads without \\0asm magic header before instantiate', async (t) => {
  const prevGo = globalThis.Go;
  const prevEval = globalThis.kenriEvaluate;
  delete globalThis.kenriEvaluate;
  globalThis.Go = class MockGo {
    constructor() {
      this.importObject = {};
    }
    async run() {}
  };

  let instantiateCalled = false;
  t.mock.method(WebAssembly, 'instantiate', async () => {
    instantiateCalled = true;
    throw new Error('should not be called');
  });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => new TextEncoder().encode('<html>404</html>').buffer,
  }));

  try {
    const { loadWasmEngine } = await import('./widget/wasm-loader.mjs?badmagic=1');
    await assert.rejects(
      () => loadWasmEngine(),
      /invalid WASM binary/,
    );
    assert.equal(instantiateCalled, false);
  } finally {
    if (prevGo === undefined) delete globalThis.Go;
    else globalThis.Go = prevGo;
    if (prevEval === undefined) delete globalThis.kenriEvaluate;
    else globalThis.kenriEvaluate = prevEval;
  }
});

test('KenriLocalClient forwards expectedSha256 to loadEngine', async () => {
  const digest = 'a'.repeat(64);
  const seenOptions = [];
  const local = new KenriLocalClient({
    expectedSha256: ` ${digest} `,
    loadEngine: async (opts) => {
      seenOptions.push(opts);
      return () => JSON.stringify({ scheme_id: 's1', outcome: 'eligible' });
    },
  });

  const res = await local.evaluate({ id: 's1' }, {}, '2026-12-20');
  assert.equal(res.data.outcome, 'eligible');
  assert.deepEqual(seenOptions, [{ expectedSha256: digest }]);
});

test('KenriClient rethrows non-SyntaxError body read failures instead of invalid_json', async () => {
  const client = new KenriClient('https://api.example.test', async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers(),
    json: async () => {
      throw new TypeError('stream read failed');
    },
  }));

  await assert.rejects(
    () => client.listSchemes(),
    (err) => err instanceof TypeError && err.message === 'stream read failed',
  );
});

test('GET requests send no Content-Type, so browsers skip the CORS preflight (#525)', async () => {
  const { calls, client } = recordingClient();
  await client.listSchemes({ jurisdiction: 'IN' });
  await client.getSchemeVersions('in.synthetic-scheme');
  await client._request('/v1/schemes', { headers: { 'X-Request-Id': 'synthetic-trace' } });
  assert.deepEqual(calls[0].opts.headers, {});
  assert.deepEqual(calls[1].opts.headers, {});
  assert.deepEqual(calls[2].opts.headers, { 'X-Request-Id': 'synthetic-trace' });
  assert.equal('headers' in calls[2].opts && 'Content-Type' in calls[2].opts.headers, false);

  // Requests with a body still declare JSON.
  await client.evaluate({ id: 's1' }, {}, '2026-12-20');
  await client.screen([{ id: 's1' }], {}, '2026-12-20');
  await client.generatePacket('s1', '1', {}, '2026-12-20', true);
  for (const call of calls.slice(3)) {
    assert.equal(call.opts.headers['Content-Type'], 'application/json');
  }
});

test('KenriClient.screen sends jurisdiction only when set, like KenriLocalClient (#525)', async () => {
  const { calls, client } = recordingClient();
  await client.screen([], { a: 1 }, '2026-12-20', { jurisdiction: 'UK' });
  assert.deepEqual(JSON.parse(calls[0].opts.body), { rulepacks: [], inputs: { a: 1 }, as_of: '2026-12-20', jurisdiction: 'UK' });
  assert.equal('jurisdiction' in calls[0].opts, false);

  await client.screen([], { a: 1 }, '2026-12-20', { jurisdiction: '' });
  await client.screen([], { a: 1 }, '2026-12-20');
  assert.equal('jurisdiction' in JSON.parse(calls[1].opts.body), false);
  assert.equal('jurisdiction' in JSON.parse(calls[2].opts.body), false);
});

test('Decision list fields are typed as arrays, matching the Go engine (#525)', async () => {
  const fs = await import('node:fs');
  const dts = fs.readFileSync(new URL('./index.d.mts', import.meta.url), 'utf8');
  assert.match(dts, /missing_inputs: string\[\];/);
  assert.match(dts, /criteria: JsonObject\[\];/);
  assert.match(dts, /verify: JsonObject\[\];/);
  assert.doesNotMatch(dts, /(missing_inputs|criteria|verify): [^;]*\| null/);
  assert.match(dts, /screen\(rulepacks: JsonObject\[\], inputs: Inputs, asOf: string, options\?: ScreenRequestOptions\)/);
});
