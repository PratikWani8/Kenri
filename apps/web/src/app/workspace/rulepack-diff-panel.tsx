"use client";

import { useMemo, useRef, useState } from "react";
import {
  diffRulepacks,
  simulateRulepackImpact,
  type OutcomeTransitionKind,
  type RulepackImpactReport,
} from "../../lib/rulepack-diff";
import { ensureWasmEngine, type WasmDecision } from "../../lib/wasm-engine";
import { useI18n } from "../locale-provider";

const TRANSITION_SYMBOL: Record<OutcomeTransitionKind, string> = {
  eligible_to_ineligible: "−",
  ineligible_to_eligible: "+",
  needs_info_to_eligible: "+",
  eligible_to_needs_info: "−",
  other_change: "~",
  unchanged: "=",
};

function outcomeKey(outcome: WasmDecision["outcome"] | undefined): string | null {
  if (!outcome) return null;
  return `timeline.outcome_${outcome}`;
}

export function RulepackDiffPanel({
  activeRulepack,
  draftRulepack,
}: {
  activeRulepack: Record<string, unknown> | null;
  draftRulepack: Record<string, unknown> | null;
}) {
  const { t } = useI18n();
  const [reportState, setReportState] = useState<{ key: string; report: RulepackImpactReport } | null>(null);
  const [busy, setBusy] = useState(false);
  const [wasmError, setWasmError] = useState(false);
  const runSeqRef = useRef(0);

  const diffKey = useMemo(
    () => JSON.stringify([activeRulepack ?? null, draftRulepack ?? null]),
    [activeRulepack, draftRulepack],
  );
  const report = reportState?.key === diffKey ? reportState.report : null;

  const structuralDiff = useMemo(
    () => diffRulepacks(activeRulepack, draftRulepack),
    [activeRulepack, draftRulepack],
  );

  if (!activeRulepack && !draftRulepack) return null;

  async function runSimulation() {
    const seq = ++runSeqRef.current;
    const key = diffKey;
    setBusy(true);
    setWasmError(false);
    try {
      const ready = await ensureWasmEngine();
      if (seq !== runSeqRef.current) return;
      if (!ready) {
        setWasmError(true);
        setReportState(null);
        return;
      }
      const nextReport = simulateRulepackImpact(activeRulepack, draftRulepack);
      if (seq !== runSeqRef.current) return;
      setReportState({ key, report: nextReport });
    } finally {
      if (seq === runSeqRef.current) {
        setBusy(false);
      }
    }
  }

  function formatOutcome(outcome: WasmDecision["outcome"] | undefined): string {
    const key = outcomeKey(outcome);
    return key ? t(key) : t("diff.none");
  }

  return (
    <section className="panel workspace-actions" aria-labelledby="rulepack-diff-heading">
      <h3 id="rulepack-diff-heading">{t("diff.heading")}</h3>
      <p className="muted">{t("diff.description")}</p>

      <div className="actions">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void runSimulation()}
        >
          {busy ? t("diff.running") : t("diff.run_button")}
        </button>
      </div>

      {wasmError && (
        <p className="checker-message" role="alert">
          {t("diff.wasm_error")}
        </p>
      )}

      <div className="checker-message">
        <h4>
          {t("diff.structural_heading")} ({structuralDiff.totalChanges})
        </h4>
        <div className="actions">
          <span className="tag">{t("diff.added_label")}: {structuralDiff.addedCount}</span>
          <span className="tag">{t("diff.removed_label")}: {structuralDiff.removedCount}</span>
          <span className="tag">{t("diff.modified_label")}: {structuralDiff.modifiedCount}</span>
        </div>
        {structuralDiff.totalChanges === 0 ? (
          <p className="muted">{t("diff.no_changes")}</p>
        ) : (
          <ul>
            {structuralDiff.items.map((entry) => (
              <li key={`${entry.section}-${entry.id}-${entry.kind}`}>
                <span className="tag">
                  {entry.kind === "added"
                    ? t("diff.added_label")
                    : entry.kind === "removed"
                      ? t("diff.removed_label")
                      : t("diff.modified_label")}
                </span>{" "}
                <strong>{entry.section}.{entry.id}</strong>
                {entry.changedFields.length > 0 && ` (${entry.changedFields.join(", ")})`}
              </li>
            ))}
          </ul>
        )}
      </div>

      {report && (
        <div className="checker-message" role="status" aria-live="polite">
          <h4>{t("diff.impact_heading")}</h4>
          <div className="actions">
            <span className="tag">{t("diff.summary_e_to_i")}: {report.summary.eligibleToIneligible}</span>
            <span className="tag">{t("diff.summary_i_to_e")}: {report.summary.ineligibleToEligible}</span>
            <span className="tag">{t("diff.summary_n_to_e")}: {report.summary.needsInfoToEligible}</span>
            <span className="tag">{t("diff.summary_e_to_n")}: {report.summary.eligibleToNeedsInfo}</span>
            <span className="tag">{t("diff.summary_other")}: {report.summary.otherChanged}</span>
            <span className="tag">{t("diff.summary_unchanged")}: {report.summary.unchanged}</span>
            {report.summary.errors > 0 && (
              <span className="tag">{t("diff.summary_errors")}: {report.summary.errors}</span>
            )}
          </div>

          {report.errors.length > 0 && (
            <div role="alert">
              <h5>{t("diff.errors_heading")}</h5>
              <ul>
                {report.errors.map((err, idx) => (
                  <li key={`${err.side}-${err.category}-${idx}`}>
                    <strong>[{err.side} / {err.category}]</strong>
                    {err.criterionId ? ` (${err.criterionId})` : ""}: {err.message} — {err.context}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {report.rows.length === 0 ? (
            <p className="muted">{t("diff.empty_personas")}</p>
          ) : (
            <div>
              {report.rows.map((row) => (
                <details key={row.persona.id}>
                  <summary>
                    <span className="tag">{TRANSITION_SYMBOL[row.transition]}</span>{" "}
                    <strong>{row.persona.labelKey ? t(row.persona.labelKey) : row.persona.label}</strong>{" "}
                    <span className="muted">
                      ({row.persona.source === "test_case" ? t("diff.source_test") : t("diff.source_synthetic")})
                    </span>{" "}
                    — {formatOutcome(row.activeOutcome)} → {formatOutcome(row.draftOutcome)}
                  </summary>
                  <div>
                    <p>
                      <strong>{t("diff.active_outcome")}:</strong> {formatOutcome(row.activeOutcome)} ·{" "}
                      <strong>{t("diff.draft_outcome")}:</strong> {formatOutcome(row.draftOutcome)}
                    </p>
                    <p>
                      <strong>{t("diff.changed_criteria")}:</strong>{" "}
                      {row.changedCriteriaIds.length > 0 ? row.changedCriteriaIds.join(", ") : t("diff.none")}
                    </p>
                    <p>
                      <strong>{t("diff.missing_inputs")}:</strong>{" "}
                      {row.draftMissingInputs.length > 0 ? row.draftMissingInputs.join(", ") : t("diff.none")}
                    </p>
                    {row.draftError && (
                      <p role="alert">
                        <strong>[{row.draftError.category}]</strong> {row.draftError.message} ({row.draftError.context})
                      </p>
                    )}
                  </div>
                </details>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
