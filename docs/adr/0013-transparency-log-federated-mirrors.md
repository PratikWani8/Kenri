# ADR-0013 · Federated Signed Rulepack Mirrors with Append-Only Transparency Log Proofs

- **Status** — Accepted
- **Date** — 2027-01-01
- **Decision owner** — SynthReaper
- **Related** — [ADR-0008](0008-signed-bundle-distribution.md), Issue #550

## Context

[ADR-0008](0008-signed-bundle-distribution.md) defines ECDSA P-256 signed rulepack manifests. When rulepacks are distributed across multiple independent mirrors, HTTPS transport alone cannot detect a compromised mirror, a rolled-back tree head, or a split-view attack where different clients observe divergent histories.

## Decision

Introduce an RFC 6962-inspired append-only Merkle transparency log with federated mirror verification, implemented identically in Go (`tools/bundle/transparency.go`) and JavaScript (`packages/consent/transparency.mjs`, wrapped for `apps/web/src/lib/transparency.ts`).

### Merkle Tree & Domain Separation
- Hash algorithm: **SHA-256**.
- Leaf hash: `SHA-256(0x00 || leaf_bytes)`.
- Internal node hash: `SHA-256(0x01 || left_hash || right_hash)`.
- Domain separation prefixes (`0x00` / `0x01`) prevent second-preimage attacks between leaves and internal nodes.

### Inclusion Proof Format
```json
{
  "leaf_index": 0,
  "tree_size": 4,
  "hashes": ["<64-char hex>", "..."]
}
```
Verification validates `0 <= leaf_index < tree_size`, non-empty valid 32-byte hex sibling hashes, exact proof path length, and equality of the recomputed root with the STH `root_hash`.

### Consistency Proof Format
```json
{
  "first_size": 2,
  "second_size": 4,
  "first_root": "<64-char hex>",
  "second_root": "<64-char hex>",
  "hashes": ["<64-char hex>", "..."]
}
```
Inclusion proofs alone cannot prove that two mirrors share an append-only history. Consistency proofs verify that the tree of size `first_size` is an exact prefix of the tree of size `second_size`.

### Signed Tree Head (STH) Format & Canonical Signature
```json
{
  "log_id": "kenri-global-log",
  "tree_size": 4,
  "root_hash": "<64-char hex>",
  "timestamp": "2027-01-01T00:00:00Z",
  "key_id": "log-key-1",
  "signature_hex": "<128-char IEEE P1363 r||s hex>"
}
```
- Canonical signed payload: UTF-8 JSON object with sorted keys `{"key_id":...,"log_id":...,"root_hash":...,"timestamp":...,"tree_size":...}` (no trailing newline).
- Signature algorithm: **ECDSA P-256 with SHA-256**, encoded as fixed 64-byte IEEE P1363 (`r || s`) hex for native Go and Web Crypto interoperability.
- Verifiers resolve `key_id` strictly against an independently configured map of trusted public keys; unknown keys fail closed.

### Federated Mirror Verification & Split-View Detection
- Each mirror's STH signature is verified independently against trusted public keys.
- All STHs for the same `log_id` and `tree_size` must have identical `root_hash` values; any mismatch fails closed as a potential split-view attack.
- Conflicting or untrusted mirror responses are never silently accepted.

### Persistent Rollback Protection
- Clients persist the highest verified `{ tree_size, root_hash, timestamp, key_id }` per `log_id`.
- Go CLI writes state atomically (temp file + `Sync` + `Rename`).
- Smaller `tree_size` values are rejected as rollbacks.
- Identical `tree_size` with a different `root_hash` is rejected as equivocation/split-view.
- State is updated only after all verification checks succeed. Corrupted state files return an error and never silently reset rollback protection.

### Offline Verification & Failure Mode
All verification operates entirely offline when the bundle, leaf bytes, inclusion proof, STH, and trusted public keys are present locally. Any malformed proof, invalid signature, unknown key, rollback, or mirror conflict fails closed.
