"use client";

import { VaultPanel } from "./vault-panel";
import { EligibilityReceiptPanel } from "./eligibility-receipt-panel";
import { CliffEffectCurve } from "./cliff-effect-curve";
import { EligibilityTimeline } from "./eligibility-timeline";
import { ResultExplanation } from "./result-explanation";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { displayDate, type Check } from "../../../lib/programs";
import { ensureWasmEngine, evaluateWithWasm, type WasmDecision } from "../../../lib/wasm-engine";
import {
  collectEligibilityAnswers, countSupportedInputs, enumControlKind, type EligibilityAnswer, type EligibilityInput,
} from "../../../lib/eligibility-answers";
import {
  analyzeWhatIfSensitivity,
  formatSensitivityValue,
  type SensitivityItem,
  type SensitivityRulepack,
} from "../../../lib/what-if-sensitivity";
import { explainDecision } from "../../../lib/result-explanation";
import {
  clearScreenerPrefill,
  loadScreenerPrefill,
  matchPrefillToInputs,
} from "../../../lib/screener-prefill";
import { Icon } from "../../ui-icon";
import { useI18n } from "../../locale-provider";

const outcomeKeys: Record<WasmDecision["outcome"], string> = {
  eligible: "checker.outcome_eligible",
  ineligible: "checker.outcome_ineligible",
  needs_info: "checker.outcome_needs_info",
  not_in_force: "checker.outcome_not_in_force",
};
const resultLabelKeys = [
  "checker.condition_not_met",
  "checker.condition_met",
  "checker.condition_unknown",
];

type Input = EligibilityInput;
type PublishedCheck = {
  rulepack: { id: string; status: string; inputs: Input[] };
  review_due: string;
};

function localDate() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

export function EligibilityCheck({ vaultId, program, programTitle, programSource, check, inlineRulepack }: { vaultId?: string } & {
  program: string;
  programTitle?: string;
  programSource?: string;
  check: Check;
  inlineRulepack?: Record<string, unknown>;
}) {
  const { locale, t } = useI18n();
  const [published, setPublished] = useState<PublishedCheck>();
  const [loadError, setLoadError] = useState(false);
  const [decision, setDecision] = useState<WasmDecision>();
  const [evaluationError, setEvaluationError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState(0);
  const [originalAnswers, setOriginalAnswers] = useState<Record<string, EligibilityAnswer> | null>(null);
  const [activeAnswers, setActiveAnswers] = useState<Record<string, EligibilityAnswer> | null>(null);
  const [activeAsOf, setActiveAsOf] = useState<string>("");
  const [hypotheticalActive, setHypotheticalActive] = useState(false);
  const [whatIfExpanded, setWhatIfExpanded] = useState(false);
  const [whatIfError, setWhatIfError] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [prefilledIds, setPrefilledIds] = useState<string[]>([]);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  // Scope DOM ids to this instance so two checkers on one page cannot collide.
  const idPrefix = useId();
  const progressId = `${idPrefix}-answer-progress`;

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      inlineRulepack
        ? Promise.resolve(null)
        : fetch("/checks.json", { signal: controller.signal }).then((response) => {
          if (!response.ok) throw new Error("Could not load checks");
          return response.json();
        }),
      ensureWasmEngine(),
    ]).then(([manifest, engineReady]) => {
      if (controller.signal.aborted) return;
      const inlineMeta = inlineRulepack as { provenance?: { review_by?: unknown }; review_by?: unknown } | undefined;
      const inlineReviewDue = typeof inlineMeta?.provenance?.review_by === "string"
        ? inlineMeta.provenance.review_by
        : typeof inlineMeta?.review_by === "string"
          ? inlineMeta.review_by
          : "2099-12-31";
      const current: PublishedCheck | undefined = inlineRulepack
        ? {
          rulepack: inlineRulepack as PublishedCheck["rulepack"],
          review_due: inlineReviewDue,
        }
        : (manifest?.[program] as PublishedCheck | undefined);
      if (!engineReady || current?.rulepack?.id !== check.id || !/^\d{4}-\d{2}-\d{2}$/.test(current.review_due) ||
          !Array.isArray(current.rulepack.inputs) || current.rulepack.inputs.some(({ id }) => !Object.hasOwn(check.questions, id))) {
        throw new Error("Could not load the selected checker");
      }
      setPublished(current);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort("cleanup");
  }, [program, check.id, inlineRulepack, check.questions, attempt]);

  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (decision) resultHeading.current?.focus();
  }, [decision]);

  useEffect(() => {
    if (!published || !formRef.current) return;
    const prefill = loadScreenerPrefill();
    if (!prefill) return;
    const matched = matchPrefillToInputs(prefill, published.rulepack.inputs);
    const ids = Object.keys(matched);
    if (ids.length === 0) return;
    const form = formRef.current;
    for (const id of ids) {
      applyAnswerToForm(form, id, matched[id]);
    }
    setPrefilledIds(ids);
    setAnswered(ids.length);
  }, [published]);

  function clearPrefilledAnswers() {
    clearScreenerPrefill();
    const form = formRef.current;
    if (form) {
      for (const id of prefilledIds) {
        applyAnswerToForm(form, id, undefined);
      }
    }
    setPrefilledIds([]);
    setAnswered(0);
    clearResult();
  }

  const supportedInputCount = published
    ? countSupportedInputs(published.rulepack, check.questions)
    : 0;
  const expired = published !== undefined && localDate() > published.review_due;

  function clearResult() {
    setDecision(undefined);
    setEvaluationError(false);
    setActiveAnswers(null);
    setActiveAsOf("");
    setWhatIfError(false);
    setHypotheticalActive(false);
    setTimelineOpen(false);
  }

  function applyAnswerToForm(form: HTMLFormElement, id: string, value: EligibilityAnswer | undefined) {
    const field = form.elements.namedItem(id);
    if (!field) return;
    if (field instanceof RadioNodeList) {
      // bool radios use yes/no; enum radios use the answer string itself.
      const target = value === true ? "yes" : value === false ? "no" : typeof value === "string" ? value : "";
      for (const el of Array.from(field)) {
        if (el instanceof HTMLInputElement) el.checked = el.value === target;
      }
      return;
    }
    if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) {
      field.value = value === undefined ? "" : String(value);
    }
  }

  const sensitivityItems = useMemo<SensitivityItem[]>(() => {
    if (!whatIfExpanded || !decision || !published || !activeAnswers || !activeAsOf) return [];
    if (typeof window === "undefined" || typeof window.kenriEvaluate !== "function") return [];
    try {
      return analyzeWhatIfSensitivity({
        rulepack: published.rulepack as SensitivityRulepack,
        questions: check.questions,
        answers: activeAnswers,
        baselineDecision: decision,
        asOf: activeAsOf,
        evaluate: window.kenriEvaluate,
        includeCurves: true,
      });
    } catch {
      return [];
    }
  }, [whatIfExpanded, decision, published, activeAnswers, activeAsOf, check.questions]);

  function applyHypotheticalValue(inputId: string, value: EligibilityAnswer) {
    const form = formRef.current;
    const today = localDate();
    if (!form || !published || typeof window.kenriEvaluate !== "function" || today > published.review_due) {
      setWhatIfError(true);
      return;
    }
    try {
      const currentAnswers = activeAnswers ?? originalAnswers ?? collectEligibilityAnswers(
        published.rulepack.inputs,
        (id) => new FormData(form).get(id),
        check.questions,
      );
      if (!originalAnswers) setOriginalAnswers(currentAnswers);
      const nextAnswers: Record<string, EligibilityAnswer> = {
        ...currentAnswers,
        [inputId]: value,
      };
      const result = evaluateWithWasm(published.rulepack, nextAnswers, today);
      if (!result || !Object.hasOwn(outcomeKeys, result.outcome)) {
        setWhatIfError(true);
        return;
      }
      applyAnswerToForm(form, inputId, value);
      setAnswered([...new FormData(form).values()].filter(Boolean).length);
      setHypotheticalActive(true);
      setTimelineOpen(false);
      setActiveAnswers(nextAnswers);
      setActiveAsOf(today);
      setDecision(result);
      setWhatIfError(false);
    } catch {
      setWhatIfError(true);
    }
  }

  function tryWhatIfValue(item: SensitivityItem) {
    applyHypotheticalValue(item.inputId, item.suggestedValue);
  }

  function resetToOriginalAnswers() {
    const form = formRef.current;
    const today = localDate();
    if (!form || !published || !originalAnswers) return;
    for (const { id } of published.rulepack.inputs) {
      applyAnswerToForm(form, id, originalAnswers[id]);
    }
    setAnswered([...new FormData(form).values()].filter(Boolean).length);
    setHypotheticalActive(false);
    setTimelineOpen(false);
    setWhatIfError(false);
    const result = evaluateWithWasm(published.rulepack, originalAnswers, today);
    if (result && Object.hasOwn(outcomeKeys, result.outcome)) {
      setActiveAnswers(originalAnswers);
      setActiveAsOf(today);
      setDecision(result);
    }
  }

  function updateAnswers(event: FormEvent<HTMLFormElement>) {
    clearResult();
    setOriginalAnswers(null);
    setAnswered([...new FormData(event.currentTarget).values()].filter(Boolean).length);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearResult();

    const today = localDate();
    if (!published || !window.kenriEvaluate || today > published.review_due) {
      setEvaluationError(true);
      return;
    }

    const form = new FormData(event.currentTarget);

    try {
      const answers = collectEligibilityAnswers(
        published.rulepack.inputs,
        (id) => form.get(id),
        check.questions,
      );
      const result = evaluateWithWasm(published.rulepack, answers, today);
      if (!result || !Object.hasOwn(outcomeKeys, result.outcome)) throw new Error("Invalid outcome");
      setOriginalAnswers(answers);
      setActiveAnswers(answers);
      setActiveAsOf(today);
      setHypotheticalActive(false);
      setDecision(result);
    } catch {
      setEvaluationError(true);
    }
  }

  return (
    <div>
      <form ref={formRef} className="panel checker" onSubmit={submit} onChange={updateAnswers} onReset={() => { clearResult(); setAnswered(0); setPrefilledIds([]); setOriginalAnswers(null); }}>
        <header className="checker-header">
          <div>
            <h2>{t("checker.heading")}</h2>
            <p className="muted"><Icon name="shield" /> {t("checker.privacy_note")}</p>
          </div>
          {published?.rulepack.status === "draft" && <span className="tag">{t("checker.draft_badge")}</span>}
        </header>
        {published && !expired && prefilledIds.length > 0 && (
          <div className="checker-message" role="status">
            <p>Some answers were pre-filled from your screener in this tab.</p>
            <button type="button" className="secondary" onClick={clearPrefilledAnswers}>
              Clear pre-filled answers
            </button>
          </div>
        )}
        {published && !expired && (
          <div className="completion">
            <label htmlFor={progressId}>{answered} {t("checker.answered_of")} {supportedInputCount} {t("checker.answered_suffix")}</label>
            <progress id={progressId} max={supportedInputCount} value={answered} />
          </div>
        )}
        <fieldset className="question-list" disabled={!published || expired}>
          {published?.rulepack.inputs.map(({ id, type, currency, values }) => {
            const question = check.questions[id];
            if (!question) return null;
            const hintId = question.hint ? `${idPrefix}-hint-${id}` : undefined;
            if (type === "int" || type === "money") return (
              <label className="question numeric-question" key={id}>
                {question.label}{type === "money" ? (currency ? ` (${currency}, ${t("checker.whole_units")})` : ` (${t("checker.whole_units")})`) : ""}
                {question.hint && <small id={hintId}>{question.hint}</small>}
                <input name={id} type="number" min={question.min} max={question.max} step="1" inputMode="numeric" autoComplete="off" aria-describedby={hintId} placeholder={type === "money" ? t("checker.enter_amount") : t("checker.enter_number")} />
              </label>
            );
            if (type === "date") return (
              <label className="question numeric-question" key={id}>
                {question.label}
                {question.hint && <small id={hintId}>{question.hint}</small>}
                <input name={id} type="date" autoComplete="off" aria-describedby={hintId} />
              </label>
            );
            if (type === "enum") {
              if (!values?.length) return null;
              const optionLabel = (value: string) => question.options?.[value] ?? value;
              if (enumControlKind(values) === "select") return (
                <label className="question" key={id}>
                  {question.label}
                  {question.hint && <small id={hintId}>{question.hint}</small>}
                  <select name={id} defaultValue="" aria-describedby={hintId}>
                    <option value="">{t("checker.not_sure")}</option>
                    {values.map((value) => <option key={value} value={value}>{optionLabel(value)}</option>)}
                  </select>
                </label>
              );
              return (
                <fieldset className="question" key={id} aria-describedby={hintId}>
                  <legend>{question.label}</legend>
                  {question.hint && <small id={hintId}>{question.hint}</small>}
                  <div className="answer-options">
                    {values.map((value) => (
                      <label key={value}><input type="radio" name={id} value={value} /><span>{optionLabel(value)}</span></label>
                    ))}
                    <label><input type="radio" name={id} value="" /><span>{t("checker.not_sure")}</span></label>
                  </div>
                </fieldset>
              );
            }
            if (type !== "bool") return null;
            return (
              <fieldset className="question" key={id} aria-describedby={hintId}>
                <legend>{question.label}</legend>
                {question.hint && <small id={hintId}>{question.hint}</small>}
                <div className="answer-options">
                  {[["yes", t("checker.yes")], ["no", t("checker.no")], ["", t("checker.not_sure")]].map(([value, label]) => (
                    <label key={value || "unknown"}><input type="radio" name={id} value={value} /><span>{label}</span></label>
                  ))}
                </div>
              </fieldset>
            );
          })}
          <p className="form-hint">{t("checker.optional_hint")}</p>
          <div className="actions">
            <button className="primary" type="submit">{t("checker.submit")} <Icon name="arrow" /></button>
            <button className="secondary" type="reset">{t("checker.clear")}</button>
          </div>
        </fieldset>
        {loadError && <div className="checker-message" role="alert" aria-atomic="true"><p>{t("checker.load_error")}</p><button type="button" className="secondary" onClick={() => { setLoadError(false); setAttempt((value) => value + 1); }}>{t("checker.retry")}</button></div>}
        {expired && <p className="checker-message" role="status" aria-live="polite">{t("checker.expired")}</p>}
        {!published && !loadError && <p className="checker-message" role="status" aria-live="polite">{t("checker.loading")}</p>}
        {evaluationError && <p className="checker-message" role="alert" aria-atomic="true">{t("checker.eval_error")}</p>}
      </form>

      <VaultPanel
        key={check.id}
        formRef={formRef}
        checkId={`${vaultId ?? program}:${check.id}`}
        programTitle={programTitle}
        inputIds={published?.rulepack.inputs.map(({ id }) => id) ?? []}
        ready={Boolean(published) && !expired}
        onRestore={(count) => { clearResult(); setAnswered(count); }}
      />

      <section aria-live="polite" aria-atomic="true">
        {decision && (
          <div className="panel result" data-outcome={decision.outcome}>
            <p className="eyebrow">{hypotheticalActive ? t("checker.hypothetical_eyebrow") : t("checker.result_eyebrow")}</p>
            <h2 ref={resultHeading} tabIndex={-1}>{t(outcomeKeys[decision.outcome])}</h2>
            {hypotheticalActive && (
              <p className="checker-message" role="status">
                {t("checker.hypothetical_notice")}
                {" "}<button type="button" className="secondary" onClick={resetToOriginalAnswers}>{t("what_if.reset")}</button>
              </p>
            )}
            {decision.criteria?.length > 0 && (
              <ul className="criteria">
                {decision.criteria.map((item) => <li key={item.id}><strong>{t(resultLabelKeys[item.result])}</strong>{check.criteria[item.id] ?? item.id}</li>)}
              </ul>
            )}
            {decision.missing_inputs?.length > 0 && (
              <div className="missing-answers"><h3>{t("checker.missing_heading")}</h3><ul>{decision.missing_inputs.map((id) => <li key={id}>{check.questions[id]?.label ?? id}</li>)}</ul></div>
            )}
            <p>{t("checker.final_decision_note")}</p>
            <p className="source-date">{t("checker.rule_label")} {decision.version} · {decision.status} · {displayDate(decision.as_of, locale)}</p>
          </div>
        )}
      </section>
      {decision && (
        <ResultExplanation
          intro={`${hypotheticalActive ? t("checker.hypothetical_eyebrow") : t("checker.result_eyebrow")}. ${t(outcomeKeys[decision.outcome])}.`}
          reasons={explainDecision(decision, check, t)}
          closing={t("checker.final_decision_note")}
        />
      )}
      {decision && published && activeAnswers && (
        <EligibilityTimeline
          program={{ id: vaultId ?? program, slug: program, title: programTitle ?? program, source: programSource }}
          rulepack={published.rulepack}
          answers={activeAnswers}
          asOf={activeAsOf}
          reviewDue={published.review_due}
          hypothetical={hypotheticalActive}
          open={timelineOpen}
          onToggle={() => setTimelineOpen((open) => !open)}
        />
      )}
      {decision && (
        <section className="panel" aria-labelledby="what-if-heading">
          <header className="checker-header">
            <div>
              <h3 id="what-if-heading">{t("what_if.heading")}</h3>
              <p className="muted">{t("what_if.subtitle")}</p>
            </div>
            <div className="actions">
              {hypotheticalActive && (
                <button type="button" className="secondary" onClick={resetToOriginalAnswers}>
                  {t("what_if.reset")}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                aria-expanded={whatIfExpanded}
                aria-controls="what-if-explorer-body"
                onClick={() => setWhatIfExpanded((expanded) => !expanded)}
              >
                {whatIfExpanded ? t("what_if.hide") : t("what_if.show")}
              </button>
            </div>
          </header>
          {whatIfExpanded && (
            <div id="what-if-explorer-body">
              {whatIfError && <p className="checker-message" role="alert">{t("what_if.error")}</p>}
              {!whatIfError && sensitivityItems.length === 0 && (
                <p className="muted">{t("what_if.empty")}</p>
              )}
              {sensitivityItems.length > 0 && (
                <ul className="criteria" aria-label={t("what_if.heading")}>
                  {sensitivityItems.map((item) => (
                    <li key={item.inputId}>
                      <strong>{item.changesOutcome ? t("what_if.changes_outcome") : t("what_if.no_outcome_change")}</strong>
                      <div>
                        <p>{item.label}</p>
                        <p className="muted">
                          {t("what_if.current")}: {formatSensitivityValue(item.currentValue, item.type, item.currency)}
                          {" · "}{t("what_if.if_changed_to")}: {formatSensitivityValue(item.suggestedValue, item.type, item.currency)}
                          {item.thresholdHint ? ` · ${item.thresholdHint}` : ""}
                        </p>
                        <p className="muted">
                          {t("what_if.result_if_changed")}: {t(outcomeKeys[item.counterfactualOutcome])}
                        </p>
                        {item.curve && (
                          <CliffEffectCurve
                            curve={item.curve}
                            currency={item.currency}
                            currentValue={item.currentValue}
                            outcomeLabel={(outcome) => t(outcomeKeys[outcome])}
                            onSelectValue={(value) => applyHypotheticalValue(item.inputId, value)}
                          />
                        )}
                      </div>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => tryWhatIfValue(item)}
                        aria-label={`${t("what_if.try_value")} ${formatSensitivityValue(item.suggestedValue, item.type, item.currency)} (${item.label})`}
                      >
                        {t("what_if.try_value")}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}
      <EligibilityReceiptPanel key={decision ? `${decision.scheme_id}:${decision.decision_digest}` : "no-decision"} decision={decision} />
    </div>
  );
}
