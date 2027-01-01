import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bundleExpiryError,
  canonicalSignedPayload,
  configuredPublisherTrust,
  isPublisherTrustConfigured,
  parseRfc3339,
  parsePinnedPublisherKeys,
  verifyBundle,
  verifyConfiguredBundle,
} from "../src/lib/bundle-verify.ts";
import { verifyRegionalBundle } from "../src/lib/regional-bundle.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const NOW = new Date("2027-01-15T00:00:00Z");

function publisherKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { privateKey, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) };
}

// Synthetic bundle signed like tools/bundle: ECDSA ASN.1 over
// sha256(canonical signed payload).
function signedBundle(key, { kid = "publisher-2027", expiresAt } = {}) {
  const files = { "rulepacks/in/example/0.1.0.yaml": "id: in.example\n" };
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const bundle = {
    entries,
    rulepacks: [{ id: "in.example", version: "0.1.0" }],
    kid,
    public_key_pem: key.publicKeyPem,
    signature_hex: "",
  };
  if (expiresAt !== undefined) bundle.expires_at = expiresAt;
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: key.privateKey,
    dsaEncoding: "der",
  }).toString("hex");
  return { bundle, files };
}

test("canonical payload places expires_at after entries and omits it when absent", () => {
  const key = publisherKey();
  const { bundle } = signedBundle(key, { expiresAt: "2027-02-01T00:00:00Z" });
  const payload = canonicalSignedPayload(bundle);
  assert.match(payload, /^\{"entries":\{[^}]*\},"expires_at":"2027-02-01T00:00:00Z","kid":"publisher-2027","public_key_pem":/);

  const { bundle: legacy } = signedBundle(key);
  assert.equal(canonicalSignedPayload(legacy).includes("expires_at"), false);
});

test("unexpired bundle verifies; expired, malformed and extended expiries are rejected", async () => {
  const key = publisherKey();
  const { bundle, files } = signedBundle(key, { expiresAt: "2027-02-01T00:00:00Z" });
  assert.deepEqual(await verifyBundle(bundle, files, key.publicKeyPem, { now: NOW }), { ok: true, errors: [] });

  const expired = await verifyBundle(bundle, files, key.publicKeyPem, { now: new Date("2027-02-01T00:00:00Z") });
  assert.equal(expired.ok, false);
  assert.match(expired.errors.join("\n"), /bundle expired at 2027-02-01T00:00:00Z/);

  // A mirror cannot extend the expiry: the field is signed.
  const extended = { ...bundle, expires_at: "2099-01-01T00:00:00Z" };
  const result = await verifyBundle(extended, files, key.publicKeyPem, { now: NOW });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);

  // Nor strip it to make the bundle never expire.
  const { expires_at: _dropped, ...stripped } = bundle;
  const strippedResult = await verifyBundle(stripped, files, key.publicKeyPem, { now: NOW });
  assert.equal(strippedResult.ok, false);
  assert.match(strippedResult.errors.join("\n"), /signature verification failed/);

  for (const bad of [
    "2027-02-01",
    "2027-02-01 00:00:00Z",
    "tomorrow",
    "2027-13-01T00:00:00Z",
    // Date.parse would silently roll these into a different instant.
    "2027-02-30T00:00:00Z",
    "2027-02-29T00:00:00Z",
    "2027-04-31T00:00:00Z",
    "2027-02-28T24:00:00Z",
    "2027-02-28T23:60:00Z",
    "2027-02-28T23:59:60Z",
    "2027-02-28T00:00:00+24:00",
    "2027-02-28T00:00:00+00:60",
  ]) {
    assert.match(bundleExpiryError(bad, NOW) ?? "", /not an RFC 3339 time/, bad);
  }
  assert.equal(bundleExpiryError(undefined, NOW), null);
  // Valid leap day, offsets at their maximum, and fractional seconds still parse.
  assert.equal(parseRfc3339("2028-02-29T00:00:00Z"), Date.UTC(2028, 1, 29));
  assert.equal(parseRfc3339("2027-02-28T23:59:59+23:59"), Date.UTC(2027, 1, 28, 0, 0, 59));
  assert.equal(parseRfc3339("2027-02-28T00:00:00.250-05:30"), Date.UTC(2027, 1, 28, 5, 30, 0, 250));
  assert.equal(bundleExpiryError("2027-01-15T05:30:01+05:30", NOW), null);
  assert.match(bundleExpiryError("2027-01-15T05:30:00+05:30", NOW) ?? "", /expired/);
});

test("pinned keys select by kid and reject an unpinned kid even when its embedded key matches", async () => {
  const current = publisherKey();
  const { bundle, files } = signedBundle(current, { kid: "publisher-2027" });

  const pins = [{ kid: "publisher-2027", publicKeyPem: current.publicKeyPem }];
  assert.deepEqual(await verifyConfiguredBundle(bundle, files, pins, { now: NOW }), {
    status: "verified",
    errors: [],
    rulepackCount: 1,
  });

  const otherKid = await verifyConfiguredBundle(bundle, files, [{ kid: "publisher-2026", publicKeyPem: current.publicKeyPem }], { now: NOW });
  assert.equal(otherKid.status, "failed");
  assert.match(otherKid.errors.join("\n"), /"publisher-2027" is not a pinned publisher key/);

  // The pinned kid with a different key fails the signature check.
  const stranger = publisherKey();
  const wrongKey = await verifyConfiguredBundle(bundle, files, [{ kid: "publisher-2027", publicKeyPem: stranger.publicKeyPem }], { now: NOW });
  assert.equal(wrongKey.status, "failed");
  assert.match(wrongKey.errors.join("\n"), /signature verification failed/);

  // A bundle with no kid cannot match any pinned key.
  const { bundle: noKid, files: noKidFiles } = signedBundle(current, { kid: "" });
  const noKidResult = await verifyConfiguredBundle(noKid, noKidFiles, pins, { now: NOW });
  assert.equal(noKidResult.status, "failed");
  assert.match(noKidResult.errors.join("\n"), /not a pinned publisher key/);

  assert.deepEqual(await verifyConfiguredBundle(bundle, files, [], { now: NOW }), {
    status: "unverified",
    errors: [],
    rulepackCount: 1,
  });
});

test("key rotation: previous key verifies until retiresAt, then only the new key is trusted", async () => {
  const previous = publisherKey();
  const next = publisherKey();
  const oldBundle = signedBundle(previous, { kid: "publisher-2026" });
  const newBundle = signedBundle(next, { kid: "publisher-2027" });
  const pins = [
    { kid: "publisher-2026", publicKeyPem: previous.publicKeyPem, retiresAt: "2027-02-01T00:00:00Z" },
    { kid: "publisher-2027", publicKeyPem: next.publicKeyPem },
  ];

  for (const { bundle, files } of [oldBundle, newBundle]) {
    const result = await verifyConfiguredBundle(bundle, files, pins, { now: NOW });
    assert.equal(result.status, "verified", result.errors.join("\n"));
  }

  const after = new Date("2027-02-01T00:00:00Z");
  const retired = await verifyConfiguredBundle(oldBundle.bundle, oldBundle.files, pins, { now: after });
  assert.equal(retired.status, "failed");
  assert.match(retired.errors.join("\n"), /pinned key publisher-2026 retired at 2027-02-01T00:00:00Z/);
  const stillOk = await verifyConfiguredBundle(newBundle.bundle, newBundle.files, pins, { now: after });
  assert.equal(stillOk.status, "verified");

  // A new-kid bundle signed by the retiring key is not accepted as the new publisher.
  const impostor = signedBundle(previous, { kid: "publisher-2027" });
  const impostorResult = await verifyConfiguredBundle(impostor.bundle, impostor.files, pins, { now: NOW });
  assert.equal(impostorResult.status, "failed");
  assert.match(impostorResult.errors.join("\n"), /signature verification failed/);
});

test("parsePinnedPublisherKeys validates deployment config and fails closed", () => {
  const { publicKeyPem } = publisherKey();
  const json = JSON.stringify([
    { kid: " publisher-2027 ", publicKeyPem },
    { kid: "publisher-2026", publicKeyPem, retiresAt: "2027-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(parsePinnedPublisherKeys(json), [
    { kid: "publisher-2027", publicKeyPem: publicKeyPem.trim() },
    { kid: "publisher-2026", publicKeyPem: publicKeyPem.trim(), retiresAt: "2027-02-01T00:00:00Z" },
  ]);
  const cases = [
    ["not json", /JSON array/],
    ['{"kid":"a"}', /JSON array/],
    ["[null]", /not an object/],
    [JSON.stringify([{ publicKeyPem }]), /needs a kid/],
    [JSON.stringify([{ kid: "a", publicKeyPem: "abc" }]), /needs a PEM/],
    [JSON.stringify([{ kid: "a", publicKeyPem }, { kid: "a", publicKeyPem }]), /listed twice/],
    [JSON.stringify([{ kid: "a", publicKeyPem, retiresAt: "2027-02-01" }]), /invalid retiresAt/],
    [JSON.stringify([{ kid: "a", publicKeyPem, retiresAt: "2027-02-30T00:00:00Z" }]), /invalid retiresAt/],
    [JSON.stringify([{ kid: "a", publicKeyPem, retiresAt: "2027-02-28T24:00:00Z" }]), /invalid retiresAt/],
  ];
  for (const [raw, pattern] of cases) {
    assert.throws(() => parsePinnedPublisherKeys(raw), pattern, raw);
  }

  // Pinned keys win over the single PEM; either alone works; neither is unverified.
  assert.equal(Array.isArray(configuredPublisherTrust(json, publicKeyPem)), true);
  assert.equal(configuredPublisherTrust("", ` ${publicKeyPem} `), publicKeyPem.trim());
  assert.equal(configuredPublisherTrust(undefined, undefined), undefined);
  assert.throws(() => configuredPublisherTrust("[", publicKeyPem), /JSON array/);

  // The import UI is enabled by pinned keys alone, not only the single PEM.
  assert.equal(isPublisherTrustConfigured(json, undefined), true);
  assert.equal(isPublisherTrustConfigured(undefined, publicKeyPem), true);
  assert.equal(isPublisherTrustConfigured("[", undefined), true, "malformed pins must fail on import, not hide it");
  assert.equal(isPublisherTrustConfigured(" ", ""), false);
  assert.equal(isPublisherTrustConfigured(undefined, undefined), false);
});

test("regional bundle import honours pinned keys and expiry", async () => {
  const key = publisherKey();
  const { bundle, files } = signedBundle(key, { kid: "publisher-2027", expiresAt: "2999-01-01T00:00:00Z" });
  const regional = { format: "kenri-regional-bundle/v1", region: "IN", exported_at: "", manifest: bundle, files };
  const pins = [{ kid: "publisher-2027", publicKeyPem: key.publicKeyPem }];
  assert.equal((await verifyRegionalBundle(regional, pins)).status, "verified");
  await assert.rejects(
    () => verifyRegionalBundle(regional, [{ kid: "publisher-2026", publicKeyPem: key.publicKeyPem }]),
    /not a pinned publisher key/,
  );

  const expired = signedBundle(key, { kid: "publisher-2027", expiresAt: "2020-01-01T00:00:00Z" });
  await assert.rejects(
    () => verifyRegionalBundle({ ...regional, manifest: expired.bundle, files: expired.files }, pins),
    /bundle expired at 2020-01-01T00:00:00Z/,
  );
});

test("JS verifier accepts a tools/bundle manifest with -expires and a pinned kid", async () => {
  const dir = mkdtempSync(join(repoRoot, "tools", "tmp-bundle-"));
  try {
    const { privateKey, publicKeyPem } = publisherKey();
    const keyPath = join(dir, "signing.pem");
    writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
    writeFileSync(
      join(dir, "pack.yaml"),
      [
        "schema_version: 1",
        "id: in.example",
        "version: 0.1.0",
        "status: draft",
        "jurisdiction: IN",
        "authority: Example",
        "effective:",
        "  from: 2026-04-01",
        "  to: null",
        "review_due: 2027-04-01",
        "inputs:",
        "  - id: enrolled",
        "    type: bool",
        "criteria:",
        "  - id: enrolled",
        "    kind: require",
        "    when: enrolled",
        "    source: notif",
        "    clause: example",
        "",
      ].join("\n"),
    );
    const signed = spawnSync(
      "go",
      ["run", "./bundle", "-key", keyPath, "-kid", "publisher-2027", "-expires", "2160h", dir],
      { cwd: join(repoRoot, "tools"), encoding: "utf8", env: process.env },
    );
    assert.equal(signed.status, 0, signed.stderr || signed.stdout || String(signed.error));
    const bundle = JSON.parse(signed.stdout);
    assert.match(bundle.expires_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const files = { [Object.keys(bundle.entries)[0]]: readFileSync(join(dir, "pack.yaml")) };
    const pins = [{ kid: "publisher-2027", publicKeyPem }];

    const ok = await verifyConfiguredBundle(bundle, files, pins);
    assert.equal(ok.status, "verified", ok.errors.join("\n"));

    const later = new Date(Date.parse(bundle.expires_at) + 1000);
    const expired = await verifyConfiguredBundle(bundle, files, pins, { now: later });
    assert.equal(expired.status, "failed");
    assert.match(expired.errors.join("\n"), /bundle expired/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
