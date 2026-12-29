export type EligibilityInputType = "bool" | "int" | "money" | "date" | "enum";

export interface EligibilityInput {
  id: string;
  type: EligibilityInputType;
  currency?: string;
  /** Allowed answers for an `enum` input, in rulepack order. */
  values?: string[];
}

/** Enum inputs with this many options or fewer render as a radio group; more use a select. */
export const ENUM_RADIO_MAX_OPTIONS = 4;

export function enumControlKind(values: readonly string[]): "radio" | "select" {
  return values.length <= ENUM_RADIO_MAX_OPTIONS ? "radio" : "select";
}

export type EligibilityAnswer = boolean | number | string;

export interface EligibilityQuestionBounds {
  min?: number;
  max?: number;
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * True only for a real calendar date in YYYY-MM-DD form, which is the
 * format the Go WASM engine expects for `date` inputs. A plain regex
 * would happily accept 2026-02-31, so the day is checked against the
 * actual length of the month (including leap years).
 */
export function isValidEligibilityDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;

  const daysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1];
  return day <= daysInMonth;
}

/**
 * Turn raw form values into the typed answers object handed to
 * `window.kenriEvaluate`:
 * - bool  -> boolean ("yes" / "no"; anything else counts as unanswered)
 * - int   -> safe integer
 * - money -> safe integer in whole currency units, matching how
 *            rulepack money parameters are written (no silent
 *            truncation of a decimal amount)
 * - date  -> "YYYY-MM-DD" string, validated as a real calendar date
 * - enum  -> one of the input's `values`, passed through as a string
 *
 * Blank answers are omitted so the engine can report them as missing.
 * A present-but-invalid numeric or date answer throws instead of being
 * quietly dropped, so the caller can ask the person to fix it rather
 * than evaluating a different answer than the one they typed.
 */
export function collectEligibilityAnswers(
  inputs: readonly EligibilityInput[],
  getValue: (id: string) => unknown,
  questions: Record<string, EligibilityQuestionBounds | undefined> = {},
): Record<string, EligibilityAnswer> {
  const answers: Record<string, EligibilityAnswer> = {};

  for (const { id, type, values } of inputs) {
    const value = getValue(id);
    if (typeof value !== "string" || !value.trim()) continue;
    const trimmed = value.trim();

    if (type === "bool") {
      if (trimmed === "yes") answers[id] = true;
      else if (trimmed === "no") answers[id] = false;
      continue;
    }

    if (type === "date") {
      if (!isValidEligibilityDate(trimmed)) {
        throw new Error(`Please enter a valid date for ${id}.`);
      }
      answers[id] = trimmed;
      continue;
    }

    if (type === "enum") {
      if (!values?.includes(trimmed)) {
        throw new Error(`Please choose one of the listed options for ${id}.`);
      }
      answers[id] = trimmed;
      continue;
    }

    if (type === "int" || type === "money") {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error(
          type === "money"
            ? `Please enter a whole amount for ${id}.`
            : `Please enter a whole number for ${id}.`,
        );
      }
      const { min, max } = questions[id] ?? {};
      if (min !== undefined && parsed < min) {
        throw new Error(`Answer for ${id} is below the permitted range.`);
      }
      if (max !== undefined && parsed > max) {
        throw new Error(`Answer for ${id} is above the permitted range.`);
      }
      answers[id] = parsed;
      continue;
    }

    throw new Error(`Unsupported input type: ${type}`);
  }

  return answers;
}
