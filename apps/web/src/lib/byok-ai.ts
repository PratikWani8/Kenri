import { ensureWasmEngine, getLastWasmLoadResult, type WasmDecision } from "./wasm-engine.ts";

export type AiProvider = "gemini" | "openai" | "anthropic";

export const SUPPORTED_RULE_KINDS = ["require", "exclude", "verify"] as const;
export type SupportedRuleKind = (typeof SUPPORTED_RULE_KINDS)[number];

export interface RulepackValidationIssue {
  source: "schema" | "wasm";
  code: string;
  message: string;
  path?: string;
}

export interface RulepackValidationResult {
  valid: boolean;
  errors: RulepackValidationIssue[];
  warnings: RulepackValidationIssue[];
  wasmValidated: boolean;
  outcome?: WasmDecision["outcome"];
}

export interface BulkSchemeRow {
  slug?: string;
  title: string;
  region: string;
  category: string;
  authority: string;
  description: string;
  source: string;
  evidence: string;
  questions_spec?: Record<string, { label: string; hint?: string; min?: number; max?: number }>;
  rulepack_spec?: Record<string, unknown>;
  rulepack_validation?: RulepackValidationResult;
}

const PROVIDER_HOSTS: Record<AiProvider, string> = {
  gemini: "generativelanguage.googleapis.com",
  openai: "api.openai.com",
  anthropic: "api.anthropic.com",
};

function providerOrigin(provider: AiProvider): string {
  return ["https:", "", PROVIDER_HOSTS[provider]].join("/");
}

async function fetchWithTimeout<T>(
  url: string,
  init: RequestInit,
  parseResponse: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40_000);

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return await parseResponse(response);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("AI request timed out after 40 seconds.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const textEncoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function validateQuestionsSpec(
  raw: unknown,
  prefix = "",
): { value?: BulkSchemeRow["questions_spec"]; error?: string } {
  if (raw === undefined || raw === null) return { value: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: `${prefix}questions_spec must be a JSON object.` };
  }
  const spec = raw as Record<string, unknown>;
  if (Object.values(spec).some((value) => typeof value !== "object" || value === null || Array.isArray(value))) {
    return { error: `${prefix}questions_spec entries must be objects.` };
  }
  if (utf8ByteLength(JSON.stringify(spec)) > 16384) {
    return { error: `${prefix}questions_spec exceeds 16 KiB.` };
  }
  return { value: spec as BulkSchemeRow["questions_spec"] };
}

const VALID_RULE_KIND_SET = new Set<string>(SUPPORTED_RULE_KINDS);
const SUPPORTED_INPUT_TYPES = ["bool", "int", "decimal", "money", "date", "enum", "string"] as const;
const VALID_INPUT_TYPE_SET = new Set<string>(SUPPORTED_INPUT_TYPES);
const VALID_WASM_OUTCOMES = new Set<string>(["eligible", "ineligible", "needs_info", "not_in_force"]);

export class RulepackValidationError extends Error {
  readonly result: RulepackValidationResult;

  constructor(result: RulepackValidationResult) {
    const summary = result.errors
      .map((issue) => {
        const tag = issue.source === "wasm" ? "WASM" : "Schema";
        const loc = issue.path ? ` (${issue.path})` : "";
        return `[${tag}]${loc}: ${issue.message}`;
      })
      .join(" ");
    super(`Generated rulepack failed validation. ${summary}`);
    this.name = "RulepackValidationError";
    this.result = result;
  }
}

function validateWhenExpression(when: unknown, path: string): RulepackValidationIssue | null {
  if (typeof when !== "string") {
    return {
      source: "schema",
      code: "invalid_when_type",
      path,
      message: `${path} must be a non-empty expression string.`,
    };
  }
  const trimmed = when.trim();
  if (!trimmed) {
    return {
      source: "schema",
      code: "empty_when",
      path,
      message: `${path} must not be empty.`,
    };
  }
  if (trimmed.length > 500) {
    return {
      source: "schema",
      code: "when_too_long",
      path,
      message: `${path} exceeds 500 characters.`,
    };
  }
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) {
        return {
          source: "schema",
          code: "unbalanced_when_parens",
          path,
          message: `${path} has an unmatched closing parenthesis.`,
        };
      }
    }
  }
  if (quote) {
    return {
      source: "schema",
      code: "unterminated_when_string",
      path,
      message: `${path} has an unterminated string literal.`,
    };
  }
  if (depth !== 0) {
    return {
      source: "schema",
      code: "unbalanced_when_parens",
      path,
      message: `${path} has unclosed parentheses.`,
    };
  }
  return null;
}

export function validateRulepackSchema(
  raw: unknown,
  prefix = "",
): { errors: RulepackValidationIssue[]; warnings: RulepackValidationIssue[] } {
  const errors: RulepackValidationIssue[] = [];
  const warnings: RulepackValidationIssue[] = [];

  if (raw === undefined || raw === null) {
    return { errors, warnings };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({
      source: "schema",
      code: "invalid_root",
      path: `${prefix}rulepack_spec`,
      message: `${prefix}rulepack_spec must be a JSON object.`,
    });
    return { errors, warnings };
  }

  const spec = raw as Record<string, unknown>;
  if (utf8ByteLength(JSON.stringify(spec)) > 65536) {
    errors.push({
      source: "schema",
      code: "oversized_rulepack",
      path: `${prefix}rulepack_spec`,
      message: `${prefix}rulepack_spec exceeds 64 KiB.`,
    });
    return { errors, warnings };
  }

  if (typeof spec.id !== "string" || spec.id.trim().length < 1 || spec.id.trim().length > 120) {
    errors.push({
      source: "schema",
      code: "invalid_id",
      path: `${prefix}rulepack_spec.id`,
      message: `${prefix}rulepack_spec.id must be a non-empty string of at most 120 characters.`,
    });
  }

  if (spec.version !== undefined && (typeof spec.version !== "string" || !spec.version.trim())) {
    errors.push({
      source: "schema",
      code: "invalid_version",
      path: `${prefix}rulepack_spec.version`,
      message: `${prefix}rulepack_spec.version must be a non-empty string.`,
    });
  } else if (spec.version === undefined) {
    warnings.push({
      source: "schema",
      code: "missing_version",
      path: `${prefix}rulepack_spec.version`,
      message: `${prefix}rulepack_spec.version is missing; consider specifying a semantic version (e.g. "0.1.0").`,
    });
  }

  if (spec.inputs !== undefined) {
    if (!Array.isArray(spec.inputs)) {
      errors.push({
        source: "schema",
        code: "invalid_inputs",
        path: `${prefix}rulepack_spec.inputs`,
        message: `${prefix}rulepack_spec.inputs must be an array.`,
      });
    } else {
      spec.inputs.forEach((input, idx) => {
        const inputPath = `${prefix}rulepack_spec.inputs[${idx}]`;
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          errors.push({
            source: "schema",
            code: "invalid_input_entry",
            path: inputPath,
            message: `${inputPath} must be an object.`,
          });
          return;
        }
        const entry = input as Record<string, unknown>;
        if (typeof entry.id !== "string" || !entry.id.trim()) {
          errors.push({
            source: "schema",
            code: "missing_input_id",
            path: `${inputPath}.id`,
            message: `${inputPath}.id must be a non-empty string.`,
          });
        }
        if (typeof entry.type !== "string" || !VALID_INPUT_TYPE_SET.has(entry.type)) {
          errors.push({
            source: "schema",
            code: "unsupported_input_type",
            path: `${inputPath}.type`,
            message: `${inputPath}.type must be one of: ${SUPPORTED_INPUT_TYPES.join(", ")}.`,
          });
        }
      });
    }
  }

  if (!Array.isArray(spec.criteria)) {
    errors.push({
      source: "schema",
      code: "invalid_criteria",
      path: `${prefix}rulepack_spec.criteria`,
      message: `${prefix}rulepack_spec.criteria must be an array.`,
    });
  } else if (spec.criteria.length === 0) {
    errors.push({
      source: "schema",
      code: "empty_criteria",
      path: `${prefix}rulepack_spec.criteria`,
      message: `${prefix}rulepack_spec.criteria must contain at least one rule.`,
    });
  } else {
    const seenIds = new Set<string>();
    spec.criteria.forEach((criterion, idx) => {
      const rulePath = `${prefix}rulepack_spec.criteria[${idx}]`;
      if (!criterion || typeof criterion !== "object" || Array.isArray(criterion)) {
        errors.push({
          source: "schema",
          code: "invalid_rule_entry",
          path: rulePath,
          message: `${rulePath} must be an object.`,
        });
        return;
      }
      const rule = criterion as Record<string, unknown>;
      if (typeof rule.id !== "string" || !rule.id.trim()) {
        errors.push({
          source: "schema",
          code: "missing_rule_id",
          path: `${rulePath}.id`,
          message: `${rulePath}.id must be a non-empty string.`,
        });
      } else {
        const trimmedId = rule.id.trim();
        if (seenIds.has(trimmedId)) {
          errors.push({
            source: "schema",
            code: "duplicate_rule_id",
            path: `${rulePath}.id`,
            message: `${rulePath}.id "${trimmedId}" is duplicated.`,
          });
        }
        seenIds.add(trimmedId);
      }

      if (typeof rule.kind !== "string" || !VALID_RULE_KIND_SET.has(rule.kind)) {
        errors.push({
          source: "schema",
          code: "unsupported_rule_kind",
          path: `${rulePath}.kind`,
          message: `${rulePath}.kind must be one of: ${SUPPORTED_RULE_KINDS.join(", ")}.`,
        });
      }

      if (rule.kind === "verify") {
        if (rule.when !== undefined && rule.when !== null) {
          const whenIssue = validateWhenExpression(rule.when, `${rulePath}.when`);
          if (whenIssue) {
            errors.push(whenIssue);
          }
        }
      } else {
        const whenIssue = validateWhenExpression(rule.when, `${rulePath}.when`);
        if (whenIssue) {
          errors.push(whenIssue);
        }
      }

      if (rule.description !== undefined && typeof rule.description !== "string") {
        errors.push({
          source: "schema",
          code: "invalid_rule_description",
          path: `${rulePath}.description`,
          message: `${rulePath}.description must be a string.`,
        });
      }
    });
  }

  return { errors, warnings };
}

export async function validateRulepackWithWasm(
  rulepack: unknown,
  options?: { asOf?: string; ensureEngine?: () => Promise<boolean> },
): Promise<RulepackValidationResult> {
  const schema = validateRulepackSchema(rulepack);
  const errors = [...schema.errors];
  const warnings = [...schema.warnings];

  if (errors.length > 0) {
    return { valid: false, errors, warnings, wasmValidated: false };
  }

  const ensureFn = options?.ensureEngine ?? ensureWasmEngine;
  const ready = await ensureFn();
  if (!ready || typeof window === "undefined" || typeof window.kenriEvaluate !== "function") {
    const loadResult = getLastWasmLoadResult();
    if (typeof window === "undefined") {
      warnings.push({
        source: "wasm",
        code: "wasm_unavailable_ssr",
        message: "Go WASM dry-run validation skipped because no browser runtime is available.",
      });
      return { valid: true, errors, warnings, wasmValidated: false };
    }
    const reason = loadResult?.reason ? ` (${loadResult.reason})` : "";
    const detail = loadResult?.detail ? `: ${loadResult.detail}` : ".";
    errors.push({
      source: "wasm",
      code: "wasm_load_failed",
      message: `Go WASM engine could not be initialized${reason}${detail}`,
    });
    return { valid: false, errors, warnings, wasmValidated: false };
  }

  const today = new Date().toISOString().slice(0, 10);
  let asOf = options?.asOf ?? today;
  if (!options?.asOf && rulepack && typeof rulepack === "object" && !Array.isArray(rulepack)) {
    const eff = (rulepack as Record<string, unknown>).effective;
    if (eff && typeof eff === "object" && !Array.isArray(eff)) {
      const from = (eff as Record<string, unknown>).from;
      const to = (eff as Record<string, unknown>).to;
      if (typeof from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(from) && asOf < from) {
        asOf = from;
      } else if (typeof to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(to) && asOf > to) {
        asOf = to;
      }
    }
  }
  let rawOutput: string;
  try {
    rawOutput = window.kenriEvaluate(JSON.stringify(rulepack), JSON.stringify({}), asOf);
  } catch (err) {
    errors.push({
      source: "wasm",
      code: "wasm_eval_exception",
      message: err instanceof Error ? err.message : "WASM evaluation threw an unexpected error.",
    });
    return { valid: false, errors, warnings, wasmValidated: true };
  }

  let parsed: (Partial<WasmDecision> & { error?: unknown }) | null = null;
  try {
    parsed = JSON.parse(rawOutput) as Partial<WasmDecision> & { error?: unknown };
  } catch {
    errors.push({
      source: "wasm",
      code: "wasm_invalid_json",
      message: "WASM evaluator returned malformed JSON.",
    });
    return { valid: false, errors, warnings, wasmValidated: true };
  }

  if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
    errors.push({
      source: "wasm",
      code: "wasm_compilation_or_eval_error",
      message: parsed.error.trim(),
    });
    return { valid: false, errors, warnings, wasmValidated: true };
  }

  if (
    !parsed ||
    typeof parsed.outcome !== "string" ||
    !VALID_WASM_OUTCOMES.has(parsed.outcome) ||
    !Array.isArray(parsed.missing_inputs) ||
    !Array.isArray(parsed.criteria)
  ) {
    errors.push({
      source: "wasm",
      code: "wasm_unexpected_shape",
      message: "WASM evaluator returned an unexpected decision shape.",
    });
    return { valid: false, errors, warnings, wasmValidated: true };
  }

  return {
    valid: true,
    errors,
    warnings,
    wasmValidated: true,
    outcome: parsed.outcome as WasmDecision["outcome"],
  };
}

function validateRulepackSpec(
  raw: unknown,
  prefix = "",
): { value?: BulkSchemeRow["rulepack_spec"]; error?: string } {
  if (raw === undefined || raw === null) return { value: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: `${prefix}rulepack_spec must be a JSON object.` };
  }
  const spec = raw as Record<string, unknown>;
  if (spec.id !== undefined && (typeof spec.id !== "string" || String(spec.id).trim().length < 1 || String(spec.id).trim().length > 120)) {
    return { error: `${prefix}rulepack_spec.id must be a non-empty string of at most 120 characters.` };
  }
  if (spec.criteria !== undefined && !Array.isArray(spec.criteria)) {
    return { error: `${prefix}rulepack_spec.criteria must be an array.` };
  }
  if (utf8ByteLength(JSON.stringify(spec)) > 65536) {
    return { error: `${prefix}rulepack_spec exceeds 64 KiB.` };
  }
  return { value: spec as BulkSchemeRow["rulepack_spec"] };
}

function isValidSlug(slug: string): boolean {
  return slug.length >= 1 && slug.length <= 80 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug);
}

export async function draftSchemeWithAI({
  provider,
  apiKey,
  sourceUrl,
  sourceNotes,
}: {
  provider: AiProvider;
  apiKey: string;
  sourceUrl: string;
  sourceNotes: string;
}): Promise<BulkSchemeRow> {
  if (!apiKey.trim()) throw new Error("Enter your API key first.");
  if (!/^https:\/\//.test(sourceUrl.trim())) throw new Error("Enter a valid https:// official URL.");

  const prompt = [
    "Extract a structured public benefit scheme from the official guidance below.",
    "Return ONLY valid JSON with keys: slug, title, region, category, authority, source, description, evidence, questions_spec, rulepack_spec.",
    "Keep title 3-150 chars, description 15-700 chars, evidence 15-3000 chars.",
    "questions_spec maps input_id to { label, hint?, min?, max? }.",
    "rulepack_spec follows { id, version: '0.1.0', status: 'draft', effective: { from: '2026-01-01', to: '2099-12-31' }, provenance: { review_by: '2099-12-31' }, inputs: [{ id, type: 'bool'|'int' }], criteria: [{ id, description, kind: 'require', when }] }.",
    `Official URL: ${sourceUrl.trim()}`,
    `Guidance text:\n${sourceNotes.trim().slice(0, 8000)}`,
  ].join("\n\n");

  const origin = providerOrigin(provider);
  let rawText = "";

  if (provider === "gemini") {
    const endpoint = new URL("/v1beta/models/gemini-2.5-flash:generateContent", origin);
    const data = await fetchWithTimeout(endpoint.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey.trim(),
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    }, async (res) => {
      if (!res.ok) throw new Error(`Gemini API returned ${res.status}`);
      return await res.json();
    });
    rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  } else if (provider === "openai") {
    const endpoint = new URL("/v1/chat/completions", origin);
    const data = await fetchWithTimeout(endpoint.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    }, async (res) => {
      if (!res.ok) throw new Error(`OpenAI API returned ${res.status}`);
      return await res.json();
    });
    rawText = data?.choices?.[0]?.message?.content ?? "";
  } else {
    const endpoint = new URL("/v1/messages", origin);
    const data = await fetchWithTimeout(endpoint.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey.trim(),
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model: "claude-3-5-haiku-latest",
        max_tokens: 1500,
        messages: [{ role: "user", content: prompt }],
      }),
    }, async (res) => {
      if (!res.ok) throw new Error(`Anthropic API returned ${res.status}`);
      return await res.json();
    });
    rawText = data?.content?.[0]?.text ?? "";
  }

  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("AI response did not contain valid JSON.");
  const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AI response JSON must be an object.");
  }

  for (const field of ["slug", "title", "region", "category", "authority", "description", "evidence"] as const) {
    const value = parsed[field];
    if (value !== undefined && value !== null && typeof value === "object") {
      throw new Error(`AI response field "${field}" must be a primitive value.`);
    }
  }

  const questionsCheck = validateQuestionsSpec(parsed.questions_spec);
  if (questionsCheck.error) throw new Error(questionsCheck.error);
  const rulepackCheck = validateRulepackSpec(parsed.rulepack_spec);
  if (rulepackCheck.error) throw new Error(rulepackCheck.error);

  let rulepackValidation: RulepackValidationResult | undefined;
  if (rulepackCheck.value !== undefined) {
    rulepackValidation = await validateRulepackWithWasm(rulepackCheck.value);
    if (!rulepackValidation.valid) {
      throw new RulepackValidationError(rulepackValidation);
    }
  }

  const trimmedSlug = typeof parsed.slug === "string" ? parsed.slug.trim() : undefined;
  const validatedSlug = trimmedSlug !== undefined && isValidSlug(trimmedSlug) ? trimmedSlug : undefined;

  return {
    slug: validatedSlug,
    title: String(parsed.title ?? "").slice(0, 150),
    region: String(parsed.region ?? "Global").slice(0, 60),
    category: String(parsed.category ?? "Income & savings").slice(0, 60),
    authority: String(parsed.authority ?? "Official Agency").slice(0, 100),
    source: sourceUrl.trim(),
    description: String(parsed.description ?? "").slice(0, 700),
    evidence: String(parsed.evidence ?? `Official source: ${sourceUrl.trim()}`).slice(0, 3000),
    questions_spec: questionsCheck.value,
    rulepack_spec: rulepackCheck.value,
    rulepack_validation: rulepackValidation,
  };
}

const PRIVATE_OR_LOCAL_IPV4 = /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(?:1[6-9]|2\d|3[0-1])\.)/;
const PRIVATE_OR_LOCAL_IPV6 = /^(?:::1|::|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

export function validateOfficialHttpsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("Enter a valid public https:// official URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid public https:// official URL.");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    PRIVATE_OR_LOCAL_IPV4.test(host) ||
    PRIVATE_OR_LOCAL_IPV6.test(host) ||
    !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(host)
  ) {
    throw new Error("Enter a valid public https:// official URL.");
  }

  const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  const normalized = `https://${host}${cleanPath}${parsed.search}${parsed.hash}`;
  if (normalized.length > 800 || /\/([?#]|$)/.test(normalized)) {
    throw new Error("Official URL exceeds 800 characters or ends with a trailing slash.");
  }
  return normalized;
}

export function inferOfficialSourceMetadata(sourceUrl: string): {
  authority: string;
  region: string;
  jurisdiction: string;
} {
  let authority = "Official Agency";
  let region = "Global";
  try {
    const host = new URL(sourceUrl.trim()).hostname.toLowerCase();
    if (host === "gov.uk" || host.endsWith(".gov.uk")) {
      authority = "GOV.UK";
      region = "United Kingdom";
    } else if (host === "canada.ca" || host.endsWith(".canada.ca") || host.endsWith(".gc.ca")) {
      authority = "Government of Canada";
      region = "Canada";
    } else if (host === "data.gov" || host.endsWith(".data.gov")) {
      authority = "Data.gov";
      region = "United States";
    } else if (host === "benefits.gov" || host.endsWith(".benefits.gov")) {
      authority = "Benefits.gov";
      region = "United States";
    } else if (host.endsWith(".gov")) {
      authority = host;
      region = "United States";
    } else if (host === "scholarships.gov.in" || host.endsWith(".scholarships.gov.in")) {
      authority = "National Scholarship Portal (India)";
      region = "India";
    } else if (host === "myscheme.gov.in" || host.endsWith(".myscheme.gov.in")) {
      authority = "MyScheme (Government of India)";
      region = "India";
    } else if (host === "gov.in" || host.endsWith(".gov.in") || host.endsWith(".nic.in")) {
      authority = "Government of India";
      region = "India";
    } else if (host === "data.europa.eu") {
      authority = "data.europa.eu";
      region = "European Union";
    } else if (host === "europa.eu" || host.endsWith(".europa.eu")) {
      authority = "European Union";
      region = "European Union";
    } else if (host.endsWith(".gov.au")) { authority = "Australian Government"; region = "Australia"; }
    else if (host.endsWith(".gov.sg")) { authority = "Singapore Government"; region = "Singapore"; }
    else if (host === "gov.za" || host.endsWith(".gov.za")) { authority = "South African Government"; region = "South Africa"; }
    else if (host.endsWith(".gov.br")) { authority = "Governo Federal do Brasil"; region = "Brazil"; }
    else if (host.endsWith(".gob.mx")) { authority = "Gobierno de México"; region = "Mexico"; }
    else if (host.endsWith(".go.ke")) { authority = "Government of Kenya"; region = "Kenya"; }
    else if (host.endsWith(".gov.ph")) { authority = "Philippine Government"; region = "Philippines"; }
    else if (host.endsWith(".go.jp")) { authority = "Government of Japan"; region = "Japan"; }
    else if (host.endsWith(".govt.nz")) { authority = "New Zealand Government"; region = "New Zealand"; }
    else if (host.endsWith(".gov.ng")) { authority = "Federal Government of Nigeria"; region = "Nigeria"; }
    else if (host.endsWith(".gouv.fr")) { authority = "Gouvernement français"; region = "France"; }
    else if (host.endsWith(".bund.de")) { authority = "Bundesregierung"; region = "Germany"; }
    else { authority = host; }
  } catch { /* Keep defaults if URL is incomplete. */ }
  return { authority, region, jurisdiction: region };
}

export function extractMetadataFromText(
  sourceUrl: string,
  rawText: string,
  options?: { strictHttps?: boolean },
): Partial<BulkSchemeRow> {
  const cleanUrl = options?.strictHttps ? validateOfficialHttpsUrl(sourceUrl) : sourceUrl.trim();
  const inferred = inferOfficialSourceMetadata(cleanUrl);
  let authority = inferred.authority;
  let region = inferred.region;

  const trimmedNotes = rawText.trim();
  if (trimmedNotes.startsWith("{")) {
    try {
      const json = JSON.parse(trimmedNotes) as Record<string, unknown>;
      if (json && typeof json === "object" && !Array.isArray(json)) {
        const jsonTitle = typeof json.title === "string" ? json.title.trim() : "";
        const jsonDesc = [json.description, json.summary, json.notes]
          .find((value): value is string => typeof value === "string" && value.trim().length > 0)
          ?.trim() ?? "";
        if (jsonTitle) {
          if (typeof json.region === "string" && json.region.trim()) region = json.region.trim().slice(0, 60);
          if (typeof json.authority === "string" && json.authority.trim()) authority = json.authority.trim().slice(0, 100);
          const category = typeof json.category === "string" && json.category.trim() ? json.category.trim().slice(0, 60) : undefined;
          const description = (jsonDesc || jsonTitle).slice(0, 700);
          return {
            title: jsonTitle.slice(0, 150),
            region,
            ...(category ? { category } : {}),
            authority,
            source: cleanUrl,
            description,
            evidence: `Extracted from ${cleanUrl}: ${description.slice(0, 400)}`,
          };
        }
      }
    } catch {
      // Fall through to plain-text extraction when text merely starts with "{".
    }
  }

  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const title = (lines[0] ?? "").replace(/^#+\s*/, "").slice(0, 150);
  const body = lines.slice(1).join(" ").trim() || title;
  return {
    title,
    region,
    authority,
    source: cleanUrl,
    description: body.slice(0, 700),
    evidence: `Extracted from ${cleanUrl}: ${body.slice(0, 400)}`,
  };
}

export const MAX_BULK_ROWS = 200;

function parseCsvRecords(text: string): Array<{ fields: string[]; unclosedQuote: boolean }> {
  const records: Array<{ fields: string[]; unclosedQuote: boolean }> = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;

  const pushRecord = () => {
    fields.push(field);
    if (fields.some((value) => value.trim() !== "")) {
      records.push({ fields: fields.map((value) => value.trim()), unclosedQuote: inQuotes });
    }
    fields = [];
    field = "";
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (char === '"' && inQuotes && next === '"') {
      field += '"';
      i += 1;
    } else if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === "," && !inQuotes) {
      fields.push(field);
      field = "";
    } else if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && next === "\n") i += 1;
      pushRecord();
    } else {
      field += char;
    }
  }

  if (field || fields.length > 0) {
    pushRecord();
  }

  return records;
}

export function parseBulkInput(raw: string): { valid: BulkSchemeRow[]; errors: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: [], errors: ["Paste CSV or JSON rows first."] };

  const valid: BulkSchemeRow[] = [];
  const errors: string[] = [];
  const rows: Array<{ rowNumber: number; data: Record<string, unknown> }> = [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const detail = err instanceof Error ? err.message : "malformed JSON";
      return { valid: [], errors: [`Invalid JSON syntax: ${detail}`] };
    }
    if (!Array.isArray(parsed)) {
      return { valid: [], errors: ["JSON root must be an array."] };
    }
    if (parsed.length > MAX_BULK_ROWS) {
      return {
        valid: [],
        errors: [`Batch size exceeds maximum of ${MAX_BULK_ROWS} rows (received ${parsed.length}). Split into smaller batches.`],
      };
    }
    parsed.forEach((item, idx) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`Row ${idx + 1}: expected a JSON object.`);
        return;
      }
      rows.push({ rowNumber: idx + 1, data: item as Record<string, unknown> });
    });
  } else {
    const parsedRecords = parseCsvRecords(trimmed);
    if (parsedRecords.length > 0 && parsedRecords[0].unclosedQuote) {
      return { valid: [], errors: ["Header row: malformed CSV (unclosed quote)."] };
    }
    if (parsedRecords.length < 2) {
      return { valid: [], errors: ["CSV needs a header row and at least one data row."] };
    }

    const header = parsedRecords[0].fields;
    const incompleteRecordIndex = parsedRecords.length - 1;
    const incompleteRecord = parsedRecords[incompleteRecordIndex];
    const completeRecords = incompleteRecord.unclosedQuote
      ? parsedRecords.slice(0, incompleteRecordIndex)
      : parsedRecords;

    if (incompleteRecord.unclosedQuote) {
      errors.push(`Row ${incompleteRecordIndex}: malformed CSV (unclosed quote).`);
    }

    if (completeRecords.length < 2) {
      if (errors.length > 0) return { valid: [], errors };
      return { valid: [], errors: ["CSV needs a header row and at least one data row."] };
    }

    const dataRecordCount = completeRecords.length - 1;
    if (dataRecordCount > MAX_BULK_ROWS) {
      return {
        valid: [],
        errors: [`Batch size exceeds maximum of ${MAX_BULK_ROWS} rows (received ${dataRecordCount}). Split into smaller batches.`, ...errors],
      };
    }

    const headers = header.map((h) => h.trim().toLowerCase());
    for (let i = 1; i < completeRecords.length; i += 1) {
      const obj: Record<string, unknown> = {};
      headers.forEach((h, idx) => { obj[h] = completeRecords[i].fields[idx] ?? ""; });
      rows.push({ rowNumber: i, data: obj });
    }
  }

  const scalarFields = ["slug", "title", "region", "category", "authority", "description", "source", "evidence"] as const;
  rows.forEach(({ rowNumber, data: row }) => {
    const invalidScalar = scalarFields.find((field) => {
      const value = row[field];
      return value !== undefined && value !== null && typeof value === "object";
    });
    if (invalidScalar) {
      errors.push(`Row ${rowNumber}: field "${invalidScalar}" must be a primitive value, not an object or array.`);
      return;
    }
    const title = String(row.title ?? "").trim();
    const region = String(row.region ?? "").trim();
    const category = String(row.category ?? "").trim();
    const authority = String(row.authority ?? "").trim();
    const description = String(row.description ?? "").trim();
    const source = String(row.source ?? "").trim();
    const evidence = String(row.evidence ?? "").trim() || `Official source: ${source}`;
    const slug = row.slug === undefined || row.slug === null ? undefined : String(row.slug).trim();
    if (title.length < 3 || region.length < 2 || category.length < 2 || authority.length < 2 || description.length < 15 || !/^https:\/\//.test(source)) {
      errors.push(`Row ${rowNumber}: invalid or missing required fields (title, region, category, authority, description >= 15 chars, https:// source).`);
      return;
    }
    if (title.length > 150 || region.length > 60 || category.length > 60 || authority.length > 100 || description.length > 700 || source.length > 800 || evidence.length > 3000) {
      errors.push(`Row ${rowNumber}: field length exceeds the workspace limits.`);
      return;
    }
    if (slug !== undefined && !isValidSlug(slug)) {
      errors.push(`Row ${rowNumber}: invalid slug (use lowercase kebab-case, 1-80 characters).`);
      return;
    }
    const questionsCheck = validateQuestionsSpec(row.questions_spec, `Row ${rowNumber}: `);
    if (questionsCheck.error) {
      errors.push(questionsCheck.error);
      return;
    }
    const questionsSpec = questionsCheck.value;

    const rulepackCheck = validateRulepackSpec(row.rulepack_spec, `Row ${rowNumber}: `);
    if (rulepackCheck.error) {
      errors.push(rulepackCheck.error);
      return;
    }
    const rulepackSpec = rulepackCheck.value;
    valid.push({
      slug,
      title, region, category, authority, description, source, evidence,
      questions_spec: questionsSpec,
      rulepack_spec: rulepackSpec,
    });
  });

  return { valid, errors };
}
