"use client";

import type { SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import {
  draftSchemeWithAI,
  extractMetadataFromText,
  parseBulkInput,
  RulepackValidationError,
  type AiProvider,
  type BulkSchemeRow,
  type RulepackValidationResult,
} from "../../lib/byok-ai";
import { triggerBlobDownload } from "../../lib/download";
import { loadWasmEngine, type WasmDecision } from "../../lib/wasm-engine";
import { useI18n } from "../locale-provider";
import { BundleVerifyPanel } from "./bundle-verify-panel";

import {
  buildSpecsFromRules,
  hydrateRulesFromSpecs,
  localToday,
  validateRule,
  validateRuleDates,
  type CriteriaRule,
  type HydratedRules,
  type RuleDates,
  type RuleKind,
  type RuleOperator,
  type RuleType,
} from "../../lib/rule-builder";

type KeyedCriteriaRule = CriteriaRule & { _key: string };

function stripRuleKey(rule: KeyedCriteriaRule): CriteriaRule {
  const { _key: _unused, ...rest } = rule;
  return rest;
}

export {
  buildSpecsFromRules,
  hydrateRulesFromSpecs,
  localToday,
  validateRule,
  validateRuleDates,
  type CriteriaRule,
  type HydratedRules,
  type RuleDates,
  type RuleKind,
  type RuleOperator,
  type RuleType,
};

const BULK_CSV_TEMPLATE = [
  "title,region,category,authority,source,description,evidence",
  '"Sample Public Support Grant","Global","Income & savings","Official Agency","https://example.gov/support","Financial assistance for qualifying residents meeting income thresholds.","Verified from official program guidance; review annual income cap."',
].join("\n");

const BULK_JSON_TEMPLATE = JSON.stringify(
  [
    {
      title: "Sample Public Support Grant",
      region: "Global",
      category: "Income & savings",
      authority: "Official Agency",
      source: "https://example.gov/support",
      description: "Financial assistance for qualifying residents meeting income thresholds.",
      evidence: "Verified from official program guidance; review annual income cap.",
    },
  ],
  null,
  2,
);

export function WorkspaceTools({
  client,
  initialProposal,
  onApplyDraft,
  onBulkDone,
}: {
  client: SupabaseClient;
  initialProposal?: {
    id?: string;
    questions_spec?: Record<string, unknown> | null;
    rulepack_spec?: Record<string, unknown> | null;
  } | null;
  onApplyDraft: (draft: Partial<BulkSchemeRow>) => void;
  onBulkDone: (summary: { submitted: number; skipped: number }) => void;
}) {
  const TAB_ORDER = ["ai", "bulk", "url", "rules"] as const;
  type BuilderTab = (typeof TAB_ORDER)[number];
  const { t, dir } = useI18n();
  const [tab, setTab] = useState<BuilderTab>("ai");
  const tabRefs = useRef<Partial<Record<BuilderTab, HTMLButtonElement | null>>>({});

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, current: BuilderTab) {
    const idx = TAB_ORDER.indexOf(current);
    const step = dir === "rtl" ? -1 : 1;
    let nextIdx = -1;
    if (event.key === "ArrowRight") nextIdx = (idx + step + TAB_ORDER.length) % TAB_ORDER.length;
    else if (event.key === "ArrowLeft") nextIdx = (idx - step + TAB_ORDER.length) % TAB_ORDER.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = TAB_ORDER.length - 1;
    else return;
    event.preventDefault();
    const nextTab = TAB_ORDER[nextIdx];
    setTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }
  const [provider, setProvider] = useState<AiProvider>("gemini");
  const [apiKey, setApiKey] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceNotes, setSourceNotes] = useState("");
  const [bulkText, setBulkText] = useState("");
  const [bulkPreview, setBulkPreview] = useState<{ validCount: number; errors: string[] } | null>(null);
  const ruleKeySeqRef = useRef(1);
  function withRuleKey(rule: CriteriaRule): KeyedCriteriaRule {
    ruleKeySeqRef.current += 1;
    return { ...rule, _key: `rule-${ruleKeySeqRef.current}` };
  }
  const [rules, setRules] = useState<KeyedCriteriaRule[]>(() => [
    { _key: "rule-1", id: "resident", label: "Does the applicant live in the qualifying region?", type: "bool", minAgeOrVal: 0, expectedBool: true, operator: ">=", kind: "require" },
  ]);
  const [ruleSlug, setRuleSlug] = useState("custom-scheme");
  const [ruleDates, setRuleDates] = useState<RuleDates>(() => ({
    effectiveFrom: localToday(),
    effectiveTo: "",
    reviewBy: "",
  }));
  const [sampleAnswers, setSampleAnswers] = useState<Record<string, string>>({});
  const [dryRunResult, setDryRunResult] = useState<WasmDecision | null>(null);
  const testSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [aiValidation, setAiValidation] = useState<RulepackValidationResult | null>(null);

  function updateRules(next: KeyedCriteriaRule[]) {
    testSeqRef.current += 1;
    setDryRunResult(null);
    setRules(next);
  }

  function updateRuleSlug(next: string) {
    testSeqRef.current += 1;
    setDryRunResult(null);
    setRuleSlug(next);
  }

  function updateRuleDates(patch: Partial<RuleDates>) {
    testSeqRef.current += 1;
    setDryRunResult(null);
    setRuleDates((prev) => ({ ...prev, ...patch }));
  }

  function updateSampleAnswer(id: string, value: string) {
    testSeqRef.current += 1;
    setDryRunResult(null);
    setSampleAnswers((prev) => ({ ...prev, [id]: value }));
  }

  const hydratedProposalIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const nextId = initialProposal?.id;
    if (!nextId || hydratedProposalIdRef.current === nextId) return;
    hydratedProposalIdRef.current = nextId;
    const hydrated = hydrateRulesFromSpecs(
      initialProposal.questions_spec as Record<string, { label?: string; min?: number; max?: number; currency?: string }> | null,
      initialProposal.rulepack_spec as Parameters<typeof hydrateRulesFromSpecs>[1],
    );
    testSeqRef.current += 1;
    setDryRunResult(null);
    setAiValidation(null);
    setSampleAnswers({});
    setRuleSlug(hydrated.slug);
    setRuleDates(hydrated.dates);
    if (hydrated.rules.length > 0) setRules(hydrated.rules.map(withRuleKey));
    if (hydrated.errors.length > 0) {
      setError(hydrated.errors[0]);
    }
  }, [initialProposal?.id, initialProposal?.questions_spec, initialProposal?.rulepack_spec]);

  useEffect(() => {
    try {
      const savedProvider = (sessionStorage.getItem("kenri-byok-provider") as AiProvider | null) ?? "gemini";
      setProvider(savedProvider);
    } catch { /* Ignore storage restrictions. */ }
  }, []);

  function updateKey(nextKey: string, nextProvider: AiProvider) {
    setApiKey(nextKey);
    setProvider(nextProvider);
    try {
      sessionStorage.setItem("kenri-byok-provider", nextProvider);
    } catch { /* Ignore storage restrictions. */ }
  }

  async function runAiDraft() {
    setBusy(true); setError(""); setStatus(""); setAiValidation(null);
    try {
      const draft = await draftSchemeWithAI({ provider, apiKey, sourceUrl, sourceNotes });
      if (draft.rulepack_validation) {
        setAiValidation(draft.rulepack_validation);
      }
      onApplyDraft(draft);
      if (draft.rulepack_validation?.wasmValidated) {
        const outcome = draft.rulepack_validation.outcome ? ` (WASM dry-run: ${draft.rulepack_validation.outcome})` : "";
        setStatus(`AI draft validated and loaded into the proposal editor below${outcome}.`);
      } else {
        setStatus("AI draft loaded into the proposal editor below.");
      }
    } catch (err) {
      if (err instanceof RulepackValidationError) {
        setAiValidation(err.result);
      }
      setError(err instanceof Error ? err.message : "AI drafting failed.");
    } finally {
      setBusy(false);
    }
  }

  function runUrlExtract() {
    setError(""); setStatus(""); setAiValidation(null);
    try {
      const extracted = extractMetadataFromText(sourceUrl, sourceNotes, { strictHttps: true });
      onApplyDraft(extracted);
      setStatus("Metadata extracted into the proposal editor below.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "URL extraction failed.");
    }
  }

  const MAX_BULK_UPLOAD_BYTES = 1024 * 1024;

  async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > MAX_BULK_UPLOAD_BYTES) {
      setError("Bulk import file is too large (max 1 MiB).");
      return;
    }
    try {
      const text = await file.text();
      setBulkText(text);
      setBulkPreview(null);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the selected file.");
    }
  }

  function previewBulkRows() {
    setError(""); setStatus("");
    const { valid, errors } = parseBulkInput(bulkText);
    setBulkPreview({ validCount: valid.length, errors });
  }

  async function submitBulk(submitImmediately: boolean) {
    setBusy(true); setError(""); setStatus("");
    try {
      const { valid, errors } = parseBulkInput(bulkText);
      if (errors.length > 0 && valid.length === 0) {
        setError(errors[0]);
        return;
      }
      const res = await client.rpc("workspace_bulk_submit", { items: valid, submit_immediately: submitImmediately });
      if (res.error) throw new Error(res.error.message);
      setStatus(`Submitted ${res.data} scheme(s).${errors.length ? ` Skipped ${errors.length} invalid row(s).` : ""}`);
      setBulkText("");
      setBulkPreview(null);
      onBulkDone({ submitted: Number(res.data ?? 0), skipped: errors.length });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bulk import failed.");
    } finally {
      setBusy(false);
    }
  }

  function applyRulesToEditor() {
    setError(""); setStatus(""); setAiValidation(null);
    const normalized = rules.map((r) => r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_")).filter(Boolean);
    const unique = new Set(normalized);
    if (unique.size !== normalized.length) {
      setError("Each condition must have a unique Input ID.");
      return;
    }
    const dateErrors = validateRuleDates(ruleDates);
    if (dateErrors.length > 0) {
      setError(dateErrors[0]);
      return;
    }
    for (const r of rules) {
      const ruleErrors = validateRule(r);
      if (ruleErrors.length > 0) {
        setError(ruleErrors[0]);
        return;
      }
    }
    const plainRules = rules.map(stripRuleKey);
    const specs = buildSpecsFromRules(ruleSlug, plainRules, ruleDates);
    onApplyDraft({ slug: ruleSlug, ...specs });
    setStatus("Interactive eligibility questions and rules attached to the current draft.");
  }

  function downloadRulepackJson() {
    setError(""); setStatus(""); setAiValidation(null);
    const normalized = rules.map((r) => r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_"));
    if (normalized.some((id) => !id)) {
      setError("Each condition must have a non-empty Input ID.");
      return;
    }
    const unique = new Set(normalized);
    if (unique.size !== normalized.length) {
      setError("Each condition must have a unique Input ID.");
      return;
    }
    const dateErrors = validateRuleDates(ruleDates);
    if (dateErrors.length > 0) {
      setError(dateErrors[0]);
      return;
    }
    const plainRules = rules.map(stripRuleKey);
    for (const r of plainRules) {
      const ruleErrors = validateRule(r);
      if (ruleErrors.length > 0) {
        setError(ruleErrors[0]);
        return;
      }
    }
    const { rulepack_spec } = buildSpecsFromRules(ruleSlug, plainRules, ruleDates);
    const safeSlug = (ruleSlug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "custom-scheme");
    triggerBlobDownload(`${safeSlug}.rulepack.json`, "application/json;charset=utf-8", JSON.stringify(rulepack_spec, null, 2) + "\n");
    setStatus(`Downloaded ${safeSlug}.rulepack.json.`);
  }

  async function testRulesInWasm() {
    setError(""); setStatus(""); setDryRunResult(null);
    const dateErrors = validateRuleDates(ruleDates);
    if (dateErrors.length > 0) {
      setError(dateErrors[0]);
      return;
    }
    for (const r of rules) {
      const ruleErrors = validateRule(r);
      if (ruleErrors.length > 0) {
        setError(ruleErrors[0]);
        return;
      }
    }
    const seq = ++testSeqRef.current;
    const { rulepack_spec } = buildSpecsFromRules(ruleSlug, rules.map(stripRuleKey), ruleDates);
    try {
      const wasmResult = await loadWasmEngine();
      if (seq !== testSeqRef.current) return;
      if (!wasmResult.ok || !window.kenriEvaluate) {
        const reasonText = wasmResult.reason ? ` (${wasmResult.reason})` : "";
        setError(`Go WebAssembly engine could not load in this tab${reasonText}.`);
        return;
      }
      const answers: Record<string, number | boolean | string> = {};
      for (const r of rules) {
        const id = r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
        const raw = sampleAnswers[id];
        if (!id || !raw) continue;
        if (r.type === "int" || r.type === "money") {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) answers[id] = r.type === "int" ? Math.trunc(parsed) : parsed;
        } else if (r.type === "date") {
          answers[id] = raw;
        } else if (raw === "true" || raw === "false") {
          answers[id] = raw === "true";
        }
      }
      const today = localToday();
      const rawOutput = window.kenriEvaluate(JSON.stringify(rulepack_spec), JSON.stringify(answers), today);
      const parsed = JSON.parse(rawOutput) as Partial<WasmDecision> & { error?: unknown };
      if (seq !== testSeqRef.current) return;
      if (typeof parsed?.error === "string" && parsed.error) {
        setError(`WASM evaluation error: ${parsed.error}`);
        return;
      }
      const validOutcomes = new Set(["eligible", "ineligible", "needs_info", "not_in_force"]);
      if (
        !parsed ||
        typeof parsed.outcome !== "string" ||
        !validOutcomes.has(parsed.outcome) ||
        !Array.isArray(parsed.missing_inputs) ||
        !Array.isArray(parsed.criteria)
      ) {
        setError("WASM evaluator returned an unexpected decision shape.");
        return;
      }
      setDryRunResult(parsed as WasmDecision);
    } catch (err) {
      if (seq !== testSeqRef.current) return;
      setError(err instanceof Error ? err.message : "WASM evaluation failed.");
    }
  }

  return (
    <section className="panel workspace-tools" aria-labelledby="workspace-tools-heading">
      <h2 id="workspace-tools-heading">{t("workspace.builder_heading")}</h2>
      <p>{t("workspace.builder_description")}</p>
      <div className="actions workspace-tabs" role="tablist" aria-label={t("workspace.builder_methods_label")}>
        <button id="workspace-tab-ai" ref={(el) => { tabRefs.current.ai = el; }} type="button" role="tab" aria-selected={tab === "ai"} aria-controls="workspace-panel-ai" tabIndex={tab === "ai" ? 0 : -1} className={tab === "ai" ? "primary" : "secondary"} onClick={() => setTab("ai")} onKeyDown={(e) => handleTabKeyDown(e, "ai")}>{t("workspace.builder_tab_ai")}</button>
        <button id="workspace-tab-bulk" ref={(el) => { tabRefs.current.bulk = el; }} type="button" role="tab" aria-selected={tab === "bulk"} aria-controls="workspace-panel-bulk" tabIndex={tab === "bulk" ? 0 : -1} className={tab === "bulk" ? "primary" : "secondary"} onClick={() => setTab("bulk")} onKeyDown={(e) => handleTabKeyDown(e, "bulk")}>{t("workspace.builder_tab_bulk")}</button>
        <button id="workspace-tab-url" ref={(el) => { tabRefs.current.url = el; }} type="button" role="tab" aria-selected={tab === "url"} aria-controls="workspace-panel-url" tabIndex={tab === "url" ? 0 : -1} className={tab === "url" ? "primary" : "secondary"} onClick={() => setTab("url")} onKeyDown={(e) => handleTabKeyDown(e, "url")}>{t("workspace.builder_tab_url")}</button>
        <button id="workspace-tab-rules" ref={(el) => { tabRefs.current.rules = el; }} type="button" role="tab" aria-selected={tab === "rules"} aria-controls="workspace-panel-rules" tabIndex={tab === "rules" ? 0 : -1} className={tab === "rules" ? "primary" : "secondary"} onClick={() => setTab("rules")} onKeyDown={(e) => handleTabKeyDown(e, "rules")}>{t("workspace.builder_tab_rules")}</button>
      </div>

      {tab === "ai" && (
        <div id="workspace-panel-ai" role="tabpanel" aria-labelledby="workspace-tab-ai" tabIndex={0} className="workspace-fields">
          <div className="workspace-fields-row">
            <label>AI Provider
              <select value={provider} onChange={(e) => updateKey(apiKey, e.target.value as AiProvider)}>
                <option value="gemini">Google Gemini (gemini-2.5-flash)</option>
                <option value="openai">OpenAI (gpt-4o-mini)</option>
                <option value="anthropic">Anthropic (claude-3-5-haiku)</option>
              </select>
            </label>
            <label>Your API Key (kept in memory for this tab only)
              <input type="password" value={apiKey} onChange={(e) => updateKey(e.target.value, provider)} placeholder="Paste your personal API key…" />
            </label>
          </div>
          <label>Official HTTPS URL
            <input type="url" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://..." />
          </label>
          <label>Guidance text or notes
            <textarea rows={4} value={sourceNotes} onChange={(e) => setSourceNotes(e.target.value)} placeholder="Paste eligibility rules from the official page…" />
          </label>
          <div className="actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void runAiDraft()}>Generate scheme with AI</button>
            {apiKey && <button type="button" className="secondary" onClick={() => updateKey("", provider)}>Clear API key</button>}
          </div>
        </div>
      )}

      {tab === "bulk" && (
        <div id="workspace-panel-bulk" role="tabpanel" aria-labelledby="workspace-tab-bulk" tabIndex={0} className="workspace-fields">
          <div className="actions">
            <button type="button" className="secondary" onClick={() => triggerBlobDownload("kenri-schemes-template.csv", "text/csv;charset=utf-8", BULK_CSV_TEMPLATE)}>Download CSV template</button>
            <button type="button" className="secondary" onClick={() => triggerBlobDownload("kenri-schemes-template.json", "application/json;charset=utf-8", BULK_JSON_TEMPLATE)}>Download JSON template</button>
          </div>
          <label>Upload CSV or JSON file
            <input type="file" accept=".csv,.json,text/csv,application/json" onChange={(e) => void handleFileUpload(e)} />
          </label>
          <label>Or paste CSV / JSON rows (headers: title,region,category,authority,source,description,evidence)
            <textarea rows={6} value={bulkText} onChange={(e) => { setBulkText(e.target.value); setBulkPreview(null); }} placeholder='[{"title":"...","region":"...","category":"...","authority":"...","source":"https://...","description":"...","evidence":"..."}]' />
          </label>
          <div className="actions">
            <button type="button" className="secondary" disabled={busy} onClick={previewBulkRows}>Validate preview</button>
            <button type="button" className="primary" disabled={busy} onClick={() => void submitBulk(true)}>Bulk submit for review</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void submitBulk(false)}>Save all as drafts</button>
          </div>
          {bulkPreview && (
            <div className="checker-message" role="status" aria-live="polite" aria-atomic="true">
              <p><strong>{bulkPreview.validCount}</strong> valid row(s), <strong>{bulkPreview.errors.length}</strong> error(s).</p>
              {bulkPreview.errors.length > 0 && (
                <ul>{bulkPreview.errors.slice(0, 10).map((msg, i) => <li key={i}>{msg}</li>)}</ul>
              )}
            </div>
          )}
        </div>
      )}

      {tab === "url" && (
        <div id="workspace-panel-url" role="tabpanel" aria-labelledby="workspace-tab-url" tabIndex={0} className="workspace-fields">
          <label>Official HTTPS URL
            <input type="url" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://..." />
          </label>
          <label>Paste page title on first line and guidance summary below
            <textarea rows={4} value={sourceNotes} onChange={(e) => setSourceNotes(e.target.value)} placeholder="Program Title&#10;Summary of eligibility conditions..." />
          </label>
          <button type="button" className="primary" onClick={runUrlExtract}>Extract metadata to editor</button>
        </div>
      )}

      {tab === "rules" && (
        <div id="workspace-panel-rules" role="tabpanel" aria-labelledby="workspace-tab-rules" tabIndex={0} className="workspace-fields">
          <label>Scheme slug (used for rulepack ID)
            <input value={ruleSlug} onChange={(e) => updateRuleSlug(e.target.value)} placeholder="e.g. winter-fuel-payment" />
          </label>
          <div className="workspace-fields-row">
            <label>Effective from
              <input type="date" value={ruleDates.effectiveFrom} onChange={(e) => updateRuleDates({ effectiveFrom: e.target.value })} />
            </label>
            <label>Effective to (optional)
              <input type="date" value={ruleDates.effectiveTo ?? ""} onChange={(e) => updateRuleDates({ effectiveTo: e.target.value })} />
            </label>
            <label>Review by
              <input type="date" value={ruleDates.reviewBy} onChange={(e) => updateRuleDates({ reviewBy: e.target.value })} />
            </label>
          </div>
          {rules.map((r, idx) => (
            <div key={r._key} role="group" aria-label={`Condition ${idx + 1}`} className="panel workspace-rule-card filters">
              <label>Input ID <input value={r.id} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, id: e.target.value } : x))} /></label>
              <label>Question <input value={r.label} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, label: e.target.value } : x))} /></label>
              <label>Criterion kind
                <select value={r.kind ?? "require"} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, kind: e.target.value as RuleKind } : x))}>
                  <option value="require">Require</option>
                  <option value="exclude">Exclude</option>
                  <option value="verify">Verify checklist</option>
                </select>
              </label>
              <label>Type
                <select value={r.type} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, type: e.target.value as RuleType } : x))}>
                  <option value="bool">Yes / No</option>
                  <option value="int">Number</option>
                  <option value="money">Money</option>
                  <option value="date">Date</option>
                </select>
              </label>
              {r.type === "int" || r.type === "money" ? (
                <>
                  {r.type === "money" && (
                    <label>Currency (ISO 4217)
                      <input value={r.currency ?? ""} maxLength={3} placeholder="e.g. INR" onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, currency: e.target.value.toUpperCase() } : x))} />
                    </label>
                  )}
                  <label>Operator
                    <select value={r.operator ?? ">="} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, operator: e.target.value as RuleOperator } : x))}>
                      <option value=">=">&gt;=</option>
                      <option value="<=">&lt;=</option>
                      <option value=">">&gt;</option>
                      <option value="<">&lt;</option>
                      <option value="==">==</option>
                    </select>
                  </label>
                  <label>{r.type === "money" ? "Amount" : "Threshold"}
                    <input type="number" value={r.minAgeOrVal} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, minAgeOrVal: Number(e.target.value) || 0 } : x))} />
                  </label>
                  <label>Min bound
                    <input type="number" value={r.min ?? ""} placeholder="Optional" onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, min: e.target.value === "" ? undefined : Number(e.target.value) } : x))} />
                  </label>
                  <label>Max bound
                    <input type="number" value={r.max ?? ""} placeholder="Optional" onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, max: e.target.value === "" ? undefined : Number(e.target.value) } : x))} />
                  </label>
                </>
              ) : r.type === "date" ? (
                <>
                  <label>Operator
                    <select value={r.operator ?? ">="} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, operator: e.target.value as RuleOperator } : x))}>
                      <option value=">=">&gt;=</option>
                      <option value="<=">&lt;=</option>
                      <option value=">">&gt;</option>
                      <option value="<">&lt;</option>
                      <option value="==">==</option>
                    </select>
                  </label>
                  <label>Date value
                    <input type="date" value={r.dateValue ?? ""} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, dateValue: e.target.value } : x))} />
                  </label>
                </>
              ) : (
                <label>Expected answer
                  <select value={r.expectedBool ? "true" : "false"} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, expectedBool: e.target.value === "true" } : x))}>
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                </label>
              )}
              {rules.length > 1 && (
                <button type="button" className="secondary" aria-label={`Remove condition ${idx + 1}`} onClick={() => updateRules(rules.filter((_, i) => i !== idx))}>Remove</button>
              )}
            </div>
          ))}
          <div className="actions">
            <button type="button" className="secondary" onClick={() => {
              const existing = new Set(rules.map((r) => r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_")).filter(Boolean));
              let nextNum = rules.length + 1;
              while (existing.has(`q_${nextNum}`)) nextNum += 1;
              updateRules([...rules, withRuleKey({ id: `q_${nextNum}`, label: "New condition", type: "bool", minAgeOrVal: 0, expectedBool: true, operator: ">=", kind: "require" })]);
            }}>Add condition</button>
            <button type="button" className="secondary" onClick={() => void testRulesInWasm()}>Test in WASM</button>
            <button type="button" className="secondary" onClick={downloadRulepackJson}>Download rulepack JSON</button>
            <button type="button" className="primary" onClick={applyRulesToEditor}>Attach rules to draft</button>
          </div>
          <div className="checker-message">
            <p><strong>Sample answers for live WASM test</strong></p>
            <div className="filters">
              {rules.map((r, idx) => {
                const id = r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
                if (!id) return null;
                return r.type === "int" || r.type === "money" ? (
                  <label key={`${id}-${idx}`}>{id}{r.type === "money" && r.currency ? ` (${r.currency})` : ""}
                    <input type="number" value={sampleAnswers[id] ?? ""} onChange={(e) => updateSampleAnswer(id, e.target.value)} />
                  </label>
                ) : r.type === "date" ? (
                  <label key={`${id}-${idx}`}>{id}
                    <input type="date" value={sampleAnswers[id] ?? ""} onChange={(e) => updateSampleAnswer(id, e.target.value)} />
                  </label>
                ) : (
                  <label key={`${id}-${idx}`}>{id}
                    <select value={sampleAnswers[id] ?? ""} onChange={(e) => updateSampleAnswer(id, e.target.value)}>
                      <option value="">Unset</option>
                      <option value="true">Yes</option>
                      <option value="false">No</option>
                    </select>
                  </label>
                );
              })}
            </div>
            {dryRunResult && (
              <p role="status" aria-live="polite" aria-atomic="true">WASM outcome: <strong>{dryRunResult.outcome}</strong> (missing: {dryRunResult.missing_inputs.length ? dryRunResult.missing_inputs.join(", ") : "none"})</p>
            )}
          </div>
        </div>
      )}

      <BundleVerifyPanel />

      {status && <p className="checker-message" role="status" aria-live="polite" aria-atomic="true">{status}</p>}
      {error && <p className="checker-message" role="alert" aria-atomic="true">{error}</p>}
      {aiValidation && (
        <div className="checker-message" role={aiValidation.valid ? "status" : "alert"} aria-live="polite" aria-atomic="true">
          <p>
            <strong>Rulepack validation:</strong>{" "}
            {aiValidation.valid
              ? aiValidation.wasmValidated
                ? `Passed schema and Go WASM dry-run${aiValidation.outcome ? ` (${aiValidation.outcome})` : ""}.`
                : "Passed schema validation (WASM dry-run skipped)."
              : "Failed — draft was not attached to the editor."}
          </p>
          {aiValidation.errors.length > 0 && (
            <ul>
              {aiValidation.errors.map((issue, idx) => (
                <li key={`err-${idx}`}>
                  <strong>{issue.source === "wasm" ? "WASM error" : "Schema error"}</strong>
                  {issue.path ? ` (${issue.path})` : ""}: {issue.message}
                </li>
              ))}
            </ul>
          )}
          {aiValidation.warnings.length > 0 && (
            <ul>
              {aiValidation.warnings.map((issue, idx) => (
                <li key={`warn-${idx}`}>
                  <strong>{issue.source === "wasm" ? "WASM warning" : "Schema warning"}</strong>
                  {issue.path ? ` (${issue.path})` : ""}: {issue.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
