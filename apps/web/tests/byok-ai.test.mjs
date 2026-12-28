import assert from "node:assert/strict";
import test from "node:test";
import {
  extractMetadataFromText,
  MAX_BULK_ROWS,
  parseBulkInput,
  validateOfficialHttpsUrl,
} from "../src/lib/byok-ai.ts";

const validRow = {
  title: "Housing Support Grant",
  region: "United Kingdom",
  category: "Housing",
  authority: "GOV.UK",
  description: "Monthly support payment for eligible low-income households.",
  source: "https://www.gov.uk/housing-benefit",
};

test("parseBulkInput parses valid JSON arrays", () => {
  const result = parseBulkInput(JSON.stringify([validRow]));
  assert.equal(result.errors.length, 0);
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].title, validRow.title);
});

test("parseBulkInput returns clean error on invalid JSON syntax", () => {
  const result = parseBulkInput('[{"title": "Broken JSON"');
  assert.deepEqual(result.valid, []);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /Invalid JSON syntax/i);
});

test("parseBulkInput rejects non-array JSON root", () => {
  const result = parseBulkInput(JSON.stringify(validRow));
  assert.deepEqual(result.valid, []);
  assert.deepEqual(result.errors, ["JSON root must be an array."]);
});

test("parseBulkInput reports row-level error for non-object JSON elements", () => {
  const result = parseBulkInput(JSON.stringify([validRow, null, "bad"]));
  assert.equal(result.valid.length, 1);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /^Row 2:/);
  assert.match(result.errors[1], /^Row 3:/);
});

test("parseBulkInput rejects oversized JSON batches (>200 rows)", () => {
  const rows = Array.from({ length: MAX_BULK_ROWS + 1 }, (_, i) => ({
    ...validRow,
    title: `Scheme ${i + 1}`,
  }));
  const result = parseBulkInput(JSON.stringify(rows));
  assert.deepEqual(result.valid, []);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /maximum of 200 rows/i);
});

test("parseBulkInput handles unclosed CSV quotes in header and data rows", () => {
  const badHeader = [
    'title,region,"category,authority,description,source',
    'Grant,UK,Housing,GOV.UK,"Long enough description text",https://www.gov.uk/test',
  ].join("\n");
  const headerResult = parseBulkInput(badHeader);
  assert.deepEqual(headerResult.valid, []);
  assert.match(headerResult.errors[0], /Header row: malformed CSV \(unclosed quote\)/);

  const badRow = [
    "title,region,category,authority,description,source",
    '"Valid Grant",UK,Housing,GOV.UK,"Monthly support payment for eligible households.",https://www.gov.uk/ok',
    '"Unclosed Grant",UK,Housing,GOV.UK,"Missing closing quote here.,https://www.gov.uk/bad',
  ].join("\n");
  const rowResult = parseBulkInput(badRow);
  assert.equal(rowResult.valid.length, 1);
  assert.equal(rowResult.errors.length, 1);
  assert.match(rowResult.errors[0], /^Row 2: malformed CSV \(unclosed quote\)/);
});

test("parseBulkInput rejects oversized CSV batches (>200 rows)", () => {
  const header = "title,region,category,authority,description,source";
  const dataRow = 'Grant,UK,Housing,GOV.UK,"Monthly support payment for eligible households.",https://www.gov.uk/ok';
  const csv = [header, ...Array.from({ length: MAX_BULK_ROWS + 1 }, () => dataRow)].join("\n");
  const result = parseBulkInput(csv);
  assert.deepEqual(result.valid, []);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /maximum of 200 rows/i);
});

test("parseBulkInput excludes incomplete trailing CSV rows before the limit check", () => {
  const header = " title , region , category , authority , description , source ";
  const dataRow = 'Grant,UK,Housing,GOV.UK,"Monthly support payment for eligible households.",https://www.gov.uk/ok';
  const incompleteRow = '"Unclosed Grant",UK,Housing,GOV.UK,"Missing closing quote';
  const csv = [header, ...Array.from({ length: MAX_BULK_ROWS }, () => dataRow), incompleteRow].join("\n");
  const result = parseBulkInput(csv);
  assert.equal(result.valid.length, MAX_BULK_ROWS);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^Row 201: malformed CSV \(unclosed quote\)/);
});

test("parseBulkInput validates balanced short CSV records", () => {
  const csv = [
    "title,region,category,authority,description,source",
    "Grant,UK,Housing,GOV.UK",
  ].join("\n");

  const result = parseBulkInput(csv);
  assert.deepEqual(result.valid, []);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^Row 1: invalid or missing required fields/);
});

test("parseBulkInput rejects object or array values in scalar JSON fields", () => {
  const result = parseBulkInput(JSON.stringify([
    validRow,
    { ...validRow, title: { nested: "bad" } },
    { ...validRow, slug: ["bad-slug"] },
    { ...validRow, evidence: { url: "https://example.com" } },
  ]));
  assert.equal(result.valid.length, 1);
  assert.equal(result.errors.length, 3);
  assert.match(result.errors[0], /^Row 2: field "title" must be a primitive value/);
  assert.match(result.errors[1], /^Row 3: field "slug" must be a primitive value/);
  assert.match(result.errors[2], /^Row 4: field "evidence" must be a primitive value/);
});

test("parseBulkInput preserves quoted multi-line CSV fields", () => {
  const csv = [
    "title,region,category,authority,description,source,evidence",
    '"Help to Save","United Kingdom","Income & savings","HMRC","A savings scheme',
    'that spans multiple lines.","https://www.gov.uk/help-to-save","Official guidance"',
  ].join("\n");

  const result = parseBulkInput(csv);
  assert.equal(result.errors.length, 0);
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].title, "Help to Save");
  assert.match(result.valid[0].description, /multiple lines/);
});

test("extractMetadataFromText recognizes supported government domains", () => {
  const cases = [
    ["https://www.gov.br/example", "Brazil", "Governo Federal do Brasil"],
    ["https://www.gob.mx/example", "Mexico", "Gobierno de México"],
    ["https://www.go.ke/example", "Kenya", "Government of Kenya"],
    ["https://www.gov.ph/example", "Philippines", "Philippine Government"],
    ["https://www.go.jp/example", "Japan", "Government of Japan"],
    ["https://www.govt.nz/example", "New Zealand", "New Zealand Government"],
    ["https://www.gov.ng/example", "Nigeria", "Federal Government of Nigeria"],
    ["https://www.gouv.fr/example", "France", "Gouvernement français"],
    ["https://www.bund.de/example", "Germany", "Bundesregierung"],
    ["https://gov.za/example", "South Africa", "South African Government"],
    ["https://www.gov.za/example", "South Africa", "South African Government"],
  ];

  for (const [source, region, authority] of cases) {
    const metadata = extractMetadataFromText(source, "Official guidance");
    assert.equal(metadata.region, region, source);
    assert.equal(metadata.authority, authority, source);
  }
});

import { draftSchemeWithAI } from "../src/lib/byok-ai.ts";

test("draftSchemeWithAI aborts with a clear timeout message", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    // Respect the AbortSignal if the caller passes one
    if (init?.signal) {
      await new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }
    return new Promise(() => {}); // never resolves otherwise
  };

  try {
    await assert.rejects(
      () => draftSchemeWithAI({
        provider: "gemini",
        apiKey: "test-key",
        sourceUrl: "https://www.gov.uk/example",
        sourceNotes: "Some guidance",
      }),
      /timed out/i,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("draftSchemeWithAI sends Gemini key in x-goog-api-key header, not query string", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedHeaders = {};

  globalThis.fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = init?.headers ?? {};
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    title: "Example Scheme",
                    region: "United Kingdom",
                    category: "Housing",
                    authority: "GOV.UK",
                    description: "Monthly support payment for eligible low-income households.",
                    questions_spec: { age: { label: "Age", min: 18 } },
                    rulepack_spec: {
                      id: "example-v1",
                      version: "0.1.0",
                      criteria: [{ id: "c1", kind: "require", when: "age >= 18" }],
                    },
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const result = await draftSchemeWithAI({
      provider: "gemini",
      apiKey: "secret-gemini-key",
      sourceUrl: "https://www.gov.uk/example",
      sourceNotes: "Official guidance",
    });
    assert.equal(new URL(capturedUrl).searchParams.get("key"), null);
    assert.equal(capturedHeaders["x-goog-api-key"], "secret-gemini-key");
    assert.deepEqual(result.questions_spec, { age: { label: "Age", min: 18 } });
    assert.deepEqual(result.rulepack_spec, {
      id: "example-v1",
      version: "0.1.0",
      criteria: [{ id: "c1", kind: "require", when: "age >= 18" }],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("draftSchemeWithAI rejects invalid or oversized questions_spec and rulepack_spec payloads", async () => {
  const originalFetch = globalThis.fetch;
  const payloads = [
    {
      payload: { title: "Bad Q", questions_spec: ["not-an-object"] },
      expected: /questions_spec must be a JSON object/i,
    },
    {
      payload: { title: "Bad Q Entry", questions_spec: { x: "scalar" } },
      expected: /questions_spec entries must be objects/i,
    },
    {
      payload: { title: "Big Q", questions_spec: { big: { label: "x".repeat(17000) } } },
      expected: /questions_spec exceeds 16 KiB/i,
    },
    {
      payload: { title: "Multibyte Big Q", questions_spec: { big: { label: "अ".repeat(6000) } } },
      expected: /questions_spec exceeds 16 KiB/i,
    },
    {
      payload: { title: "Bad RP Id", rulepack_spec: { id: "" } },
      expected: /rulepack_spec\.id must be a non-empty string/i,
    },
    {
      payload: { title: "Bad RP Criteria", rulepack_spec: { id: "ok", criteria: {} } },
      expected: /rulepack_spec\.criteria must be an array/i,
    },
  ];

  try {
    for (const { payload, expected } of payloads) {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );

      await assert.rejects(
        () =>
          draftSchemeWithAI({
            provider: "gemini",
            apiKey: "secret-gemini-key",
            sourceUrl: "https://www.gov.uk/example",
            sourceNotes: "Official guidance",
          }),
        expected,
      );
    }

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      slug: "Bad Slug!",
                      title: "Example Scheme",
                      region: "United Kingdom",
                      category: "Housing",
                      authority: "GOV.UK",
                      description: "Monthly support payment for eligible low-income households.",
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const droppedSlug = await draftSchemeWithAI({
      provider: "gemini",
      apiKey: "secret-gemini-key",
      sourceUrl: "https://www.gov.uk/example",
      sourceNotes: "Official guidance",
    });
    assert.equal(droppedSlug.slug, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("validateOfficialHttpsUrl and strict extractMetadataFromText support multi-country portals and reject HTTP", () => {
  assert.equal(
    validateOfficialHttpsUrl("https://catalog.data.gov/dataset/wic/"),
    "https://catalog.data.gov/dataset/wic",
  );
  assert.throws(
    () => extractMetadataFromText("http://scholarships.gov.in/scheme", "Post Matric Scholarship\nSupport details", { strictHttps: true }),
    /https:\/\//i,
  );
  assert.throws(
    () => extractMetadataFromText("https://localhost/internal", "Local\nTesting text", { strictHttps: true }),
    /https:\/\//i,
  );

  const nsp = extractMetadataFromText(
    "https://scholarships.gov.in/public/nmms",
    "National Means-cum-Merit Scholarship\nAnnual scholarship for eligible Class 9 students.",
    { strictHttps: true },
  );
  assert.equal(nsp.region, "India");
  assert.equal(nsp.authority, "National Scholarship Portal (India)");
  assert.equal(nsp.source, "https://scholarships.gov.in/public/nmms");

  const dataGovJson = extractMetadataFromText(
    "https://catalog.data.gov/dataset/snap-eligibility/",
    JSON.stringify({
      title: "SNAP Nutrition Aid",
      description: "State-administered nutrition assistance benefits.",
      category: "Food & nutrition",
    }),
    { strictHttps: true },
  );
  assert.equal(dataGovJson.region, "United States");
  assert.equal(dataGovJson.authority, "Data.gov");
  assert.equal(dataGovJson.category, "Food & nutrition");
  assert.equal(dataGovJson.source, "https://catalog.data.gov/dataset/snap-eligibility");

  const euPortal = extractMetadataFromText(
    "https://data.europa.eu/data/datasets/youth-guarantee",
    "EU Youth Guarantee\nSupport for training and employment across EU member states.",
    { strictHttps: true },
  );
  assert.equal(euPortal.region, "European Union");
  assert.equal(euPortal.authority, "data.europa.eu");

  const emptyDescFallback = extractMetadataFromText(
    "https://www.gov.uk/housing-support",
    JSON.stringify({
      title: "Housing Support",
      description: "   ",
      summary: "Monthly support for qualifying residents.",
    }),
    { strictHttps: true },
  );
  assert.equal(emptyDescFallback.description, "Monthly support for qualifying residents.");
});

import {
  RulepackValidationError,
  validateRulepackSchema,
  validateRulepackWithWasm,
} from "../src/lib/byok-ai.ts";

function makeGeminiResponse(payload) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("validateRulepackSchema validates required fields, supported kinds, and when expressions", () => {
  const valid = validateRulepackSchema({
    id: "housing-aid",
    version: "0.1.0",
    inputs: [{ id: "age", type: "int" }],
    criteria: [
      { id: "c1", kind: "require", when: "age >= 18" },
      { id: "c2", kind: "exclude", when: "is_student == true" },
      { id: "c3", kind: "verify", when: "(income <= 25000)" },
    ],
  });
  assert.equal(valid.errors.length, 0);
  assert.equal(valid.warnings.length, 0);

  const missingVersion = validateRulepackSchema({
    id: "housing-aid",
    criteria: [{ id: "c1", kind: "require", when: "age >= 18" }],
  });
  assert.equal(missingVersion.errors.length, 0);
  assert.equal(missingVersion.warnings.length, 1);
  assert.equal(missingVersion.warnings[0].code, "missing_version");

  const emptyCriteria = validateRulepackSchema({ id: "housing-aid", criteria: [] });
  assert.ok(emptyCriteria.errors.some((e) => e.code === "empty_criteria"));

  const badKind = validateRulepackSchema({
    id: "housing-aid",
    criteria: [{ id: "c1", kind: "allow", when: "age >= 18" }],
  });
  assert.ok(badKind.errors.some((e) => e.code === "unsupported_rule_kind"));

  const badWhenCases = [
    "",
    42,
    "age >= (18",
    "age >= 18)",
    'status == "open',
  ];
  for (const when of badWhenCases) {
    const res = validateRulepackSchema({
      id: "housing-aid",
      criteria: [{ id: "c1", kind: "require", when }],
    });
    assert.ok(res.errors.length > 0, `Expected error for when=${JSON.stringify(when)}`);
    assert.equal(res.errors[0].source, "schema");
  }

  // Go tokenizer closes strings at the next matching quote (backslash is literal).
  const literalBackslash = validateRulepackSchema({
    id: "win-path",
    version: "0.1.0",
    criteria: [{ id: "c1", kind: "require", when: '"C:\\" == "C:\\"' }],
  });
  assert.equal(literalBackslash.errors.length, 0);

  // verify criteria may omit when.
  const verifyNoWhen = validateRulepackSchema({
    id: "verify-only",
    version: "0.1.0",
    criteria: [{ id: "v1", kind: "verify" }],
  });
  assert.equal(verifyNoWhen.errors.length, 0);

  // Unsupported input types are rejected by schema validation.
  const badInputType = validateRulepackSchema({
    id: "bad-input",
    version: "0.1.0",
    inputs: [{ id: "age", type: "integer" }],
    criteria: [{ id: "c1", kind: "require", when: "age >= 18" }],
  });
  assert.ok(badInputType.errors.some((e) => e.code === "unsupported_input_type"));
});

test("validateRulepackWithWasm detects compilation, evaluation, and shape errors", async () => {
  const originalWindow = globalThis.window;
  const spec = {
    id: "test-scheme",
    version: "0.1.0",
    criteria: [{ id: "c1", kind: "require", when: "age >= 18" }],
  };

  try {
    globalThis.window = {
      kenriEvaluate: () => JSON.stringify({
        scheme_id: "test-scheme",
        version: "0.1.0",
        status: "draft",
        as_of: "2026-01-01",
        outcome: "needs_info",
        missing_inputs: ["age"],
        criteria: [{ id: "c1", kind: "require", result: 2 }],
        assurance: "self",
        rulepack_digest: "abc",
        decision_digest: "def",
      }),
    };
    const ok = await validateRulepackWithWasm(spec, { ensureEngine: async () => true });
    assert.equal(ok.valid, true);
    assert.equal(ok.wasmValidated, true);
    assert.equal(ok.outcome, "needs_info");

    globalThis.window = {
      kenriEvaluate: () => JSON.stringify({ error: "compile error: unexpected token" }),
    };
    const compileFail = await validateRulepackWithWasm(spec, { ensureEngine: async () => true });
    assert.equal(compileFail.valid, false);
    assert.equal(compileFail.errors[0].source, "wasm");
    assert.match(compileFail.errors[0].message, /compile error/i);

    globalThis.window = {
      kenriEvaluate: () => { throw new Error("wasm trap"); },
    };
    const trap = await validateRulepackWithWasm(spec, { ensureEngine: async () => true });
    assert.equal(trap.valid, false);
    assert.equal(trap.errors[0].source, "wasm");
    assert.match(trap.errors[0].message, /wasm trap/i);

    globalThis.window = {
      kenriEvaluate: () => "not-json",
    };
    const badJson = await validateRulepackWithWasm(spec, { ensureEngine: async () => true });
    assert.equal(badJson.valid, false);
    assert.equal(badJson.errors[0].code, "wasm_invalid_json");

    globalThis.window = {
      kenriEvaluate: () => JSON.stringify({ outcome: "eligible" }),
    };
    const badShape = await validateRulepackWithWasm(spec, { ensureEngine: async () => true });
    assert.equal(badShape.valid, false);
    assert.equal(badShape.errors[0].code, "wasm_unexpected_shape");

    // Future-dated effective.from should be evaluated at effective.from so criteria are checked.
    let capturedAsOf = "";
    globalThis.window = {
      kenriEvaluate: (_rp, _ans, asOf) => {
        capturedAsOf = asOf;
        return JSON.stringify({ error: "criterion expression must evaluate to bool" });
      },
    };
    const futureSpec = {
      id: "future-scheme",
      version: "0.1.0",
      effective: { from: "2090-01-01" },
      criteria: [{ id: "c1", kind: "require", when: "42" }],
    };
    const futureFail = await validateRulepackWithWasm(futureSpec, { ensureEngine: async () => true });
    assert.equal(capturedAsOf, "2090-01-01");
    assert.equal(futureFail.valid, false);
    assert.equal(futureFail.errors[0].source, "wasm");
  } finally {
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  }
});

test("draftSchemeWithAI rejects invalid rulepacks before returning a draft", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    // 1. Invalid JSON response
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "not json" }] } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    await assert.rejects(
      () => draftSchemeWithAI({ provider: "gemini", apiKey: "k", sourceUrl: "https://example.gov/s", sourceNotes: "notes" }),
      /did not contain valid JSON/i,
    );

    // 2. Schema error: unsupported kind
    globalThis.fetch = async () =>
      makeGeminiResponse({
        title: "Bad Kind Scheme",
        description: "A description that is long enough for validation.",
        rulepack_spec: {
          id: "bad-kind",
          version: "0.1.0",
          criteria: [{ id: "c1", kind: "maybe", when: "age >= 18" }],
        },
      });
    await assert.rejects(
      () => draftSchemeWithAI({ provider: "gemini", apiKey: "k", sourceUrl: "https://example.gov/s", sourceNotes: "notes" }),
      (err) => err instanceof RulepackValidationError && err.result.errors[0].source === "schema",
    );

    // 3. WASM error: engine rejects valid schema
    globalThis.window = {
      kenriEvaluate: () => JSON.stringify({ error: "unknown identifier: foo" }),
    };
    globalThis.fetch = async () =>
      makeGeminiResponse({
        title: "WASM Fail Scheme",
        description: "A description that is long enough for validation.",
        rulepack_spec: {
          id: "wasm-fail",
          version: "0.1.0",
          criteria: [{ id: "c1", kind: "require", when: "foo == true" }],
        },
      });
    await assert.rejects(
      () => draftSchemeWithAI({ provider: "gemini", apiKey: "k", sourceUrl: "https://example.gov/s", sourceNotes: "notes" }),
      (err) => err instanceof RulepackValidationError && err.result.errors[0].source === "wasm",
    );

    // 4. Valid draft passes WASM dry-run and attaches rulepack_validation
    globalThis.window = {
      kenriEvaluate: () => JSON.stringify({
        scheme_id: "good-scheme",
        version: "0.1.0",
        status: "draft",
        as_of: "2026-01-01",
        outcome: "needs_info",
        missing_inputs: ["age"],
        criteria: [{ id: "c1", kind: "require", result: 2 }],
        assurance: "self",
        rulepack_digest: "abc",
        decision_digest: "def",
      }),
    };
    globalThis.fetch = async () =>
      makeGeminiResponse({
        title: "Good Scheme",
        description: "A description that is long enough for validation.",
        rulepack_spec: {
          id: "good-scheme",
          version: "0.1.0",
          criteria: [{ id: "c1", kind: "require", when: "age >= 18" }],
        },
      });
    const draft = await draftSchemeWithAI({
      provider: "gemini",
      apiKey: "k",
      sourceUrl: "https://example.gov/s",
      sourceNotes: "notes",
    });
    assert.equal(draft.rulepack_validation?.valid, true);
    assert.equal(draft.rulepack_validation?.wasmValidated, true);
    assert.equal(draft.rulepack_validation?.outcome, "needs_info");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  }
});