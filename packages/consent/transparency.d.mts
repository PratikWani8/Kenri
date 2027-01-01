export interface SignedTreeHead {
  log_id: string;
  tree_size: number;
  root_hash: string;
  timestamp: string;
  key_id: string;
  signature_hex: string;
}

export interface InclusionProof {
  leaf_index: number;
  tree_size: number;
  hashes: string[];
}

export interface ConsistencyProof {
  first_size: number;
  second_size: number;
  first_root: string;
  second_root: string;
  hashes: string[];
}

export interface LogStateEntry {
  tree_size: number;
  root_hash: string;
  timestamp: string;
  key_id: string;
}

export interface LogState {
  entries: Record<string, LogStateEntry>;
}

export function hashLeaf(data: Uint8Array | string): Promise<Uint8Array>;
export function hashNode(left: Uint8Array, right: Uint8Array): Promise<Uint8Array>;
export function merkleRoot(leaves: Array<Uint8Array | string>): Promise<string>;
export function canonicalSTHPayload(sth: SignedTreeHead): Uint8Array;
export function verifySTH(
  sth: SignedTreeHead,
  trustedKeys: Map<string, CryptoKey> | Record<string, CryptoKey>,
): Promise<boolean>;
export function verifyInclusionProof(
  leaf: Uint8Array | string,
  proof: InclusionProof,
  expectedRootHex: string,
): Promise<boolean>;
export function buildConsistencyProof(
  leaves: Array<Uint8Array | string>,
  firstSize: number,
): Promise<ConsistencyProof>;
export function verifyConsistencyProof(proof: ConsistencyProof): Promise<boolean>;
export function checkAndAdvanceLogState(state: LogState, sth: SignedTreeHead): LogState;
export function verifyFederatedMirrors(
  sths: SignedTreeHead[],
  trustedKeys: Map<string, CryptoKey> | Record<string, CryptoKey>,
  state?: LogState,
  consistencyProofs?: ConsistencyProof[],
): Promise<boolean>;
