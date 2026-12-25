# Rulepack authoring guide

A rulepack turns a small, clearly scoped part of a scheme's published guidance into reproducible decisions. A reviewer should be able to trace an outcome from an input and criterion back to the authority's wording.

Start with the [TV Licensing draft](../rulepacks/uk/tv-licensing/over-75/0.1.0.yaml) for a real source or the [merit scholarship fixture](../rulepacks/in/example/merit-scholarship/0.2.0.yaml) for a synthetic example. The [DSL reference](../spec/dsl.md) describes the fields and outcomes.

## 1. Establish scope and source evidence

Identify the scheme and issuing authority. Record jurisdiction, source URL, exact section or clause, retrieval date and the dates the rules cover. Note groups and special cases outside the check. Record ambiguity as a review question and link evidence allowed by the source's reuse terms.

Separate the authority's effective policy dates from the project's review date. The latter determines when the published portal needs a source recheck. Treat any age, threshold or date quoted from a summary page as a claim to verify against the relevant official guidance.

## 2. Lay out the scheme directory

```text
rulepacks/<jurisdiction>/<category>/<slug>/
  scheme.yaml     catalog name, authority, categories and official links
  OWNERS          named jurisdiction reviewers
  0.1.0.yaml      versioned criteria and synthetic regression cases
```

The command `go run ./tools/scheme-scaffold <jurisdiction> <slug>` generates catalog and ownership stubs plus a starter `0.1.0.yaml` in a draft directory. Use an unused path and replace generated placeholders with the official metadata, actual reviewer arrangements and real rules.

Pass `--authority`, `--official-url`, `--category`, `--language` or `--owner` to fill in that metadata up front:

```sh
go run ./tools/scheme-scaffold --authority "HM Revenue & Customs" --category savings --owner @your-handle uk help-to-save
```

The generated `effective.from` and `retrieved` dates are today's UTC date, and `review_due` is one year later. When you replace `effective.from` with the policy's actual start date, move the dates that depend on it too:

- Set the starter parameter's `from` and the `as_of` of the `eligible` and `ineligible` tests to the new start date.
- Set the `as_of` of the `not_in_force` test to the day before it.

Then rerun `go run ./tools/rulepack-test --mutate ./rulepacks`; `rulepack-lint` does not catch mismatched test dates.

Reuse the scheme ID across versions. Keep each published effective interval distinct. For an amendment, record whether the change corrects an earlier interpretation or reflects a different rule on a new date.

## 3. Model the conditions

| Field | Authoring guidance |
| --- | --- |
| `inputs` | Declare stable identifiers, a type and relevant classification. Collect the smallest fact that can answer the rule. |
| `parameters` | Put constants that can change, such as thresholds, in dated values with source references. Use minor units for money and record the currency. |
| `criteria` | Give each rule a stable ID, a kind and a source clause. Use `require` for conditions that must hold and `exclude` for disqualifying conditions. |
| `verify` criteria | Reserve these for questions or documents the authority checks separately. The evaluator reports them without using them to decide eligibility. |
| `tests` | Include a date and synthetic answers for each case. Omit a field entirely to exercise an unknown answer. |

Write block-style YAML matching the examples. The repository loader supports a constrained YAML subset. The [schema](../spec/rulepack.schema.json) describes a broader structure than the loader enforces, so run the CLI checks on the exact file to be published.

## 4. Test outcomes and boundaries

Write cases on both sides of each changed boundary. The TV Licensing rule tests ages 74 and 75 to pin the age threshold. Include missing answers, a decisive failure with another fact unknown where applicable, and a date before or after the version's effective interval.

```sh
go run ./tools/rulepack-lint ./rulepacks
go run ./tools/rulepack-test --mutate ./rulepacks
```

The mutation check moves integer parameters by one in either direction. If a mutation survives, add a case that would change its expected outcome on the parameter's effective date. Check the process exit code in addition to printed summaries.

When revising an existing pack, compare outcomes with `go run ./tools/rulepack-diff <old.yaml> <new.yaml>`. Supply the two actual file paths. The command compares the new version's test cases, so its summary speaks only to those cases.

## 5. Prepare the review

Include the rulepack version, significant citations, excluded scenarios, test commands and any semantic diff in your PR. Keep the rulepack at `draft` until the [status requirements](../GOVERNANCE.md#rulepack-authority) are met.

Schemes published through `/workspace` can attach `questions_spec` and `rulepack_spec` (`kind: "require"`, `when`) directly in the database for immediate local Go WASM evaluation on `/programs/detail`. For repo-checked-in rulepacks compiled into `checks.json`, [the asset builder](../scripts/build-web-assets.mjs) validates and exports selections from [the bundle manifest](../apps/web/src/lib/programs.json).
