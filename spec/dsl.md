# Rulepack DSL v1

The DSL specifies declarative conditions evaluated from a rulepack, an input map and an ISO evaluation date. The same Go evaluator serves native tooling and the browser. Use the [schema](rulepack.schema.json) and [authoring guide](../docs/rulepack-authoring.md) alongside this reference.

## Document structure

| Field | Contract |
| --- | --- |
| `schema_version`, `id`, `version` | Format version, stable scheme identity and rulepack version |
| `effective.from`, `effective.to` | Inclusive start and optional inclusive end for this version |
| `review_due` | Date on which the interpretation should next be reviewed. The portal checks it separately from the engine's effective interval. |
| `inputs` | Declared facts supplied by the caller |
| `parameters` | Named constants whose values can change on dated boundaries |
| `derived` | Named expressions calculated from available facts |
| `criteria` | Source-cited conditions or authority verification items |
| `interactions` | Optional relationships evaluated when schemes are checked together |
| `tests` | Synthetic input maps, dates and expected outcomes |

The repository CLI reads a constrained YAML subset. Copy the structures in [the TV Licensing pack](../rulepacks/uk/tv-licensing/over-75/0.1.0.yaml) and use its actual lint and test commands when editing a pack.

## Values, expressions and criteria

| Type | Representation |
| --- | --- |
| `bool` | `true` or `false`. Omit an unknown fact. |
| `int` | Whole number |
| `decimal`, `money` | Use fixed-point representations in authored policy. Money amounts use integer minor units and a currency. |
| `date` | Calendar date in `YYYY-MM-DD` |
| `enum`, `string` | Text. Define permissible enum values in its declaration. |

Expressions support comparisons, membership, Boolean operations, integer and exact fixed-point decimal arithmetic (decimal literals such as `2.5`, unary minus such as `-income_offset`; decimals never go through binary floating point) and built-ins such as `years_between`, `months_between`, `between`, `min` and `max`. Inspect the [evaluator and its tests](../packages/engine) for concrete function arguments and implemented aggregate behavior.

- A `require` criterion passes when its expression is true.
- An `exclude` criterion passes when its expression is false.
- A `verify` criterion appears in the decision's `verify` list for authority review.

Criterion results encode truth values as false `0`, true `1` and unknown `2`. The result field refers to the expression, so a true `exclude` expression disqualifies the case.

## Scheme interactions

Use the Go function `EvaluateBundle(rulepacks, inputs, asOf, options)` or the browser WASM entry point `kenriEvaluateBundle(rulepacksJSON, inputsJSON, asOf[, optionsJSON])`. Supply one version per scheme and include every referenced scheme. The result lists decisions in scheme ID order and includes the evaluated relationships for each decision. Bundle evaluations omit single-scheme counterfactual hints.

```yaml
interactions:
  - type: excludes
    scheme_id: xx.example.alternative
  - type: passported_by
    scheme_id: xx.example.anchor
    criterion_id: meets_base_requirement
  - type: requires_not
    scheme_id: xx.example.other
  - type: offset_note
    scheme_id: xx.example.supplement
    note: "Confirm any reduction with the awarding authority."
```

| Type | Effect |
| --- | --- |
| `excludes` | Eligibility for the declaring scheme blocks the referenced scheme. |
| `passported_by` | Eligibility for the referenced scheme is an alternative way to satisfy the declaring scheme's named `require` criterion. |
| `requires_not` | Eligibility for the referenced scheme blocks the declaring scheme. |
| `offset_note` | Reports whether both schemes are eligible and returns the authored note. The engine leaves award amounts to the awarding authority. |

Bundle eligibility models schemes considered together. An `eligible` result is a screening result. Actual receipt can be supplied as a separate rulepack input when official policy requires it. An `ineligible` or `not_in_force` scheme counts as false for downstream relationships. `needs_info` contributes an unknown and passes unresolved inputs downstream when they can still affect the outcome. A definite blocking condition takes precedence over missing data. Each returned relationship identifies the other scheme and gives its eligibility as `result` (`0`, `1`, `2`). An `offset_note` uses the combined eligibility of both schemes.

Eligibility dependencies must be acyclic. Catalog lint checks co-effective versions, and bundle evaluation checks schemes in force on the requested date. Offset notes are evaluated after eligibility. Regular single-scheme evaluation continues to apply only the scheme's criteria.

## Outcomes

| Precedence | Outcome | Condition |
| --- | --- | --- |
| 1 | `not_in_force` | The evaluation date is outside the version's effective interval. |
| 2 | `ineligible` | At least one machine-checkable criterion has a definite failure. |
| 3 | `needs_info` | There is no definite failure and at least one criterion remains unknown. |
| 4 | `eligible` | All machine-checkable criteria hold. The issuing authority decides the application. |

Kleene three-valued evaluation preserves unknowns until a known fact settles the expression. For `false and Unknown`, false settles it. For `true or Unknown`, true settles it. For `false or Unknown`, the missing answer still matters. When the outcome is `needs_info`, the engine returns unresolved input IDs in `missing_inputs`.

Membership is decided by any known matching list item, even when other list items are unknown; otherwise unknown list items keep the result unresolved.

## Decision and reproducibility

A decision includes scheme ID, version, effective query date, condition results and applicable verification items. Criterion results carry their source ID and clause. The evaluator creates digests from the evaluated pack, input map, date and outcome. A bundle decision digest also covers the final missing inputs and evaluated relationships, including offset notes. Treat a decision digest as an integrity and comparison value, since it derives from user inputs. It does not attest to official approval or policy correctness.

Use the [conformance vectors](conformance/v0-basic.json) for native outcomes and the [exported WASM test](../apps/web/tests/wasm-preview.test.mjs) for browser-engine coverage.
