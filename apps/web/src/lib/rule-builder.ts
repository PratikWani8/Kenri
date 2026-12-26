export type RuleType = "bool" | "int" | "money" | "date";
export type RuleOperator = ">=" | "<=" | ">" | "<" | "==";
export type RuleKind = "require" | "exclude" | "verify";

export interface RuleDates {
  effectiveFrom: string;
  effectiveTo?: string;
  reviewBy: string;
}

export interface CriteriaRule {
  id: string;
  label: string;
  type: RuleType;
  minAgeOrVal: number;
  expectedBool: boolean;
  operator?: RuleOperator;
  kind?: RuleKind;
  min?: number;
  max?: number;
  currency?: string;
  dateValue?: string;
}

export interface HydratedRules {
  slug: string;
  rules: CriteriaRule[];
  dates: RuleDates;
  errors: string[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;
const QUOTED_DATE_RE = /^["'](\d{4}-\d{2}-\d{2})["']$/;

export function validateRuleDates(dates: RuleDates): string[] {
  const errors: string[] = [];
  if (!ISO_DATE_RE.test(dates.effectiveFrom)) {
    errors.push("Effective from date must be in YYYY-MM-DD format.");
  }
  if (dates.effectiveTo && !ISO_DATE_RE.test(dates.effectiveTo)) {
    errors.push("Effective to date must be in YYYY-MM-DD format.");
  }
  if (
    ISO_DATE_RE.test(dates.effectiveFrom) &&
    dates.effectiveTo &&
    ISO_DATE_RE.test(dates.effectiveTo) &&
    dates.effectiveTo < dates.effectiveFrom
  ) {
    errors.push("Effective to date cannot be earlier than effective from date.");
  }
  if (dates.reviewBy && !ISO_DATE_RE.test(dates.reviewBy)) {
    errors.push("Review by date must be in YYYY-MM-DD format.");
  }
  return errors;
}

export function validateRule(r: CriteriaRule): string[] {
  const errors: string[] = [];
  if (r.type === "money") {
    if (!Number.isFinite(r.minAgeOrVal)) {
      errors.push(`Rule "${r.id}": money amount must be a valid number.`);
    }
    const code = (r.currency ?? "").trim().toUpperCase();
    if (!CURRENCY_CODE_RE.test(code)) {
      errors.push(`Rule "${r.id}": currency must be a 3-letter ISO 4217 code (e.g. INR, USD, EUR).`);
    }
  } else if (r.type === "date" && (r.kind ?? "require") !== "verify") {
    if (!r.dateValue || !ISO_DATE_RE.test(r.dateValue)) {
      errors.push(`Rule "${r.id}": date value must be in YYYY-MM-DD format.`);
    }
  }
  return errors;
}

export function buildSpecsFromRules(slug: string, rules: CriteriaRule[], dates?: RuleDates) {
  if (rules.length === 0) return { questions_spec: {}, rulepack_spec: {} };
  const cleanSlug = (slug || "custom-scheme").toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const questions_spec: Record<string, { label: string; min?: number; max?: number; currency?: string }> = {};
  const inputs: Array<{ id: string; type: RuleType; currency?: string }> = [];
  const criteria: Array<{ id: string; description: string; kind: RuleKind; when?: string }> = [];
  const seenIds = new Set<string>();

  for (const r of rules) {
    const id = r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const qMeta: { label: string; min?: number; max?: number; currency?: string } = {
      label: r.label.trim() || id,
    };
    if (r.type === "int" || r.type === "money") {
      if (typeof r.min === "number" && Number.isFinite(r.min)) qMeta.min = r.min;
      if (typeof r.max === "number" && Number.isFinite(r.max)) qMeta.max = r.max;
    }
    const inputSpec: { id: string; type: RuleType; currency?: string } = { id, type: r.type };
    if (r.type === "money" && r.currency?.trim()) {
      const code = r.currency.trim().toUpperCase();
      qMeta.currency = code;
      inputSpec.currency = code;
    }
    questions_spec[id] = qMeta;
    inputs.push(inputSpec);

    const kind: RuleKind = r.kind ?? "require";
    const op: RuleOperator = r.operator ?? ">=";
    if (kind === "verify") {
      criteria.push({
        id: `verify_${id}`,
        description: r.label.trim() || id,
        kind: "verify",
      });
    } else {
      let when: string;
      if (r.type === "int" || r.type === "money") {
        when = `${id} ${op} ${r.minAgeOrVal}`;
      } else if (r.type === "date") {
        when = `${id} ${op} "${r.dateValue ?? ""}"`;
      } else {
        when = `${id} == ${r.expectedBool ? "true" : "false"}`;
      }
      criteria.push({
        id: `check_${id}`,
        description: r.label.trim() || id,
        kind,
        when,
      });
    }
  }

  const effective: { from: string; to?: string } = {
    from: dates?.effectiveFrom?.trim() || "",
  };
  if (dates?.effectiveTo?.trim()) {
    effective.to = dates.effectiveTo.trim();
  }

  const provenance: { review_by?: string } = {};
  if (dates?.reviewBy?.trim()) {
    provenance.review_by = dates.reviewBy.trim();
  }

  return {
    questions_spec,
    rulepack_spec: {
      id: `community.${cleanSlug}`,
      version: "0.1.0",
      status: "draft",
      effective,
      provenance,
      inputs,
      criteria,
    },
  };
}

export function hydrateRulesFromSpecs(
  questionsSpec: Record<string, { label?: string; min?: number; max?: number; currency?: string }> | null | undefined,
  rulepackSpec: {
    id?: string;
    effective?: { from?: string; to?: string | null };
    provenance?: { review_by?: string };
    inputs?: Array<{ id?: string; type?: string; currency?: string }>;
    criteria?: Array<{ id?: string; description?: string; kind?: string; when?: string }>;
  } | null | undefined,
): HydratedRules {
  const rawId = typeof rulepackSpec?.id === "string" ? rulepackSpec.id : "";
  const slug = rawId.startsWith("community.") ? rawId.slice("community.".length) : rawId || "custom-scheme";
  const dates: RuleDates = {
    effectiveFrom: typeof rulepackSpec?.effective?.from === "string" ? rulepackSpec.effective.from : "",
    effectiveTo: typeof rulepackSpec?.effective?.to === "string" ? rulepackSpec.effective.to : undefined,
    reviewBy: typeof rulepackSpec?.provenance?.review_by === "string" ? rulepackSpec.provenance.review_by : "",
  };

  const inputs = Array.isArray(rulepackSpec?.inputs) ? rulepackSpec.inputs : [];
  const criteria = Array.isArray(rulepackSpec?.criteria) ? rulepackSpec.criteria : [];
  const qSpec = questionsSpec && typeof questionsSpec === "object" ? questionsSpec : {};
  const errors: string[] = [];

  const rules: CriteriaRule[] = [];
  for (const inp of inputs) {
    if (!inp?.id) continue;
    const id = inp.id;
    const meta = qSpec[id];
    const rawType = inp.type;
    const type: RuleType =
      rawType === "int" || rawType === "money" || rawType === "date" || rawType === "bool" ? rawType : "bool";

    const crit = criteria.find(
      (c) => c.id === `check_${id}` || c.id === `verify_${id}` || (typeof c.when === "string" && c.when.startsWith(`${id} `)),
    );
    const kind: RuleKind =
      crit?.kind === "exclude" || crit?.kind === "verify" || crit?.kind === "require" ? crit.kind : "require";

    const rule: CriteriaRule = {
      id,
      label: meta?.label ?? crit?.description ?? id,
      type,
      minAgeOrVal: 0,
      expectedBool: true,
      operator: ">=",
      kind,
    };
    if (typeof meta?.min === "number" && Number.isFinite(meta.min)) rule.min = meta.min;
    if (typeof meta?.max === "number" && Number.isFinite(meta.max)) rule.max = meta.max;
    if (type === "money") {
      rule.currency = (inp.currency ?? meta?.currency ?? "").toUpperCase() || undefined;
    }

    if (kind !== "verify" && typeof crit?.when === "string" && crit.when.trim() !== "") {
      const expr = crit.when.trim();
      const match = expr.match(/^(\S+)\s*(>=|<=|>|<|==)\s*(.+)$/);
      if (!match || match[1] !== id) {
        errors.push(`Unsupported criterion expression for "${id}": ${expr}`);
        continue;
      }
      const op = match[2] as RuleOperator;
      const rhs = match[3].trim();
      if (type === "bool") {
        if (rhs !== "true" && rhs !== "false") {
          errors.push(`Unsupported boolean expression for "${id}": ${expr}`);
          continue;
        }
        rule.operator = op;
        rule.expectedBool = rhs === "true";
      } else if (type === "int" || type === "money") {
        if (!NUMERIC_LITERAL_RE.test(rhs) || !Number.isFinite(Number(rhs))) {
          errors.push(`Unsupported numeric expression for "${id}": ${expr}`);
          continue;
        }
        rule.operator = op;
        rule.minAgeOrVal = Number(rhs);
      } else if (type === "date") {
        const dateMatch = rhs.match(QUOTED_DATE_RE);
        if (!dateMatch) {
          errors.push(`Unsupported date expression for "${id}": ${expr}`);
          continue;
        }
        rule.operator = op;
        rule.dateValue = dateMatch[1];
      }
    }
    rules.push(rule);
  }

  return { slug, rules, dates, errors };
}
