export const outcomeLabels = Object.freeze({
  eligible: "Your answers meet the conditions checked here",

  ineligible:
    "Your answers fall outside the conditions checked here",

  needs_info: "More information would help",

  not_in_force:
    "This rule version does not cover today's date",
});

export const resultLabels = Object.freeze([
  "Condition not met",
  "Condition met",
  "Unknown",
]);

export function localDate(date = new Date()) {
  return [
    date.getFullYear(),
    date.getMonth() + 1,
    date.getDate(),
  ]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}

function isListInputType(type) {
  return (
    type === "list" ||
    (typeof type === "string" && /^list<.+>$/.test(type))
  );
}

function isSupportedInputType(type) {
  return (
    ["bool", "int", "decimal", "date", "money", "enum", "string", "text"].includes(type) ||
    isListInputType(type)
  );
}

function isRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

export function validateConfig(config) {
  if (!isRecord(config)) {
    throw new Error("Invalid widget configuration.");
  }

  const { rulepack_spec, questions_spec } = config;

  if (!isRecord(rulepack_spec)) {
    throw new Error("Missing rulepack specification.");
  }

  if (
    typeof rulepack_spec.id !== "string" ||
    !rulepack_spec.id.trim()
  ) {
    throw new Error("Invalid rulepack ID.");
  }

  if (!Array.isArray(rulepack_spec.inputs)) {
    throw new Error("Invalid rulepack inputs.");
  }

  if (!isRecord(questions_spec)) {
    throw new Error("Missing questions specification.");
  }

  const seen = new Set();

  for (const input of rulepack_spec.inputs) {
    if (
      !isRecord(input) ||
      typeof input.id !== "string" ||
      !input.id.trim()
    ) {
      throw new Error("Invalid input identifier.");
    }

    if (seen.has(input.id)) {
      throw new Error("Duplicate input identifier.");
    }

    seen.add(input.id);

    if (!isSupportedInputType(input.type)) {
      throw new Error(
        `Unsupported input type: ${input.type}`,
      );
    }

    if (input.type === "enum" && input.values !== undefined) {
      if (
        !Array.isArray(input.values) ||
        input.values.length === 0 ||
        input.values.some((v) => typeof v !== "string" || !v)
      ) {
        throw new Error("Invalid enum values.");
      }
    }

    if (!Object.hasOwn(questions_spec, input.id)) {
      throw new Error("Missing question definition.");
    }

    const question = questions_spec[input.id];

    if (
      !isRecord(question) ||
      typeof question.label !== "string" ||
      !question.label.trim()
    ) {
      throw new Error("Invalid question label.");
    }

    if (
      question.hint !== undefined &&
      typeof question.hint !== "string"
    ) {
      throw new Error("Invalid question hint.");
    }

    for (const bound of ["min", "max"]) {
      const validBound =
        input.type === "decimal"
          ? typeof question[bound] === "number" && Number.isFinite(question[bound])
          : Number.isSafeInteger(question[bound]);
      if (question[bound] !== undefined && !validBound) {
        throw new Error("Invalid numeric question bound.");
      }
    }

    if (
      question.min !== undefined &&
      question.max !== undefined &&
      question.min > question.max
    ) {
      throw new Error("Invalid question range.");
    }
  }
getReviewDeadline(
  rulepack_spec,
  config.review_due,
);
  return config;
}

export function getReviewDeadline(rulepack, reviewDue) {
  const deadline =
    reviewDue ??
    rulepack.provenance?.review_by ??
    rulepack.review_by ??
    rulepack.review_due;

  if (deadline === undefined || deadline === null) {
    throw new Error("Missing review deadline.");
  }

  if (!isValidDate(deadline)) {
    throw new Error("Invalid review deadline.");
  }

  return deadline;
}

export function isExpired(
  rulepack,
  today = localDate(),
  reviewDue,
) {
  return today > getReviewDeadline(
    rulepack,
    reviewDue,
  );
}
export function isValidDate(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}
const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW",
  "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
]);

const THREE_DECIMAL_CURRENCIES = new Set([
  "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND",
]);

export function getCurrencyDecimals(currency) {
  if (typeof currency !== "string") {
    return null;
  }
  const code = currency.trim().toUpperCase();
  if (!code) {
    return null;
  }
  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return 0;
  }
  if (THREE_DECIMAL_CURRENCIES.has(code)) {
    return 3;
  }
  return 2;
}

export function parseMoneyToMinorUnits(value, currency) {
  if (typeof value !== "string") {
    throw new Error("Please enter a valid monetary amount.");
  }
  const trimmed = value.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new Error("Please enter a valid whole number.");
  }

  const decimals = getCurrencyDecimals(currency);
  const negative = trimmed.startsWith("-");
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [whole, frac = ""] = unsigned.split(".");

  // Without an explicit currency, keep strict whole-number semantics.
  if (decimals === null || decimals === 0) {
    if (frac.length > 0) {
      throw new Error("Please enter a valid whole number.");
    }
    const number = Number(trimmed);
    if (!Number.isSafeInteger(number)) {
      throw new Error("Please enter a valid whole number.");
    }
    return number === 0 ? 0 : number;
  }

  if (frac.length > decimals) {
    throw new Error(
      `Please enter at most ${decimals} decimal places for ${currency.trim().toUpperCase()}.`,
    );
  }

  const scaledDigits = `${whole}${frac.padEnd(decimals, "0")}`;
  const scaled = Number(negative ? `-${scaledDigits}` : scaledDigits);
  if (!Number.isSafeInteger(scaled)) {
    throw new Error("Please enter a valid whole number.");
  }
  return scaled === 0 ? 0 : scaled;
}

// Number() alone accepts "0x10", "1e3", "12.0" and "Infinity"; an int answer
// must be plain optional-minus digits. Returns NaN for anything else so the
// caller reports "valid whole number".
export function parseWholeNumber(value) {
  if (typeof value !== "string") return Number.NaN;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return Number.NaN;
  const number = Number(trimmed);
  return number === 0 ? 0 : number;
}

// Matches collectAnswers, which skips blank and whitespace-only values.
export function countAnswered(inputs, formData) {
  return inputs.filter(({ id }) => {
    const value = formData.get(id);
    return typeof value === "string" && value.trim() !== "";
  }).length;
}

export function normalizeDateInput(value) {
  if (typeof value !== "string") {
    throw new Error("Please enter a valid date.");
  }
  const trimmed = value.trim();
  if (!isValidDate(trimmed)) {
    throw new Error("Please enter a valid date.");
  }
  return trimmed;
}

export function collectAnswers(config, formData) {
  const answers = Object.create(null);

  for (const input of config.rulepack_spec.inputs) {
    if (isListInputType(input.type)) {
      const allValues =
        typeof formData.getAll === "function"
          ? formData
              .getAll(input.id)
              .filter((entry) => typeof entry === "string" && entry.trim() !== "")
              .map((entry) => entry.trim())
          : [];
      const single = formData.get(input.id);

      if (allValues.length > 1) {
        answers[input.id] = allValues;
        continue;
      }

      const raw = allValues[0] ?? (typeof single === "string" ? single.trim() : "");
      if (!raw) {
        continue;
      }

      if (raw.startsWith("[")) {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error("Please enter a valid list.");
        }
        if (!Array.isArray(parsed)) {
          throw new Error("Please enter a valid list.");
        }
        answers[input.id] = parsed;
      } else {
        answers[input.id] = raw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
      }
      continue;
    }

    const value = formData.get(input.id);

    if (typeof value !== "string" || value.trim() === "") {
      continue;
    }

    // Boolean inputs
    if (input.type === "bool") {
      if (value === "yes") {
        answers[input.id] = true;
      } else if (value === "no") {
        answers[input.id] = false;
      }

      continue;
    }

    // Date inputs
    if (input.type === "date") {
      answers[input.id] = normalizeDateInput(value);
      continue;
    }

    // Enum inputs
    if (input.type === "enum") {
      const trimmed = value.trim();
      if (Array.isArray(input.values) && input.values.length > 0 && !input.values.includes(trimmed)) {
        throw new Error("Please select a valid option.");
      }
      answers[input.id] = trimmed;
      continue;
    }

    // String / text inputs
    if (input.type === "string" || input.type === "text") {
      answers[input.id] = value.trim();
      continue;
    }

    // Decimal numeric inputs
    if (input.type === "decimal") {
      const question = config.questions_spec[input.id];
      const trimmed = value.trim();
      const number = Number(trimmed);
      if (!/^-?\d+(?:\.\d+)?$/.test(trimmed) || !Number.isFinite(number)) {
        throw new Error("Please enter a valid number.");
      }
      if (question?.min !== undefined && number < question.min) {
        throw new Error("Answer is below the permitted range.");
      }
      if (question?.max !== undefined && number > question.max) {
        throw new Error("Answer is above the permitted range.");
      }
      answers[input.id] = number;
      continue;
    }

    // Integer and monetary inputs
    if (input.type === "int" || input.type === "money") {
      const question = config.questions_spec[input.id];
      const number =
        input.type === "money"
          ? parseMoneyToMinorUnits(value, input.currency)
          : parseWholeNumber(value);

      if (!Number.isSafeInteger(number)) {
        throw new Error(
          "Please enter a valid whole number.",
        );
      }

      if (
        question.min !== undefined &&
        number < question.min
      ) {
        throw new Error(
          "Answer is below the permitted range.",
        );
      }

      if (
        question.max !== undefined &&
        number > question.max
      ) {
        throw new Error(
          "Answer is above the permitted range.",
        );
      }

      answers[input.id] = number;
      continue;
    }

    throw new Error(
      `Unsupported input type: ${input.type}`,
    );
  }

  return answers;
}

export function evaluateLocal(
  config,
  answers,
  evaluator,
  today = localDate(),
) {
  validateConfig(config);

  if (typeof evaluator !== "function") {
    throw new Error("Eligibility engine is unavailable.");
  }

if (
  isExpired(
    config.rulepack_spec,
    today,
    config.review_due,
  )
) {
  throw new Error("This rulepack is due for review.");
}

  const rawResult = evaluator(
    JSON.stringify(config.rulepack_spec),
    JSON.stringify(answers),
    today,
  );

  const decision = JSON.parse(rawResult);

  if (
    !isRecord(decision) ||
    !Object.hasOwn(outcomeLabels, decision.outcome)
  ) {
    throw new Error("Invalid eligibility decision.");
  }

  if (
    !Array.isArray(decision.criteria) ||
    !decision.criteria.every(
      (criterion) =>
        isRecord(criterion) &&
        typeof criterion.id === "string" &&
        [0, 1, 2].includes(criterion.result),
    )
  ) {
    throw new Error("Invalid eligibility criteria.");
  }

  if (
    decision.missing_inputs != null &&
    (
      !Array.isArray(decision.missing_inputs) ||
      !decision.missing_inputs.every(
        (id) => typeof id === "string",
      )
    )
  ) {
    throw new Error("Invalid missing inputs.");
  }

  return decision;
}