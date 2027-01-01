// Client-side bundle verification: real SHA-256 entry digests and ECDSA
// P-256 signature checking via WebCrypto, matching tools/bundle (Go).
//
// The Go tool signs sha256(canonical JSON of entries, kid, public_key_pem,
// and rulepacks) with ECDSA ASN.1/DER. Here we rebuild the same canonical
// payload (Go struct field order, sorted map keys, omitempty, HTML
// escaping), convert the DER signature to the raw r||s form WebCrypto
// expects, and verify against configured publisher keys — never a key
// that arrives inside the bundle itself. A signed `expires_at` bounds how
// long a bundle is accepted, and pinning keys by `kid` lets a deployment
// trust the current and previous publisher keys while rotating.
export interface BundleManifest {
  entries: Record<string, string>;
  rulepacks: Array<{
    schema_version?: number;
    id: string;
    version?: string;
    status?: string;
    jurisdiction?: string;
    authority?: string;
    effective?: { from?: string; to?: string | null };
    inputs?: Array<{
      id: string;
      type: string;
      currency?: string;
      values?: string[];
      pii?: string;
      mutable?: boolean;
      ask?: string;
    }> | null;
    parameters?: Array<{
      id: string;
      type: string;
      currency?: string;
      values: Array<{ from: string; to?: string; value: unknown }> | null;
      source: string;
      clause: string;
    }> | null;
    derived?: Array<{ id: string; expr: string }> | null;
    criteria?: Array<{
      id: string;
      kind: string;
      when?: string;
      source: string;
      clause: string;
      reason_key?: string;
      text_key?: string;
    }> | null;
  }>;
  signature_hex: string;
  public_key_pem?: string;
  kid?: string;
  /** Signed RFC 3339 instant after which the bundle must be rejected. */
  expires_at?: string;
}

/** A publisher key trusted independently of any bundle. */
export interface PinnedPublisherKey {
  /** Must equal the bundle's signed `kid`. */
  kid: string;
  /** ECDSA P-256 SPKI public key PEM. */
  publicKeyPem: string;
  /**
   * Optional RFC 3339 instant after which this key is no longer trusted.
   * Set it on the previous key during a rotation so both keys verify until
   * the transition window closes.
   */
  retiresAt?: string;
}

/**
 * Trust configuration: a single PEM (the original form, any kid) or a list
 * of pinned publisher keys selected by kid.
 */
export type PublisherTrust = string | readonly PinnedPublisherKey[];

export interface VerifyOptions {
  /** Clock used for expiry checks; defaults to the current time. */
  now?: Date;
}

export interface BundleVerification {
  ok: boolean;
  errors: string[];
}

export interface ConfiguredBundleCheck {
  status: "verified" | "unverified" | "failed";
  errors: string[];
  rulepackCount: number;
}

/**
 * Optional client-side bundle check against externally configured publisher
 * keys. Never falls back to a public key embedded inside the bundle itself.
 * With pinned keys, the bundle's kid selects the key: an unpinned kid or a
 * retired key fails rather than trying other keys.
 */
export async function verifyConfiguredBundle(
  manifest: unknown,
  files: Record<string, Uint8Array | string>,
  trust?: PublisherTrust,
  options: VerifyOptions = {},
): Promise<ConfiguredBundleCheck> {
  const rulepackCount = isValidBundle(manifest) ? manifest.rulepacks.length : 0;
  if (typeof trust === "string" || trust === undefined) {
    const key = trust?.trim();
    if (!key) {
      return { status: "unverified", errors: [], rulepackCount };
    }
    const result = await verifyBundle(manifest, files, key, options);
    return { status: result.ok ? "verified" : "failed", errors: result.errors, rulepackCount };
  }
  if (trust.length === 0) {
    return { status: "unverified", errors: [], rulepackCount };
  }
  if (!isValidBundle(manifest)) {
    return { status: "failed", errors: ["bundle manifest is malformed"], rulepackCount };
  }
  const selected = selectPinnedKey(trust, manifest.kid ?? "", options.now ?? new Date());
  if ("error" in selected) {
    return { status: "failed", errors: [selected.error], rulepackCount };
  }
  const result = await verifyBundle(manifest, files, selected.key.publicKeyPem, options);
  return { status: result.ok ? "verified" : "failed", errors: result.errors, rulepackCount };
}

function selectPinnedKey(
  pins: readonly PinnedPublisherKey[],
  kid: string,
  now: Date,
): { key: PinnedPublisherKey } | { error: string } {
  const key = kid ? pins.find((pin) => pin.kid === kid) : undefined;
  if (!key) return { error: `bundle kid ${JSON.stringify(kid)} is not a pinned publisher key` };
  if (key.retiresAt !== undefined) {
    const retires = parseRfc3339(key.retiresAt);
    if (retires === null) return { error: `pinned key ${kid} has an invalid retiresAt` };
    if (now.getTime() >= retires) return { error: `pinned key ${kid} retired at ${key.retiresAt}` };
  }
  return { key };
}

/**
 * Build the trust configuration from deployment settings. A JSON array of
 * pinned keys takes precedence over the single-PEM setting; malformed
 * pinned-key JSON throws rather than silently disabling verification.
 */
export function configuredPublisherTrust(
  pinnedKeysJson?: string,
  singlePublicKeyPem?: string,
): PublisherTrust | undefined {
  const raw = pinnedKeysJson?.trim();
  if (raw) return parsePinnedPublisherKeys(raw);
  const pem = singlePublicKeyPem?.trim();
  return pem ? pem : undefined;
}

/**
 * Whether either trust setting is present, so the UI can enable bundle
 * import. Pinned keys alone are enough; malformed JSON still counts as
 * configured so the import fails loudly instead of looking disabled.
 */
export function isPublisherTrustConfigured(pinnedKeysJson?: string, singlePublicKeyPem?: string): boolean {
  return Boolean(pinnedKeysJson?.trim() || singlePublicKeyPem?.trim());
}

export function parsePinnedPublisherKeys(raw: string): PinnedPublisherKey[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("pinned publisher keys must be a JSON array");
  }
  if (!Array.isArray(data)) throw new Error("pinned publisher keys must be a JSON array");
  const seen = new Set<string>();
  return data.map((item, index) => {
    const entry = item as Partial<PinnedPublisherKey> | null;
    if (!entry || typeof entry !== "object") throw new Error(`pinned key ${index} is not an object`);
    const kid = typeof entry.kid === "string" ? entry.kid.trim() : "";
    const publicKeyPem = typeof entry.publicKeyPem === "string" ? entry.publicKeyPem.trim() : "";
    if (!kid) throw new Error(`pinned key ${index} needs a kid`);
    if (!publicKeyPem.includes("-----BEGIN PUBLIC KEY-----")) {
      throw new Error(`pinned key ${kid} needs a PEM publicKeyPem`);
    }
    if (seen.has(kid)) throw new Error(`pinned key ${kid} is listed twice`);
    seen.add(kid);
    if (entry.retiresAt !== undefined) {
      if (typeof entry.retiresAt !== "string" || parseRfc3339(entry.retiresAt) === null) {
        throw new Error(`pinned key ${kid} has an invalid retiresAt`);
      }
      return { kid, publicKeyPem, retiresAt: entry.retiresAt };
    }
    return { kid, publicKeyPem };
  });
}

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Parse a strict RFC 3339 timestamp to epoch ms, or null. Shape alone is not
 * enough: Date.parse silently rolls 2027-02-30 into March and 24:00 into the
 * next day, so calendar, clock and offset ranges are checked first.
 */
export function parseRfc3339(value: string): number | null {
  const m = RFC3339.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Reject a malformed or passed `expires_at`; absent means no expiry. */
export function bundleExpiryError(expiresAt: string | undefined, now: Date): string | null {
  if (expiresAt === undefined || expiresAt === "") return null;
  const at = parseRfc3339(expiresAt);
  if (at === null) return `bundle expires_at ${JSON.stringify(expiresAt)} is not an RFC 3339 time`;
  if (now.getTime() >= at) return `bundle expired at ${expiresAt}`;
  return null;
}

const HEX_64 = /^[0-9a-f]{64}$/i;

export function isValidBundle(data: unknown): data is BundleManifest {
  if (!data || typeof data !== "object") return false;
  const b = data as BundleManifest;
  if (!b.entries || typeof b.entries !== "object" || Array.isArray(b.entries)) return false;
  const digests = Object.values(b.entries);
  if (digests.length === 0 || !digests.every((d) => typeof d === "string" && HEX_64.test(d))) return false;
  if (!Array.isArray(b.rulepacks) || b.rulepacks.length === 0) return false;
  if (!b.rulepacks.every((r) => r && typeof r.id === "string" && r.id !== "")) return false;
  if (b.expires_at !== undefined && typeof b.expires_at !== "string") return false;
  return typeof b.signature_hex === "string" && /^[0-9a-f]+$/i.test(b.signature_hex);
}

/** Encode a string the way Go encoding/json does, including HTML escaping. */
export function goJSONString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function goJSONNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error("non-finite number in signed bundle payload");
  }
  return JSON.stringify(value);
}

function canonicalAny(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return goJSONNumber(value);
  if (typeof value === "string") return goJSONString(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalAny(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${goJSONString(key)}:${canonicalAny(record[key])}`).join(",")}}`;
  }
  throw new Error(`unsupported value in signed bundle payload: ${typeof value}`);
}

function canonicalStringSlice(values: string[] | null | undefined, omitEmpty: boolean): string | null {
  if (values == null || values.length === 0) return omitEmpty ? null : values == null ? "null" : "[]";
  return `[${values.map((value) => goJSONString(value)).join(",")}]`;
}

function canonicalEntries(entries: Record<string, string>): string {
  const keys = Object.keys(entries).sort();
  return `{${keys.map((key) => `${goJSONString(key)}:${goJSONString(entries[key])}`).join(",")}}`;
}

/** Canonical signed payload: Go json.Marshal of a map (sorted keys). */
export function canonicalEntriesPayload(entries: Record<string, string>): string {
  return canonicalEntries(entries);
}

function canonicalEffective(effective: { from?: string; to?: string | null } | undefined): string {
  const from = goJSONString(effective?.from ?? "");
  if (effective?.to == null) return `{"from":${from}}`;
  return `{"from":${from},"to":${goJSONString(effective.to)}}`;
}

function canonicalInput(input: NonNullable<BundleManifest["rulepacks"][number]["inputs"]>[number]): string {
  const parts = [`"id":${goJSONString(input.id ?? "")}`, `"type":${goJSONString(input.type ?? "")}`];
  if (input.currency) parts.push(`"currency":${goJSONString(input.currency)}`);
  const values = canonicalStringSlice(input.values, true);
  if (values) parts.push(`"values":${values}`);
  if (input.pii) parts.push(`"pii":${goJSONString(input.pii)}`);
  if (input.mutable) parts.push(`"mutable":true`);
  if (input.ask) parts.push(`"ask":${goJSONString(input.ask)}`);
  return `{${parts.join(",")}}`;
}

function canonicalParameterValue(value: { from: string; to?: string; value: unknown }): string {
  const parts = [`"from":${goJSONString(value.from ?? "")}`];
  if (value.to) parts.push(`"to":${goJSONString(value.to)}`);
  parts.push(`"value":${canonicalAny(value.value)}`);
  return `{${parts.join(",")}}`;
}

function canonicalParameter(
  parameter: NonNullable<BundleManifest["rulepacks"][number]["parameters"]>[number],
): string {
  const parts = [`"id":${goJSONString(parameter.id ?? "")}`, `"type":${goJSONString(parameter.type ?? "")}`];
  if (parameter.currency) parts.push(`"currency":${goJSONString(parameter.currency)}`);
  const values =
    parameter.values == null
      ? "null"
      : `[${parameter.values.map((value) => canonicalParameterValue(value)).join(",")}]`;
  parts.push(`"values":${values}`);
  parts.push(`"source":${goJSONString(parameter.source ?? "")}`);
  parts.push(`"clause":${goJSONString(parameter.clause ?? "")}`);
  return `{${parts.join(",")}}`;
}

function canonicalDerived(derived: { id: string; expr: string }): string {
  return `{"id":${goJSONString(derived.id ?? "")},"expr":${goJSONString(derived.expr ?? "")}}`;
}

function canonicalCriterion(
  criterion: NonNullable<BundleManifest["rulepacks"][number]["criteria"]>[number],
): string {
  const parts = [`"id":${goJSONString(criterion.id ?? "")}`, `"kind":${goJSONString(criterion.kind ?? "")}`];
  if (criterion.when) parts.push(`"when":${goJSONString(criterion.when)}`);
  parts.push(`"source":${goJSONString(criterion.source ?? "")}`);
  parts.push(`"clause":${goJSONString(criterion.clause ?? "")}`);
  if (criterion.reason_key) parts.push(`"reason_key":${goJSONString(criterion.reason_key)}`);
  if (criterion.text_key) parts.push(`"text_key":${goJSONString(criterion.text_key)}`);
  return `{${parts.join(",")}}`;
}

function canonicalObjectSlice<T>(
  values: T[] | null | undefined,
  encode: (value: T) => string,
  omitEmpty: boolean,
): string | null {
  if (values == null || values.length === 0) return omitEmpty ? null : values == null ? "null" : "[]";
  return `[${values.map((value) => encode(value)).join(",")}]`;
}

function canonicalRulepack(rulepack: BundleManifest["rulepacks"][number]): string {
  const parts = [
    `"schema_version":${goJSONNumber(rulepack.schema_version ?? 0)}`,
    `"id":${goJSONString(rulepack.id ?? "")}`,
    `"version":${goJSONString(rulepack.version ?? "")}`,
    `"status":${goJSONString(rulepack.status ?? "")}`,
    `"jurisdiction":${goJSONString(rulepack.jurisdiction ?? "")}`,
    `"authority":${goJSONString(rulepack.authority ?? "")}`,
    `"effective":${canonicalEffective(rulepack.effective)}`,
    `"inputs":${canonicalObjectSlice(rulepack.inputs, canonicalInput, false)}`,
  ];
  const parameters = canonicalObjectSlice(rulepack.parameters, canonicalParameter, true);
  if (parameters) parts.push(`"parameters":${parameters}`);
  const derived = canonicalObjectSlice(rulepack.derived, canonicalDerived, true);
  if (derived) parts.push(`"derived":${derived}`);
  parts.push(`"criteria":${canonicalObjectSlice(rulepack.criteria, canonicalCriterion, false)}`);
  return `{${parts.join(",")}}`;
}

function compareRulepacks(a: BundleManifest["rulepacks"][number], b: BundleManifest["rulepacks"][number]): number {
  const idA = a.id ?? "";
  const idB = b.id ?? "";
  if (idA !== idB) return idA < idB ? -1 : 1;
  const versionA = a.version ?? "";
  const versionB = b.version ?? "";
  if (versionA !== versionB) return versionA < versionB ? -1 : 1;
  return 0;
}

/**
 * Canonical signed payload matching tools/bundle:
 * json.Marshal({entries, expires_at (omitempty), kid, public_key_pem, rulepacks}).
 */
export function canonicalSignedPayload(manifest: BundleManifest): string {
  const rulepacks = [...manifest.rulepacks].sort(compareRulepacks);
  return `{${[
    `"entries":${canonicalEntries(manifest.entries)}`,
    ...(manifest.expires_at ? [`"expires_at":${goJSONString(manifest.expires_at)}`] : []),
    `"kid":${goJSONString(manifest.kid ?? "")}`,
    `"public_key_pem":${goJSONString(manifest.public_key_pem ?? "")}`,
    `"rulepacks":[${rulepacks.map((rulepack) => canonicalRulepack(rulepack)).join(",")}]`,
  ].join(",")}}`;
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) {
    throw new Error("invalid hex string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Convert an ECDSA ASN.1/DER signature (Go SignASN1) to raw r||s. */
export function derSignatureToRaw(der: Uint8Array): Uint8Array {
  let offset = 0;
  const readLength = (): number => {
    const first = der[offset++];
    if (first < 0x80) return first;
    const count = first & 0x7f;
    let length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | der[offset++];
    return length;
  };
  if (der[offset++] !== 0x30) throw new Error("signature is not a DER sequence");
  readLength();
  const readInteger = (): Uint8Array => {
    if (der[offset++] !== 0x02) throw new Error("signature integer missing");
    const length = readLength();
    let value = der.slice(offset, offset + length);
    offset += length;
    while (value.length > 32 && value[0] === 0) value = value.slice(1);
    if (value.length > 32) throw new Error("signature integer too large for P-256");
    const padded = new Uint8Array(32);
    padded.set(value, 32 - value.length);
    return padded;
  };
  const raw = new Uint8Array(64);
  raw.set(readInteger(), 0);
  raw.set(readInteger(), 32);
  return raw;
}

async function importPublicKey(key: CryptoKey | string): Promise<CryptoKey> {
  if (typeof key !== "string") {
    const algorithm = key.algorithm as EcKeyAlgorithm;
    if (algorithm.name !== "ECDSA" || algorithm.namedCurve !== "P-256") {
      throw new Error("verification key must use ECDSA P-256");
    }
    return key;
  }
  const base64 = key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey(
    "spki",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Verify a bundle end to end. `files` maps entry paths to their raw
 * contents; every entry must be present and hash to its recorded
 * digest, entries and rulepacks must not diverge in count, the signed
 * `expires_at` (if any) must not have passed, and the signature must
 * verify against the configured public key.
 */
export async function verifyBundle(
  data: unknown,
  files: Record<string, Uint8Array | string>,
  publicKey: CryptoKey | string,
  options: VerifyOptions = {},
): Promise<BundleVerification> {
  const errors: string[] = [];
  if (!isValidBundle(data)) {
    return { ok: false, errors: ["bundle manifest is malformed"] };
  }
  const expiry = bundleExpiryError(data.expires_at, options.now ?? new Date());
  if (expiry) errors.push(expiry);
  if (Object.keys(data.entries).length !== data.rulepacks.length) {
    errors.push(
      `entries (${Object.keys(data.entries).length}) and rulepacks (${data.rulepacks.length}) diverge`,
    );
  }
  const seenPairs = new Set<string>();
  for (const rulepack of data.rulepacks) {
    const pair = `${rulepack.id}\0${rulepack.version ?? ""}`;
    if (seenPairs.has(pair)) {
      errors.push(`duplicate rulepack id ${rulepack.id} version ${rulepack.version ?? ""}`);
    }
    seenPairs.add(pair);
  }
  for (const [path, expected] of Object.entries(data.entries)) {
    const content = files[path];
    if (content === undefined) {
      errors.push(`missing file for entry ${path}`);
      continue;
    }
    const actual = await sha256Hex(content);
    if (actual !== expected.toLowerCase()) {
      errors.push(`digest mismatch for ${path}: manifest ${expected}, actual ${actual}`);
    }
  }
  try {
    const key = await importPublicKey(publicKey);
    // WebCrypto hashes with SHA-256 itself, matching Go signing the
    // SHA-256 digest of this same canonical payload.
    const payload = new TextEncoder().encode(canonicalSignedPayload(data));
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      derSignatureToRaw(hexToBytes(data.signature_hex)),
      payload,
    );
    if (!valid) errors.push("ECDSA P-256 signature verification failed");
  } catch (err) {
    errors.push(`signature verification error: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { ok: errors.length === 0, errors };
}
