<div align="center">

# Kenri

**Open-source global public benefits directory with local-first Go WebAssembly eligibility checks.**

Discover benefits, scholarships, healthcare, and social support worldwide. Check eligibility inside your browser tab using deterministic three-valued logic (`K3`) so personal answers never leave your device.

[![Verify](https://github.com/SynthReaper/Kenri/actions/workflows/verify-all.yml/badge.svg)](https://github.com/SynthReaper/Kenri/actions/workflows/verify-all.yml)
[![Release v1.0.0](https://img.shields.io/badge/release-v1.0.0-145941)](https://github.com/SynthReaper/Kenri/releases/tag/v1.0.0)
[![Go](https://img.shields.io/badge/Go-1.23%2B-00ADD8)](go.work)
[![Node](https://img.shields.io/badge/Node-24-339933)](apps/web/package.json)
[![Code: Apache 2.0](https://img.shields.io/badge/code-Apache%202.0-145941)](LICENSE)
[![Rulepacks: CC BY 4.0](https://img.shields.io/badge/rulepacks-CC%20BY%204.0-48635a)](LICENSE-DATA)

[Live Portal](https://kenri-sr.vercel.app) · [v1.0.0 Release](https://github.com/SynthReaper/Kenri/releases/tag/v1.0.0) · [Quickstart](#run-kenri-locally) · [Architecture](#architecture) · [Security](#security--supply-chain) · [Contributing](#contributing--wocs-2026) · [Roadmap](https://github.com/users/SynthReaper/projects/1)

</div>

---

<p align="center">
  <img src="docs/images/eligibility-preview.png" alt="Kenri directory with private eligibility checks and filters for region and type of support" width="920">
</p>

## Why Kenri

Most eligibility portals collect sensitive household answers on remote servers and bury program rules inside opaque forms. Kenri separates public rule authoring from private citizen evaluation:

| Principle | How it works |
| --- | --- |
| **Zero-exfiltration checks** | Rule evaluation runs locally inside the browser via `kenri.wasm`. Answers stay in tab memory and never hit Kenri APIs, analytics, or Supabase. |
| **Deterministic K3 logic** | Blank or uncertain answers stay `unknown` (`needs_info`) instead of silently defaulting to `false`, with exact fixed-point `Decimal` math and date bounds. |
| **Signed offline distribution** | Regional rulepack bundles and answer-free eligibility receipts use WebCrypto ECDSA P-256 verification and IndexedDB offline caching (`kenri-v2` PWA). |
| **Moderated global directory** | Listings load dynamically from Supabase (`workspace_live_programs`) with multi-role review, optimistic locking, and PostgreSQL Row-Level Security. |

---

## Three-Valued Outcomes (`K3`)

| Outcome | Meaning |
| --- | --- |
| `eligible` | Every `require` criterion evaluates to `true` and no `exclude` criterion fires. |
| `ineligible` | At least one `require` criterion is `false` or an `exclude` criterion is `true`. |
| `needs_info` | Missing or blank inputs prevent a final decision; Kenri lists exact `missing_inputs` and counterfactual hints. |
| `not_in_force` | The check date falls outside the rulepack's effective window or past its `review_by` deadline. |

### Walk through a check

Open any published program with an eligibility check from the directory (`/programs/detail?id=...`). Start with the blank form, test synthetic answers, and inspect met conditions vs `missing_inputs`. Clicking **Clear answers** resets the form and result, and evaluation automatically disables after a rulepack's `review_by` date while keeping official agency links visible.

---

## Architecture

```mermaid
flowchart LR
    subgraph Authoring["Contribution & Operations"]
      WS["/workspace (Form, Bulk CSV/JSON, URL Extractor, BYOK AI)"]
      IMP["scripts/import-official-programs.mjs"]
      MON["apps/monitor (Diff & freshness watchtower)"]
      RP["rulepacks/ (Versioned YAML + mutation tests)"]
    end

    subgraph Data["Verified Distribution"]
      DB["Supabase (workspace_live_programs + RLS)"]
      BND["tools/bundle (Signed regional bundles)"]
      API["apps/api + apps/worker-packet (Optional Go Tier 1)"]
    end

    subgraph Browser["Citizen Browser Tab (Zero Exfiltration)"]
      WASM["Go K3 Engine (kenri.wasm)"]
      UI["/ & /programs/detail (Next.js static export)"]
      VAULT["Encrypted Vault (PBKDF2 + WebAuthn PRF)"]
      REC["QR Receipts (#receipt= & ECDH sharing)"]
    end

    WS --> DB
    IMP --> DB
    RP --> BND
    RP --> WASM
    DB --> UI
    DB --> MON
    BND --> UI
    WASM --> UI
    UI <--> VAULT
    UI --> REC
    API -. optional server integration .-> BND
```

---

## Shipped Capabilities (`v1.0.0`)

- **Local Go WASM Engine (`packages/engine`):** Kleene `K3` evaluation, exact `Decimal` arithmetic, household aggregates (`count`, `sum`, `any`, `all`), `kenriSimulate` date-transition simulation, OpenFisca payload adapter, counterfactual hints, and JSON conformance parity (`spec/conformance/`).
- **Citizen Portal (`apps/web`):** Dynamic Supabase catalog with cursor search, life-event multi-scheme screener, What-If sensitivity explorer, cliff-effect curve, printable next-steps packets, multi-`VALARM` `.ics` deadline reminders, and 7-locale i18n (`en`, `hi`, `bn`, `ta`, `es`, `ar`, `ur`) with RTL support.
- **Privacy & Trust Layer (`packages/consent`, `packages/packet`):** Encrypted IndexedDB vault (`VaultPanel`, PBKDF2-HMAC-SHA256 + WebAuthn PRF), answer-free ECDSA P-256 receipts, local QR export/scanning & `#receipt=` URL-fragment handoff, ECDH P-256 encrypted caseworker sharing, and signed regional bundles for air-gapped field workers.
- **Multi-Role Workspace (`/workspace`):** GitHub auth with PostgreSQL RLS across `user`, `contributor`, `moderator`, `reviewer`, and `admin` roles; visual rule builder with money/date inputs and proposal hydration; bulk CSV/JSON upload; moderator bulk triage; multi-country official source importers (`govuk`, `datagov`, `canada`, `india-nsp`, `eu`, `rss`, `json-api`); and tab-memory-only BYOK AI drafting (Gemini, OpenAI, Anthropic).
- **SDKs & Developer Tooling:** Zero-dependency TypeScript (`packages/sdk-ts`) and Python (`packages/sdk-py`) clients plus CLI tools (`rulepack-lint`, `rulepack-test --mutate`, `rulepack-diff --json --fail-on-alerts`, `bundle`, `scheme-scaffold`).

---

## Run Kenri locally

| Tool | Version | Purpose |
| --- | --- | --- |
| Git | Recent | Clone and contribute |
| Go | 1.23+ | Build `kenri.wasm` and run engine, API, monitor, and CLI tests |
| Node.js | 24 | Run Next.js static export, packet/consent tests, and verification |
| pnpm | 11.10.0 | Install pinned web dependencies |

```sh
git clone https://github.com/SynthReaper/Kenri.git
cd Kenri
npm install --global pnpm@11.10.0
pnpm --dir apps/web install --frozen-lockfile --ignore-scripts
pnpm --dir apps/web dev
```

Open [http://localhost:3000](http://localhost:3000). To connect a Supabase project for live listings and `/workspace`, follow the [cloud workspace guide](apps/docs/workspace.md).

### Verify Everything Locally

```sh
# Linux / macOS
node scripts/verify.mjs

# Windows (without GCC for -race)
node scripts/verify.mjs --no-race
```

Common standalone checks:

```sh
go run ./tools/rulepack-lint ./rulepacks
go run ./tools/rulepack-test --mutate ./rulepacks
go test ./packages/engine/... ./apps/api/... ./apps/monitor/... ./apps/worker-packet/... ./tools/...
pnpm --dir apps/web typecheck
pnpm --dir apps/web test
```

For production static builds and Vercel deployment, see [apps/docs/README.md](apps/docs/README.md).

### Optional packet worker

For HTTP rendering, set the same randomly generated `WORKER_PACKET_AUTH_TOKEN` on the API and worker. The worker requires at least 32 bytes after trimming whitespace. After rotating the token, verify a render through the API with synthetic data. A readiness check alone cannot confirm that the tokens match.

Use opaque values for `X-Request-Id`. Never include secrets or personal data. The worker echoes valid caller IDs and logs them as `untrusted_request_id`, even for rejected requests. Use the worker-generated `request_id` to distinguish requests. Missing or invalid caller IDs are replaced with the worker ID in the response.

---

## Repository Map

| Path | Contents |
| --- | --- |
| [`apps/web`](apps/web) | Next.js 16 static portal (`/`), `/programs/detail` WASM checker, and `/workspace` |
| [`packages/engine`](packages/engine) | Deterministic Go K3 evaluator, `Decimal` math, `simulate`, OpenFisca adapter, and `kenri.wasm` bridge |
| [`packages/consent`](packages/consent), [`packages/packet`](packages/packet) | WebCrypto vault, ECDSA P-256 receipts, ECDH sharing, printable packets, and `.ics` reminders |
| [`packages/sdk-ts`](packages/sdk-ts), [`packages/sdk-py`](packages/sdk-py) | TypeScript and Python clients plus embeddable browser widget |
| [`rulepacks`](rulepacks), [`spec/conformance`](spec/conformance) | Versioned YAML benefit rulepacks and shared Go/WASM conformance fixtures |
| [`tools`](tools) | `rulepack-lint`, `rulepack-test`, `rulepack-diff`, `bundle`, and `scheme-scaffold` |
| [`apps/api`](apps/api), [`apps/monitor`](apps/monitor), [`apps/worker-packet`](apps/worker-packet) | Optional Tier 1 Go API, official-source diff/freshness watchtower, and packet worker |
| [`supabase`](supabase) | PostgreSQL migrations, RLS hardening policies, search RPCs, and SQL test suite |
| [`docs`](docs) | Architecture Decision Records (`ADR-0001`–`ADR-0011`), [threat model](docs/threat-model.md), and [WOCS handbook](docs/wocs/README.md) |

---

## Security & Supply Chain

- **Pinned GitHub Actions:** All third-party actions are pinned to full commit SHAs, top-level permissions default to `{}`, every job sets explicit least-privilege permissions and `timeout-minutes`, and PR workflows enforce `concurrency` cancellation (verified by `.github/scripts/workflows.test.js`).
- **Automated Scanning:** `CodeQL` (Go + JS/TS), `gitleaks`, `govulncheck`, `pnpm audit --prod --audit-level=high`, `actionlint`, `redocly`/`oasdiff` OpenAPI checks, weekly Go fuzzing (`fuzz.yml` with crash corpus upload on failure), and PostgreSQL RLS policy tests (`workspace-db.yml`).
- **Signed Release Assets:** Tagged `v*` releases publish `kenri.wasm`, `SHA256SUMS.txt`, SPDX SBOMs (`kenri-go.spdx.json`, `kenri.wasm.spdx.json`), and build-provenance attestations via [release.yml](.github/workflows/release.yml).
- **Database Hardening:** `SECURITY DEFINER` RPCs set `SET search_path = ''`, wrap `auth.uid()` as scalar `(select auth.uid())`, and protect audit/repair tables with immutability triggers.

---

## Contributing & WOCS 2026

We welcome contributors through **Winter of Code Social (WOCS) 2026** and open source:

1. **Star** [`SynthReaper/Kenri`](https://github.com/SynthReaper/Kenri) first.
2. Pick an unassigned open issue tagged `wocs` + `status/ready` (or browse [`good first issue`](https://github.com/SynthReaper/Kenri/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)) and comment `/claim` (max **2 open assigned issues** per contributor; use `/unclaim` to release or `/status` to check your quota).
3. Inactive assignments receive a check-in reminder at **3 days** and are unassigned after **5 days** without a linked open PR.
4. Open a PR with `Closes #<issue>` in the description. Automated CI applies `type/*`, `area/*`, `ai-assisted`, `wocs`, and `level 1`/`2`/`3` labels and runs `verify` + `wocs-guard`.
5. Reviewed PRs receive a **3-day** check-in nudge and close automatically after **5+ days** of no author commit or reply (measuring from the earliest unanswered review).
6. **AI Policy:** AI-assisted contributions are allowed with disclosure and mandatory human review. You must be able to explain every line you submit.

Start with [CONTRIBUTING.md](CONTRIBUTING.md), the [Wiki](https://github.com/SynthReaper/Kenri/wiki), and [GitHub Discussions](https://github.com/SynthReaper/Kenri/discussions).

---

## Governance and Security

- **Roadmap & Decisions:** [ROADMAP.md](ROADMAP.md) · [GOVERNANCE.md](GOVERNANCE.md) · [ADRs](docs/adr/README.md) · [CHANGELOG.md](CHANGELOG.md)
- **Security & Support:** Report vulnerabilities privately via [SECURITY.md](SECURITY.md) (see [Threat Model](docs/threat-model.md) and [SUPPORT.md](SUPPORT.md)).

## License and citation

- **Licenses:** Code and documentation are [Apache 2.0](LICENSE); rulepack data is [CC BY 4.0](LICENSE-DATA). See [NOTICE](NOTICE) for attribution and cite via [CITATION.cff](CITATION.cff).
