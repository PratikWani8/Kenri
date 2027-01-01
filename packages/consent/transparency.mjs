const LEAF_PREFIX = 0x00;
const NODE_PREFIX = 0x01;
const encoder = new TextEncoder();

function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(raw, expectedBytes, label = "hash") {
  if (typeof raw !== "string") throw new Error(`Invalid ${label}: expected hex string`);
  const s = raw.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(s) || s.length !== expectedBytes * 2) {
    throw new Error(`Invalid ${label} encoding`);
  }
  const out = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i += 1) {
    out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256(bytes) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

/** Computes SHA-256(0x00 || data). */
export async function hashLeaf(data) {
  const leaf = data instanceof Uint8Array ? data : encoder.encode(String(data));
  const buf = new Uint8Array(1 + leaf.length);
  buf[0] = LEAF_PREFIX;
  buf.set(leaf, 1);
  return sha256(buf);
}

/** Computes SHA-256(0x01 || left || right). */
export async function hashNode(left, right) {
  const buf = new Uint8Array(1 + left.length + right.length);
  buf[0] = NODE_PREFIX;
  buf.set(left, 1);
  buf.set(right, 1 + left.length);
  return sha256(buf);
}

/** Computes the RFC 6962-style Merkle root hex for non-empty leaves. */
export async function merkleRoot(leaves) {
  if (!Array.isArray(leaves) || leaves.length === 0) {
    throw new Error("Merkle tree requires at least one leaf");
  }
  let level = await Promise.all(leaves.map((leaf) => hashLeaf(leaf)));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(await hashNode(level[i], level[i + 1]));
      } else {
        next.push(level[i]);
      }
    }
    level = next;
  }
  return toHex(level[0]);
}

/** Verifies leaf membership against expectedRootHex. */
export async function verifyInclusionProof(leaf, proof, expectedRootHex) {
  if (!proof || typeof proof !== "object") {
    throw new Error("Invalid inclusion proof");
  }
  const treeSize = Number(proof.tree_size);
  const leafIndex = Number(proof.leaf_index);
  if (!Number.isInteger(treeSize) || treeSize <= 0 || !Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= treeSize) {
    throw new Error("Invalid inclusion proof bounds");
  }
  if (!Array.isArray(proof.hashes)) {
    throw new Error("Invalid inclusion proof hashes");
  }
  const expectedRoot = fromHex(expectedRootHex, 32, "root hash");
  let hash = await hashLeaf(leaf);
  let idx = leafIndex;
  let last = treeSize - 1;
  let used = 0;

  while (last > 0) {
    if (idx % 2 === 1) {
      if (used >= proof.hashes.length) throw new Error("Truncated inclusion proof");
      const sibling = fromHex(proof.hashes[used++], 32, "sibling hash");
      hash = await hashNode(sibling, hash);
    } else if (idx < last) {
      if (used >= proof.hashes.length) throw new Error("Truncated inclusion proof");
      const sibling = fromHex(proof.hashes[used++], 32, "sibling hash");
      hash = await hashNode(hash, sibling);
    }
    idx = Math.floor(idx / 2);
    last = Math.floor(last / 2);
  }

  if (used !== proof.hashes.length) {
    throw new Error("Unexpected extra hashes in inclusion proof");
  }
  if (!bytesEqual(hash, expectedRoot)) {
    throw new Error("Merkle inclusion root mismatch");
  }
  return true;
}

async function subtreeHash(leaves, start, end) {
  const n = end - start;
  if (n === 1) return hashLeaf(leaves[start]);
  let k = 1;
  while (k * 2 < n) k *= 2;
  const left = await subtreeHash(leaves, start, start + k);
  const right = await subtreeHash(leaves, start + k, end);
  return hashNode(left, right);
}

async function subproof(leaves, m, start, end, b) {
  const n = end - start;
  if (m === n) {
    if (b) return [];
    return [toHex(await subtreeHash(leaves, start, end))];
  }
  let k = 1;
  while (k * 2 < n) k *= 2;
  if (m <= k) {
    const leftProof = await subproof(leaves, m, start, start + k, b);
    const rightHash = toHex(await subtreeHash(leaves, start + k, end));
    return [...leftProof, rightHash];
  }
  const rightProof = await subproof(leaves, m - k, start + k, end, false);
  const leftHash = toHex(await subtreeHash(leaves, start, start + k));
  return [...rightProof, leftHash];
}

/** Builds an RFC 6962 consistency proof showing leaves[0..firstSize] is a prefix of leaves. */
export async function buildConsistencyProof(leaves, firstSize) {
  const n = Array.isArray(leaves) ? leaves.length : 0;
  if (!Number.isInteger(firstSize) || firstSize <= 0 || firstSize > n) {
    throw new Error("Invalid consistency proof tree sizes");
  }
  const firstRoot = toHex(await subtreeHash(leaves, 0, firstSize));
  const secondRoot = toHex(await subtreeHash(leaves, 0, n));
  const hashes = firstSize === n ? [] : await subproof(leaves, firstSize, 0, n, true);
  return {
    first_size: firstSize,
    second_size: n,
    first_root: firstRoot,
    second_root: secondRoot,
    hashes,
  };
}

/** Verifies an RFC 6962 consistency proof linking first_root to second_root. */
export async function verifyConsistencyProof(proof) {
  if (!proof || typeof proof !== "object") {
    throw new Error("Invalid consistency proof");
  }
  const firstSize = Number(proof.first_size);
  const secondSize = Number(proof.second_size);
  if (!Number.isInteger(firstSize) || firstSize <= 0 || !Number.isInteger(secondSize) || secondSize < firstSize) {
    throw new Error("Invalid consistency proof tree sizes");
  }
  const firstRoot = fromHex(proof.first_root, 32, "first_root");
  const secondRoot = fromHex(proof.second_root, 32, "second_root");
  const rawHashes = Array.isArray(proof.hashes) ? proof.hashes : [];

  if (firstSize === secondSize) {
    if (!bytesEqual(firstRoot, secondRoot)) {
      throw new Error("Conflicting roots for identical tree size");
    }
    if (rawHashes.length !== 0) {
      throw new Error("Unexpected hashes for equal-size consistency proof");
    }
    return true;
  }
  if (rawHashes.length === 0) {
    throw new Error("Truncated consistency proof");
  }
  const hashes = rawHashes.map((h) => fromHex(h, 32, "consistency hash"));

  const isExactPowerOfTwo = (x) => (x & (x - 1)) === 0;
  let fn = firstSize - 1;
  let sn = secondSize - 1;
  while ((fn & 1) === 1) {
    fn >>= 1;
    sn >>= 1;
  }

  let fr;
  let sr;
  let idx = 0;
  if (isExactPowerOfTwo(firstSize)) {
    fr = firstRoot;
    sr = firstRoot;
  } else {
    fr = hashes[0];
    sr = hashes[0];
    idx = 1;
  }

  while (sn > 0) {
    if ((fn & 1) === 1 || fn === sn) {
      if (idx >= hashes.length) throw new Error("Truncated consistency proof");
      const h = hashes[idx++];
      fr = await hashNode(h, fr);
      sr = await hashNode(h, sr);
      while (fn > 0 && (fn & 1) === 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else {
      if (idx >= hashes.length) throw new Error("Truncated consistency proof");
      const h = hashes[idx++];
      sr = await hashNode(sr, h);
    }
    fn >>= 1;
    sn >>= 1;
  }

  if (idx !== hashes.length) {
    throw new Error("Unexpected extra hashes in consistency proof");
  }
  if (!bytesEqual(fr, firstRoot) || !bytesEqual(sr, secondRoot)) {
    throw new Error("Consistency proof root mismatch");
  }
  return true;
}

/** Returns the sorted-key JSON payload covered by STH signatures. */
export function canonicalSTHPayload(sth) {
  return encoder.encode(
    JSON.stringify({
      key_id: sth.key_id,
      log_id: sth.log_id,
      root_hash: String(sth.root_hash ?? "").trim().toLowerCase(),
      timestamp: sth.timestamp,
      tree_size: sth.tree_size,
    }),
  );
}

/** Verifies an ECDSA P-256 SHA-256 STH signature against trustedKeys (CryptoKey map). */
export async function verifySTH(sth, trustedKeys) {
  if (
    !sth ||
    typeof sth !== "object" ||
    !String(sth.log_id ?? "").trim() ||
    !Number.isInteger(sth.tree_size) ||
    sth.tree_size <= 0 ||
    !String(sth.key_id ?? "").trim() ||
    !String(sth.timestamp ?? "").trim()
  ) {
    throw new Error("Incomplete signed tree head");
  }
  fromHex(sth.root_hash, 32, "root hash");
  const key = trustedKeys instanceof Map ? trustedKeys.get(sth.key_id) : trustedKeys?.[sth.key_id];
  if (!key) {
    throw new Error(`Unknown or untrusted signing key "${sth.key_id}"`);
  }
  const sig = fromHex(sth.signature_hex, 64, "STH signature");
  const payload = canonicalSTHPayload(sth);
  const ok = await globalThis.crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    sig,
    payload,
  );
  if (!ok) throw new Error("Invalid STH signature");
  return true;
}

/** Enforces rollback and same-size root-conflict protection on a local LogState object. */
export function checkAndAdvanceLogState(state, sth) {
  if (!state || typeof state !== "object") throw new Error("Invalid log state");
  if (!state.entries || typeof state.entries !== "object") state.entries = {};
  const normRoot = String(sth.root_hash).trim().toLowerCase();
  const prev = state.entries[sth.log_id];
  if (prev) {
    if (sth.tree_size < prev.tree_size) {
      throw new Error(`Rollback detected for log "${sth.log_id}": got ${sth.tree_size} < highest ${prev.tree_size}`);
    }
    if (sth.tree_size === prev.tree_size && normRoot !== String(prev.root_hash).toLowerCase()) {
      throw new Error(`Conflicting root hash for log "${sth.log_id}" at tree size ${sth.tree_size}`);
    }
  }
  state.entries[sth.log_id] = {
    tree_size: sth.tree_size,
    root_hash: normRoot,
    timestamp: sth.timestamp,
    key_id: sth.key_id,
  };
  return state;
}

/**
 * Independently verifies all mirror STHs, detects split-views, requires
 * verified consistency proofs when advancing across different tree sizes,
 * and commits state only after the entire batch succeeds.
 */
export async function verifyFederatedMirrors(sths, trustedKeys, state, consistencyProofs = []) {
  if (!Array.isArray(sths) || sths.length === 0) {
    throw new Error("At least one mirror STH is required");
  }
  const observed = new Map();
  const byLog = new Map();
  for (const sth of sths) {
    await verifySTH(sth, trustedKeys);
    const key = `${sth.log_id}#${sth.tree_size}`;
    const normRoot = String(sth.root_hash).trim().toLowerCase();
    if (observed.has(key) && observed.get(key) !== normRoot) {
      throw new Error(`Split-view detected for log "${sth.log_id}" at tree size ${sth.tree_size}`);
    }
    observed.set(key, normRoot);
    if (!byLog.has(sth.log_id)) byLog.set(sth.log_id, []);
    byLog.get(sth.log_id).push({ ...sth, root_hash: normRoot });
  }

  // Index and verify all supplied consistency proofs.
  const proofMap = new Map();
  for (const proof of Array.isArray(consistencyProofs) ? consistencyProofs : []) {
    await verifyConsistencyProof(proof);
    const pk = `${proof.first_size}:${String(proof.first_root).trim().toLowerCase()}->${proof.second_size}:${String(proof.second_root).trim().toLowerCase()}`;
    proofMap.set(pk, true);
  }

  const prevEntries = state && state.entries && typeof state.entries === "object" ? state.entries : {};
  const staged = { ...prevEntries };

  for (const [logId, heads] of byLog.entries()) {
    const prev = prevEntries[logId];
    for (const sth of heads) {
      if (prev) {
        if (sth.tree_size < prev.tree_size) {
          throw new Error(`Rollback detected for log "${logId}": got ${sth.tree_size} < highest ${prev.tree_size}`);
        }
        if (sth.tree_size === prev.tree_size && sth.root_hash !== String(prev.root_hash).toLowerCase()) {
          throw new Error(`Conflicting root hash for log "${logId}" at tree size ${sth.tree_size}`);
        }
        if (sth.tree_size > prev.tree_size) {
          const pk = `${prev.tree_size}:${String(prev.root_hash).toLowerCase()}->${sth.tree_size}:${sth.root_hash}`;
          if (!proofMap.has(pk)) {
            throw new Error(`Missing consistency proof for log "${logId}" from ${prev.tree_size} to ${sth.tree_size}`);
          }
        }
      }
    }

    // Also require consistency proofs between distinct tree sizes within the batch.
    const uniqueSizes = [...new Map(heads.map((h) => [h.tree_size, h])).values()].sort((a, b) => a.tree_size - b.tree_size);
    for (let i = 0; i < uniqueSizes.length - 1; i += 1) {
      const a = uniqueSizes[i];
      const b = uniqueSizes[i + 1];
      const pk = `${a.tree_size}:${a.root_hash}->${b.tree_size}:${b.root_hash}`;
      if (!proofMap.has(pk)) {
        throw new Error(`Missing consistency proof for log "${logId}" from ${a.tree_size} to ${b.tree_size}`);
      }
    }

    const highest = uniqueSizes[uniqueSizes.length - 1];
    const cur = staged[logId];
    if (!cur || highest.tree_size > cur.tree_size) {
      staged[logId] = {
        tree_size: highest.tree_size,
        root_hash: highest.root_hash,
        timestamp: highest.timestamp,
        key_id: highest.key_id,
      };
    }
  }

  if (state) {
    state.entries = staged;
  }
  return true;
}
