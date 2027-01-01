# ADR-0008 · Verify the origin and integrity of distributed rulepacks

- **Status** — Accepted
- **Date** — 2026-12-02
- **Decision owner** — SynthReaper

## Context

If different jurisdictions and third-party mirrors serve rulepacks, a browser must identify the publisher it trusts and verify the exact payload before evaluating it. A hash from the same untrusted source cannot establish publisher identity by itself.

## Decision

Design per-jurisdiction manifests with SHA-256 digests and ECDSA P-256 signatures. The verifier should use an independently trusted public key and check the downloaded rulepack bytes against the signed manifest. Define rotation, expiry and rollback as part of a release design.

## Alternatives considered

A single unsigned JSON bundle simplifies delivery for a preview. It expands asset size as the corpus grows and puts the entire trust decision on the hosting origin. Per-jurisdiction signing adds operational overhead and allows a deployed verifier to make a stronger independent integrity check.

## Current implementation and verification

The [bundle CLI](../../tools/bundle/main.go) signs a canonical payload covering entry digests, the optional `expires_at`, embedded rulepacks, `kid`, and `public_key_pem` with ECDSA P-256. Verification requires a P-256 public key and checks that signature. Distinct `(id, version)` pairs are allowed; duplicate pairs are rejected. The verifier uses an independently trusted public key rather than treating the embedded PEM as a trust root.

**Expiry and rollback.** `bundle -expires <RFC 3339 time | duration>` (or `KENRI_BUNDLE_EXPIRES`) records a signed UTC `expires_at`. The Go CLI and the [web verifier](../../apps/web/src/lib/bundle-verify.ts) reject a bundle once it has passed, and reject a malformed value. Because the field is signed, a mirror can neither extend nor strip it, which bounds how long an older bundle can be replayed after a newer one ships. Bundles without `expires_at` keep their original payload bytes and still verify.

**Pinned keys and rotation.** Verifiers can pin several publisher keys by `kid`. On the web, `NEXT_PUBLIC_BUNDLE_PUBLISHER_KEYS` is a JSON array of `{ "kid", "publicKeyPem", "retiresAt"? }`; it takes precedence over the single `NEXT_PUBLIC_BUNDLE_PUBLIC_KEY_PEM`. The bundle's signed `kid` selects the key: an unpinned kid is rejected without trying other keys, and a key past its `retiresAt` is no longer trusted. To rotate, sign new bundles with the new key, pin both keys with `retiresAt` on the old one, and drop the old entry after the window. `bundle verify <manifest> <kid>=<key.pem>...` applies the same rule.

**Release signing.** [`release.yml`](../../.github/workflows/release.yml) signs `kenri.wasm`, `checksums.txt` and `SHA256SUMS.txt` with `bundle sign-file` when the `KENRI_RELEASE_SIGNING_KEY` secret and `KENRI_RELEASE_SIGNING_KID` variable are set, and uploads detached `<file>.sig` JSON files that bind the file name, kid and SHA-256. Without the secret (forks) the step is skipped. Check a download with `go run ./tools/bundle verify-file <file> <file>.sig <kid>=<publisher.pem>`.

The public [asset builder](../../scripts/build-web-assets.mjs) publishes an explicit set of JSON rulepacks and trusts the HTTPS origin to deliver it. The [WASM test](../../apps/web/tests/wasm-preview.test.mjs) verifies behavior of the exported files. Gating every web evaluation on a verified distributed bundle (rather than the imported regional bundles and the workspace verifier) is still future work.
