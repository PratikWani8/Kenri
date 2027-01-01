import { verifyConfiguredBundle, type BundleManifest, type PublisherTrust } from "./bundle-verify.ts";
import type { LiveProgram, ProgramSearchParams, ProgramSearchResult } from "./cloud-programs.ts";

// The ECDSA signature covers only the manifest (entries, expires_at, kid,
// public_key_pem, rulepacks) and, through entry digests, the rulepack
// files. The envelope fields region, exported_at, and wasm_base64 are
// NOT authenticated: never display region as verified, and never store
// or execute an imported WASM payload unless its SHA-256 matches the
// configured digest. Everything the offline catalog and checker show
// is derived from the signed rulepacks.
export interface RegionalBundle {
  format: "kenri-regional-bundle/v1";
  /** Unauthenticated envelope label, kept only for export round-trips. */
  region: string;
  /** Unauthenticated envelope timestamp. */
  exported_at: string;
  manifest: BundleManifest;
  files: Record<string, string>;
  /** Unauthenticated unless verified against the configured digest. */
  wasm_base64?: string;
}

export type WasmSource = "verified-digest" | "same-origin";

export interface CachedRegionalBundle extends RegionalBundle {
  id: string;
  last_synced_at: string;
  /** Scoped to the signed manifest and its files, not the envelope. */
  verification_status: "manifest-verified";
  /** How the stored WASM bytes earned trust; absent means no usable WASM. */
  wasm_source?: WasmSource;
}

export const REGIONAL_BUNDLES_CHANGED_EVENT = "kenri:regional-bundles-changed";
export const BUNDLE_PROGRAM_ID_PREFIX = "bundle:";

export function parseRegionalBundle(value: unknown): RegionalBundle {
  if (!value || typeof value !== "object") throw new Error("Regional bundle must be a JSON object.");
  const b = value as Partial<RegionalBundle>;
  if (b.format !== "kenri-regional-bundle/v1") throw new Error("Unsupported regional bundle format.");
  if (!b.region?.trim()) throw new Error("Regional bundle is missing its region.");
  if (!b.exported_at || Number.isNaN(Date.parse(b.exported_at))) throw new Error("Regional bundle has an invalid export time.");
  if (!b.manifest || typeof b.manifest !== "object") throw new Error("Regional bundle is missing its signed manifest.");
  if (!b.files || typeof b.files !== "object" || Array.isArray(b.files)) throw new Error("Regional bundle is missing its rulepack files.");
  for (const [path, content] of Object.entries(b.files)) {
    if (typeof content !== "string") throw new Error(`Regional bundle file ${path} is not text.`);
  }
  if (b.wasm_base64 !== undefined && typeof b.wasm_base64 !== "string") throw new Error("Cached WASM payload is invalid.");
  return b as RegionalBundle;
}

export async function verifyRegionalBundle(bundle: RegionalBundle, trust?: PublisherTrust) {
  const result = await verifyConfiguredBundle(bundle.manifest, bundle.files, trust);
  if (result.status !== "verified") {
    const detail = result.errors.length ? `: ${result.errors.join("; ")}` : " (no configured public key)";
    throw new Error(`Regional bundle verification ${result.status}${detail}`);
  }
  return result;
}

/** Jurisdictions from the signed rulepacks; the envelope region is untrusted. */
export function signedBundleRegion(bundle: RegionalBundle): string {
  const jurisdictions = [...new Set(bundle.manifest.rulepacks.map((r) => r.jurisdiction?.trim()).filter(Boolean))];
  return jurisdictions.length ? jurisdictions.join(", ") : "Regional bundle";
}

/** Only files declared in the signed manifest entries are authenticated. */
function declaredFiles(bundle: RegionalBundle): Record<string, string> {
  const files: Record<string, string> = {};
  for (const path of Object.keys(bundle.manifest.entries ?? {})) {
    if (typeof bundle.files[path] === "string") files[path] = bundle.files[path];
  }
  return files;
}

export function cacheRegionalBundle(
  bundle: RegionalBundle,
  lastSyncedAt = new Date().toISOString(),
  wasm?: { base64: string; source: WasmSource },
): CachedRegionalBundle {
  const { wasm_base64: _unauthenticated, ...rest } = bundle;
  // Identity comes from the signed entries, never the unauthenticated
  // envelope region or export time, and undeclared files are dropped.
  const identity = Object.entries(bundle.manifest.entries ?? {})
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, digest]) => `${path}=${digest}`)
    .join(",");
  return {
    ...rest,
    files: declaredFiles(bundle),
    ...(wasm ? { wasm_base64: wasm.base64, wasm_source: wasm.source } : {}),
    id: `${bundle.manifest.kid ?? "bundle"}:${identity}`,
    last_synced_at: lastSyncedAt,
    verification_status: "manifest-verified",
  };
}

export function serializeRegionalBundle(bundle: RegionalBundle & { wasm_source?: WasmSource }): string {
  const { format, exported_at, manifest, wasm_base64, wasm_source } = bundle;
  // Export the signed region and declared files only, so an edited
  // envelope label or undeclared payload cannot propagate as verified.
  // Only export WASM that earned trust here; the receiver re-verifies
  // it against its own configured digest before storing or running it.
  const trustedWasm = wasm_base64 && wasm_source ? wasm_base64 : undefined;
  return JSON.stringify({ format, region: signedBundleRegion(bundle), exported_at, manifest, files: declaredFiles(bundle), ...(trustedWasm ? { wasm_base64: trustedWasm } : {}) }, null, 2);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * An imported WASM payload is unauthenticated envelope data. Keep it
 * only when a digest is configured and the bytes match it exactly.
 */
export async function verifiedImportedWasm(
  bundle: RegionalBundle,
  expectedSha256?: string,
): Promise<{ base64: string; source: WasmSource } | undefined> {
  const expected = expectedSha256?.trim().toLowerCase();
  if (!bundle.wasm_base64 || !expected || !/^[0-9a-f]{64}$/.test(expected)) return undefined;
  try {
    const bytes = base64ToBytes(bundle.wasm_base64);
    if ((await sha256Hex(bytes)) !== expected) return undefined;
  } catch {
    return undefined;
  }
  return { base64: bundle.wasm_base64, source: "verified-digest" };
}

/**
 * Optional same-origin WASM download, bounded by a deadline covering
 * both the request and the body read so a stalled response can never
 * delay saving an already verified bundle. Returns undefined on any
 * failure, timeout, or digest mismatch.
 */
export async function downloadSameOriginWasm(
  timeoutMs = 5000,
  expectedSha256?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ base64: string; source: WasmSource } | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl("/kenri.wasm", { signal: controller.signal });
    if (!response.ok) return undefined;
    const bytes = new Uint8Array(await response.arrayBuffer());
    const expected = expectedSha256?.trim().toLowerCase();
    if (expected) {
      if (!/^[0-9a-f]{64}$/.test(expected) || (await sha256Hex(bytes)) !== expected) return undefined;
      return { base64: bytesToBase64(bytes), source: "verified-digest" };
    }
    return { base64: bytesToBase64(bytes), source: "same-origin" };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function humanize(id: string): string {
  const words = id.replace(/[_-]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

/**
 * Offline catalog entries derived solely from the signed rulepacks, in
 * the same shape the Supabase directory returns, so the catalog and
 * /programs/detail checker work without any cached API response.
 */
export function bundlePrograms(bundle: CachedRegionalBundle): LiveProgram[] {
  return bundle.manifest.rulepacks.map((rulepack) => {
    const questions: NonNullable<LiveProgram["questions_spec"]> = {};
    for (const input of rulepack.inputs ?? []) {
      if (["bool", "int", "money", "date"].includes(input.type)) {
        questions[input.id] = { label: humanize(input.id) };
      }
    }
    const published = rulepack.effective?.from && /^\d{4}-\d{2}-\d{2}$/.test(rulepack.effective.from)
      ? rulepack.effective.from
      : bundle.last_synced_at.slice(0, 10);
    return {
      id: `${BUNDLE_PROGRAM_ID_PREFIX}${rulepack.id}`,
      slug: rulepack.id,
      title: rulepack.id,
      region: rulepack.jurisdiction?.trim() || signedBundleRegion(bundle),
      category: "Regional bundle",
      authority: rulepack.authority?.trim() || "Regional bundle",
      description: `Offline rulepack ${rulepack.id}${rulepack.version ? ` ${rulepack.version}` : ""} from a verified regional bundle.`,
      source: "",
      published_at: published,
      questions_spec: questions,
      rulepack_spec: rulepack as unknown as Record<string, unknown>,
    };
  });
}

function matchesFilters(program: LiveProgram, params: ProgramSearchParams): boolean {
  const query = params.query?.trim().toLowerCase();
  if (query && !`${program.title} ${program.description} ${program.authority} ${program.region}`.toLowerCase().includes(query)) return false;
  if (params.region && program.region !== params.region) return false;
  if (params.category && program.category !== params.category) return false;
  if (params.hasCheck && !(program.questions_spec && Object.keys(program.questions_spec).length)) return false;
  return true;
}

export function searchBundlePrograms(
  bundles: CachedRegionalBundle[],
  params: ProgramSearchParams = {},
): ProgramSearchResult {
  const all = bundles.flatMap(bundlePrograms);
  const programs = all.filter((program) => matchesFilters(program, params));
  return {
    programs,
    total_count: programs.length,
    catalog_count: all.length,
    facets: {
      regions: [...new Set(all.map((p) => p.region))].sort(),
      categories: [...new Set(all.map((p) => p.category))].sort(),
    },
    has_more: false,
    next_cursor: null,
    fromCache: true,
  };
}

/**
 * Merge offline bundle programs into a directory result. Supabase stays
 * the directory source: a live listing with the same slug wins, bundle
 * entries only fill gaps so imported programs are reachable offline.
 */
export function mergeBundlePrograms(
  result: ProgramSearchResult,
  bundles: CachedRegionalBundle[],
  params: ProgramSearchParams = {},
): ProgramSearchResult {
  if (!bundles.length) return result;
  const liveSlugs = new Set(result.programs.map((p) => p.slug).filter(Boolean));
  const extra = searchBundlePrograms(bundles, params).programs.filter((p) => !liveSlugs.has(p.slug));
  if (!extra.length) {
    return {
      ...result,
      facets: {
        regions: [...new Set([...result.facets.regions, ...searchBundlePrograms(bundles).facets.regions])].sort(),
        categories: [...new Set([...result.facets.categories, ...searchBundlePrograms(bundles).facets.categories])].sort(),
      },
    };
  }
  const bundleFacets = searchBundlePrograms(bundles).facets;
  return {
    ...result,
    programs: [...result.programs, ...extra],
    total_count: result.total_count + extra.length,
    catalog_count: result.catalog_count + extra.length,
    facets: {
      regions: [...new Set([...result.facets.regions, ...bundleFacets.regions])].sort(),
      categories: [...new Set([...result.facets.categories, ...bundleFacets.categories])].sort(),
    },
  };
}

export function findBundleProgram(
  bundles: CachedRegionalBundle[],
  idOrSlug: string,
): LiveProgram | null {
  const slug = idOrSlug.startsWith(BUNDLE_PROGRAM_ID_PREFIX)
    ? idOrSlug.slice(BUNDLE_PROGRAM_ID_PREFIX.length)
    : idOrSlug;
  for (const bundle of bundles) {
    const program = bundlePrograms(bundle).find((p) => p.slug === slug);
    if (program) return program;
  }
  return null;
}

/** Newest trusted stored WASM payload, for the offline checker loader. */
export function trustedBundleWasm(bundles: CachedRegionalBundle[]): Uint8Array | undefined {
  const candidates = bundles
    .filter((b) => b.wasm_base64 && b.wasm_source)
    .sort((a, b) => b.last_synced_at.localeCompare(a.last_synced_at));
  for (const candidate of candidates) {
    try {
      return base64ToBytes(candidate.wasm_base64!);
    } catch {
      // Skip a corrupt payload and try the next bundle.
    }
  }
  return undefined;
}
