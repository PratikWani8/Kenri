# Rulepack Diff

The `rulepack-diff` tool compares rulepack eligibility decisions and reports rulepack freshness alerts.

## Compare rulepack versions

```sh
go run ./tools/rulepack-diff old.yaml new.yaml
```

Replace the example filenames with actual rulepack paths.

Besides outcome flips, the diff reports per-criterion result changes and
`missing_inputs` set changes for each test, including cases where the overall
outcome stays the same (for example, a test that remains `ineligible` but fails a
different criterion). Such tests are counted as changed and print
`CHANGED [<test>]: <outcome> (outcome unchanged)` followed by indented
`CRITERION` and `MISSING_INPUTS` detail lines.

### Output formats

`--format` selects the output format: `text` (default, unchanged), `json`, or
`markdown`.

```sh
go run ./tools/rulepack-diff --format json old.yaml new.yaml
go run ./tools/rulepack-diff --format markdown old.yaml new.yaml
```

JSON output contains `old`, `new`, `structural` lines, a `tests` array (name, status,
old/new outcome, criterion changes, and missing_inputs changes), and a
`summary` object. Markdown output renders the same information as a heading,
a structure list, and a tests table for pull request summaries.

### Failing on lost eligibility

`--fail-on-lost` exits with code 1 when at least one test that was `eligible`
in the old rulepack is no longer `eligible` in the new one. The report is still
printed.

```sh
go run ./tools/rulepack-diff --fail-on-lost --format markdown old.yaml new.yaml
```

Flags must come before the two file paths.

## Check review deadlines

```sh
go run ./tools/rulepack-diff --freshness ./rulepacks
```

The monitor identifies rulepacks approaching their review deadline within 30 days, due today, overdue, or missing review metadata.

## Repeatable offline verification

```sh
go run ./tools/rulepack-diff --freshness --as-of 2026-12-08 ./rulepacks
```

A fixed evaluation date allows repeatable verification without external network requests.

## Source monitoring

The live mode compares fetched source fingerprints with recorded source snapshot digests. It requires an explicit trusted host allowlist.

Live monitoring must follow upstream access restrictions and use compatible snapshot digest formats.

Source alerts indicate that a maintainer should review a rulepack. They do not automatically modify eligibility rules.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Check completed successfully |
| 1 | Loading, fetching, or validation error |
| 2 | Invalid command-line arguments |

## Tests

```sh
go test ./apps/monitor/... -count=1
go test ./tools/rulepack-diff/... -count=1
```

The automated tests use fixed evaluation dates and mocked source responses to avoid external network dependencies.

## Source Snapshot Digest Format

The `snapshot_sha256` field must use the same digest algorithm as `monitor.FetchDigest`.

- HTML (`text/html` and `application/xhtml+xml`): SHA-256 of normalized content produced by `monitor.NormalizeAndHash`.
- Non-HTML documents, including PDFs and JSON: SHA-256 of the raw response bytes.

HTML normalization removes scripts, styles, HTML tags, and redundant whitespace to reduce false alerts caused by cosmetic page changes.

Existing raw HTML snapshots must be reviewed and migrated to the normalized digest format before comparison. Snapshot baselines should only be updated after a maintainer has reviewed the source content.

Source-change alerts are advisory and do not automatically update rulepack eligibility rules.