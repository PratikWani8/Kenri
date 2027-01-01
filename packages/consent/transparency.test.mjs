import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
import {
  buildConsistencyProof,
  canonicalSTHPayload,
  checkAndAdvanceLogState,
  merkleRoot,
  verifyConsistencyProof,
  verifyFederatedMirrors,
  verifyInclusionProof,
  verifySTH,
} from "./transparency.mjs";

const subtle = webcrypto.subtle;

async function signP256(privateKey, sth) {
  const sig = await subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    canonicalSTHPayload(sth),
  );
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

test("merkleRoot and verifyInclusionProof validate leaves and reject tampering/malformed proofs", async () => {
  const leaves = ["rp-a", "rp-b"];
  const root = await merkleRoot(leaves);
  const leafB = await (await import("./transparency.mjs")).hashLeaf("rp-b");
  const leafBHex = Array.from(leafB, (b) => b.toString(16).padStart(2, "0")).join("");
  const proof = { leaf_index: 0, tree_size: 2, hashes: [leafBHex] };

  assert.equal(await verifyInclusionProof("rp-a", proof, root), true);
  await assert.rejects(() => verifyInclusionProof("tampered", proof, root), /mismatch/i);
  await assert.rejects(() => verifyInclusionProof("rp-a", { leaf_index: 0, tree_size: 2, hashes: [] }, root), /truncated/i);
  await assert.rejects(() => verifyInclusionProof("rp-a", { leaf_index: 2, tree_size: 2, hashes: [] }, root), /bounds/i);
  await assert.rejects(() => verifyInclusionProof("rp-a", proof, "bad-hex"), /encoding/i);
});

test("verifySTH, rollback protection, consistency proofs, and split-view detection", async () => {
  const keyPair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const trusted = new Map([["k1", keyPair.publicKey]]);
  const r1 = await merkleRoot(["a", "b"]);
  const r2 = await merkleRoot(["a", "b", "c"]);
  const rAlt = await merkleRoot(["a", "x"]);
  const consistency2to3 = await buildConsistencyProof(["a", "b", "c"], 2);

  const sth2 = { log_id: "log1", tree_size: 2, root_hash: r1, timestamp: "2027-01-01T00:00:00Z", key_id: "k1" };
  sth2.signature_hex = await signP256(keyPair.privateKey, sth2);
  const sth3 = { log_id: "log1", tree_size: 3, root_hash: r2, timestamp: "2027-01-01T01:00:00Z", key_id: "k1" };
  sth3.signature_hex = await signP256(keyPair.privateKey, sth3);
  const sth2Alt = { log_id: "log1", tree_size: 2, root_hash: rAlt, timestamp: "2027-01-01T00:00:00Z", key_id: "k1" };
  sth2Alt.signature_hex = await signP256(keyPair.privateKey, sth2Alt);

  assert.equal(await verifySTH(sth2, trusted), true);
  await assert.rejects(() => verifySTH({ ...sth2, key_id: "unknown" }, trusted), /unknown/i);
  const flippedFirstByte = (parseInt(sth2.signature_hex.slice(0, 2), 16) ^ 0xff).toString(16).padStart(2, "0");
  await assert.rejects(() => verifySTH({ ...sth2, signature_hex: flippedFirstByte + sth2.signature_hex.slice(2) }, trusted), /invalid/i);

  assert.equal(await verifyConsistencyProof({ first_size: 2, second_size: 2, first_root: r1, second_root: r1, hashes: [] }), true);
  await assert.rejects(() => verifyConsistencyProof({ first_size: 2, second_size: 2, first_root: r1, second_root: rAlt, hashes: [] }), /conflicting/i);
  await assert.rejects(() => verifyConsistencyProof({ first_size: 2, second_size: 3, first_root: r1, second_root: r2, hashes: [] }), /truncated/i);
  assert.equal(await verifyConsistencyProof(consistency2to3), true);
  // Arbitrary valid-hex hash must be rejected mathematically.
  await assert.rejects(() => verifyConsistencyProof({ ...consistency2to3, hashes: ["0".repeat(64)] }), /mismatch/i);

  const state = { entries: {} };
  await assert.rejects(() => verifyFederatedMirrors([sth2, sth2Alt], trusted, state), /split-view/i);
  assert.deepEqual(state.entries, {});

  // Missing consistency proof across different tree sizes must fail closed.
  await assert.rejects(() => verifyFederatedMirrors([sth2, sth3], trusted, state), /missing consistency proof/i);
  assert.deepEqual(state.entries, {});

  // Valid consistency proof allows advancing state.
  assert.equal(await verifyFederatedMirrors([sth2, sth3], trusted, state, [consistency2to3]), true);
  assert.throws(() => checkAndAdvanceLogState(state, sth2), /rollback/i);
  assert.equal(checkAndAdvanceLogState(state, sth3).entries.log1.tree_size, 3);
});
