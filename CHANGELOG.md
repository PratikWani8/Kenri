# Changelog

Significant user-facing changes belong here. Release entries should use the release tag and date. Keep unreleased work under **Unreleased** until it is tagged.

## Unreleased

### Fixed

- Membership checks keep evaluating list elements after missing values and support typed Go slices and arrays (#611).
- API: the rate limiter reads `X-Forwarded-For` from right to left, so a client can no longer get a fresh limit by sending fake addresses. `TRUSTED_PROXY_CIDRS` must now list every proxy in front of the API; otherwise everyone behind an unlisted proxy shares one limit (#648).
- The life-event screener asks for an income currency and only compares income with programs in that currency; other programs treat income as unanswered (#402).
- `sum()` accepts fractional `json.Number` and `float64` values inside list members and adds them exactly as `Decimal`; non-numeric values are still rejected (#414).
- Bundle signing now binds the ECDSA P-256 signature to canonical `entries`, `rulepacks`, `kid`, and `public_key_pem`, rejects non-P-256 verification keys, and allows distinct rulepack `(id, version)` pairs (#299).
- Python SDK: `KenriApiError` keeps the `details` field, and a non-JSON error body (a proxy or gateway
  page) becomes a `KenriApiError` with the HTTP status instead of a `JSONDecodeError` (#200).
- TypeScript SDK: caller-supplied `options.headers` no longer discard the default
  `Content-Type: application/json` (#218).

### Added

- `packages/consent/sdjwt.mjs` verifies SD-JWT VC presentations (ES256, key binding, expiry, disclosure digests) with WebCrypto and marks only credential-sourced engine inputs as `issuer_verified` (#547).
- The eligibility checker has an "Upcoming changes timeline" that shows, on the device, how a result could change over the next 12 months, marks changes dated after the rule review date, and offers calendar reminders (.ics) (#396).
- `rulepack-diff` reports per-criterion and `missing_inputs` changes even when the outcome is unchanged, and adds `--format json|markdown` output and a `--fail-on-lost` exit gate (#308).
- TypeScript SDK: `index.d.mts` declarations for `KenriClient`, `KenriApiError` and the documented
  request/response types, plus `generatePacket` for `POST /v1/packets` (#218).
- Global, dynamic benefits directory loaded from Supabase `workspace_live_programs` with local Go WebAssembly checks on `/programs/detail`.
- Multi-role `/workspace` (`contributor`, `moderator`, `reviewer`, `admin`, `master_admin`) with bulk CSV/JSON import, global official URL metadata extraction, interactive Eligibility Rules builder, and browser-memory BYOK AI drafting (Gemini, OpenAI, Anthropic).
- Automated WOCS issue claiming (`/claim`, `/unclaim`, `/status` with star + max-2-open-issue limit), 10-day stale expiry, and `workflow_run` PR labeling/guard support for fork PRs.
- Verification for Go WASM evaluation, rulepack mutation tests, PostgreSQL RLS policy tests, and Markdown path/anchor checks.
- Architecture decision records (`ADR-0001`–`ADR-0011`), contributor/security guides, and updated threat model.

### Changed

- Redesigned the homepage, directory, program pages and eligibility checker. Directory filters can be shared by URL, and the checker offers explicit unsure responses, answer progress and a retry state.

- The form begins blank, evaluates answers in the browser, explains missing information and clears answers on request. The checker disables evaluation after the pack's review date.
- The static build generates its required files from the repository and uses the runtime from the same Go toolchain.
- WOCS scoring checks use the organizer's exact PR labels and Kenri's issue assignment policy.

### Removed

- The demo's assumed application deadline and profile save that stored answers in local site data.
- The cache-first service worker. The migration worker clears the old cache when an existing installation updates.

### Upgrade note

Keep `/sw.js` available when upgrading a deployment from the original preview. See the [deployment guide](apps/docs/README.md#update-and-roll-back) for migration and rollback.

**Consent sharing & receipt format migration (`packages/consent`):** Sharing envelopes now require `ECDH-P256+HKDF-SHA256+AES-256-GCM` with a 16-byte `salt`, and consent receipts use recursive canonical JSON serialization (preserving nested keys and own `__proto__` properties). Legacy `ECDH-P256+AES-256-GCM` sharing envelopes and nested-payload receipts signed with the prior serializer are incompatible; callers must re-encrypt sharing envelopes and reissue affected receipts before upgrading.
