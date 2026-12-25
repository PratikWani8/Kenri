# Contributing to Kenri

Kenri welcomes contributions to the checker, engine, rulepacks, documentation and project automation. A good first change has a clear expected result and a check that another contributor can repeat.

[Find issues](https://github.com/SynthReaper/Kenri/issues) · [Set up the project](#set-up-your-fork) · [Run checks](#choose-the-checks-for-your-change) · [Prepare a pull request](#open-a-pull-request)

## Find and claim work

1. Search [open issues](https://github.com/SynthReaper/Kenri/issues), including issues tagged [good first issue](https://github.com/SynthReaper/Kenri/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22). Check the assignee and recent comments before volunteering.
2. Comment with the behavior you plan to change, the files you expect to touch and the check you will use. Ask a concrete question if the acceptance criteria are unclear.
3. Star `SynthReaper/Kenri` and comment `/claim` on an unassigned issue to claim it automatically. Contributors may hold **at most 2 open assigned issues** at a time.
4. For new work, use the [issue forms](https://github.com/SynthReaper/Kenri/issues/new/choose). Open a design discussion before changing the DSL, decision semantics, privacy boundaries or major workflows. See [governance](GOVERNANCE.md).

WOCS contributors follow the same development process. The [program guide](docs/wocs/README.md) adds registration, assignment and scoring details.

## Set up your fork

Use GitHub's **Fork** button. Replace `YOUR-USERNAME` and the example branch name in the commands below.

```sh
git clone https://github.com/YOUR-USERNAME/Kenri.git
cd Kenri
git remote add upstream https://github.com/SynthReaper/Kenri.git
git fetch upstream
git switch -c fix/describe-the-change upstream/main
```

Go 1.23 or later is enough for engine and rulepack work. CI and releases build with the patched version in [.go-version](.go-version); update that file when `govulncheck` reports a standard library fix. Web changes also need Node.js 24 and pnpm 11.10.0. Install the web dependencies once per checkout.

```sh
npm install --global pnpm@11.10.0
pnpm --dir apps/web install --frozen-lockfile --ignore-scripts
pnpm --dir apps/web dev
```

Use the URL printed by Next.js. The portal builds the Go runtime and rulepack assets on startup. Restart after editing Go or YAML. For an export-specific issue, reproduce it using the [production preview](apps/docs/README.md#preview-the-production-export).

## Match the conventions of the area you touch

| Area | What reviewers expect |
| --- | --- |
| Go engine or service | Format touched Go files with `gofmt`. Keep input validation and return contracts consistent. For decision changes, add evidence for the ordinary case, missing data and the nearest boundary. |
| Rulepack | Cite the issuing authority, record the relevant clause and use synthetic test data. Include the effective date and test an affected threshold from both sides. [Rulepack authoring](docs/rulepack-authoring.md) |
| Portal | Use semantic controls, visible labels and keyboard focus. Check narrow viewports, unknown answers and loading or failure states. Keep personal answers inside the tab. [Threat model](docs/threat-model.md) |
| Documentation | Put commands near the decisions they support. Run them from the stated directory, describe the expected output and identify limitations that affect readers. |
| GitHub automation | Document the event, token permissions and check name. Keep fork-provided code in read-only CI. Test changes to assignment, scoring or approval logic with mocked GitHub data. [Guard tests](.github/scripts/wocs-guard.test.js) |

Use synthetic answers in fixtures, screenshots, logs and PR descriptions. For a possible vulnerability, use [private reporting](SECURITY.md). For conflict or harassment, see the [Code of Conduct](CODE_OF_CONDUCT.md).

## Choose the checks for your change

Run commands from the repository root unless noted otherwise.

| Change | Command |
| --- | --- |
| Engine only | `go test ./packages/engine/...` |
| All Go workspace modules | `go test ./packages/engine/... ./apps/api/... ./apps/monitor/... ./apps/worker-packet/... ./tools/...` |
| Rulepacks | `go run ./tools/rulepack-lint ./rulepacks` and `go run ./tools/rulepack-test --mutate ./rulepacks` |
| Web export | `pnpm --dir apps/web build`, then `pnpm --dir apps/web typecheck` and `pnpm --dir apps/web test` |
| Markdown paths | `node scripts/check-doc-links.mjs` |
| WOCS guard | `node --test .github/scripts/wocs-guard.test.js` |
| Local verification used by CI | `node scripts/verify.mjs` after installing web dependencies |

The repository root contains `go.work`. Use an explicit module path from the root, or run `go test ./...` from inside a module. If root Go commands fail unexpectedly, run `go env GOWORK` to verify your shell or editor is not overriding `GOWORK` to `off` or another checkout. Go race tests require a compatible C compiler. If your machine lacks one, run `node scripts/verify.mjs --no-race` and mention that in the PR. The GitHub verification job still runs race tests.

## Commit and push

Configure your Git name and email if this is a new installation, then commit and push your branch (DCO `Signed-off-by` trailers are not required):

```sh
git add path/to/changed-file
git commit -m "Describe the change"
git push -u origin HEAD
```

## Open a pull request

Open the PR against `SynthReaper/Kenri:main`. Use a draft PR if you need feedback while working.

- Link the assigned issue with `Closes #123`, replacing the example number.
- Explain the observed behavior and what changes. State any limitations or follow-up work a reviewer needs to know.
- List commands you actually ran and the results. Include synthetic screenshots or a walkthrough for visible changes. For rulepacks, cite affected clauses and include the change in outcomes.
- Disclose AI assistance if used (allowed with restrictions and mandatory human maintainer review). Explain what it helped with and how you checked the output. Contributors remain responsible for submitted work. An assisted rulepack stays draft until the [rulepack review process](GOVERNANCE.md#rulepack-authority) is complete.
- Respond in the PR, resolve threads after addressing them, and request another look after pushing changes. Reviewers use the latest commit when deciding whether the PR is ready.

For PR format, use the [pull request template](.github/PULL_REQUEST_TEMPLATE.md). For review and merge rules, see [governance](GOVERNANCE.md#merge-rules-on-main).
