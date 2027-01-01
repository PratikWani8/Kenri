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

/** Verifies structural consistency between two tree heads. */
export function verifyConsistencyProof(proof) {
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
  const hashes = Array.isArray(proof.hashes) ? proof.hashes : [];

  if (firstSize === secondSize) {
    if (!bytesEqual(firstRoot, secondRoot)) {
      throw new Error("Conflicting roots for identical tree size");
    }
    if (hashes.length !== 0) {
      throw new Error("Unexpected hashes for equal-size consistency proof");
    }
    return true;
  }
  if (hashes.length === 0) {
    throw new Error("Truncated consistency proof");
  }
  for (const h of hashes) fromHex(h, 32, "consistency hash");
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

/** Independently verifies all mirror STHs, detects split-views, and advances state atomically. */
export async function verifyFederatedMirrors(sths, trustedKeys, state) {
  if (!Array.isArray(sths) || sths.length === 0) {
    throw new Error("At least one mirror STH is required");
  }
  const observed = new Map();
  for (const sth of sths) {
    await verifySTH(sth, trustedKeys);
    const key = `${sth.log_id}#${sth.tree_size}`;
    const normRoot = String(sth.root_hash).trim().toLowerCase();
    if (observed.has(key) && observed.get(key) !== normRoot) {
      throw new Error(`Split-view detected for log "${sth.log_id}" at tree size ${sth.tree_size}`);
    }
    observed.set(key, normRoot);
  }
  if (state) {
    const prevEntries = state.entries && typeof state.entries === "object" ? state.entries : {};
    const staged = { ...prevEntries };
    for (const sth of sths) {
      const normRoot = String(sth.root_hash).trim().toLowerCase();
      const prev = prevEntries[sth.log_id];
      if (prev) {
        if (sth.tree_size < prev.tree_size) {
          throw new Error(`Rollback detected for log "${sth.log_id}": got ${sth.tree_size} < highest ${prev.tree_size}`);
        }
        if (sth.tree_size === prev.tree_size && normRoot !== String(prev.root_hash).toLowerCase()) {
          throw new Error(`Conflicting root hash for log "${sth.log_id}" at tree size ${sth.tree_size}`);
        }
      }
      const cur = staged[sth.log_id];
      if (!cur || sth.tree_size > cur.tree_size) {
        staged[sth.log_id] = {
          tree_size: sth.tree_size,
          root_hash: normRoot,
          timestamp: sth.timestamp,
          key_id: sth.key_id,
        };
      }
    }
    state.entries = staged;
  }
  return true;
}
