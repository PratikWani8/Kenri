import type { WasmDecision } from "./wasm-engine";

export interface ExplanationLabels {
  criteria: Record<string, string | undefined>;
  questions: Record<string, { label: string } | undefined>;
}

function readable(id: string): string {
  return id.replace(/[_-]+/g, " ");
}

/**
 * Explain an engine decision in plain sentences. The text comes only from the
 * decision, the published labels and fixed translations, so the same decision
 * always reads the same way. Answer values are never included.
 */
export function explainDecision(
  decision: Pick<WasmDecision, "outcome" | "criteria" | "missing_inputs">,
  labels: ExplanationLabels,
  t: (key: string) => string,
): string[] {
  // A replacer function keeps "$&" and similar in a label literal.
  const fill = (key: string, item: string) => t(key).replace("{item}", () => item);
  const criterion = (id: string) => labels.criteria[id] ?? readable(id);
  const criteria = decision.criteria ?? [];

  switch (decision.outcome) {
    case "not_in_force":
      return [t("why.not_in_force")];
    case "ineligible":
      return criteria.flatMap(({ id, kind, result }) => {
        if (kind === "exclude") return result === 1 ? [fill("why.exclusion_applies", criterion(id))] : [];
        return result === 0 ? [fill("why.require_not_met", criterion(id))] : [];
      });
    case "needs_info":
      return (decision.missing_inputs ?? []).map((id) =>
        fill("why.answer_needed", labels.questions[id]?.label ?? readable(id)));
    case "eligible":
      return criteria.length > 0 ? [t("why.all_satisfied")] : [];
  }
}

/**
 * Pick a voice that runs on this device. Browsers may also list network voices
 * (localService false) that send the text to a remote server; those are never
 * used, because the explanation reflects the person's answers.
 */
export function pickLocalVoice<V extends Pick<SpeechSynthesisVoice, "lang" | "localService" | "default">>(
  voices: readonly V[],
  locale: string,
): V | undefined {
  const base = locale.toLowerCase();
  const matches = voices.filter((voice) =>
    voice.localService === true && voice.lang.toLowerCase().split(/[-_]/)[0] === base);
  return matches.find((voice) => voice.default) ?? matches[0];
}
