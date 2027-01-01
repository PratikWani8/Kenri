import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveVaultKey,
  encryptVault,
  decryptVault,
  deriveVaultKeyFromPRF,
  encryptVaultWithPRF,
  decryptVaultWithPRF,
  encryptVaultDualSlot,
  decryptVaultDualSlotWithPassphrase,
  decryptVaultDualSlotWithPRF,
  VAULT_VERSION_AAD,
  VAULT_VERSION_DUAL,
  VAULT_VERSION_DUAL_AAD,
  MIN_PBKDF2_ITERATIONS,
} from './vault.mjs';
import {
  generateReceiptKeyPair,
  signReceipt,
  verifyReceipt,
  importReceiptPublicKeyJwk,
  exportReceiptPublicKeyJwk,
  exportReceiptPublicKeySpki,
  importReceiptPublicKeySpki,
} from './receipts.mjs';
import { bytesToBase64, concatBytes, encodeLengthPrefixed } from './encoding.mjs';
import { looksLikeNationalId } from './guard.mjs';
import { MockClaimProvider, computeDecisionAssurance } from './claims.mjs';
import {
  generateECDHKeyPair,
  encryptForRecipient,
  decryptFromSender,
  exportECDHPublicKeyJwk,
  importECDHPublicKeyJwk,
  SHARING_ALG,
} from './sharing.mjs';

test('vault AES-256-GCM encrypt/decrypt roundtrip and wrong-passphrase rejection', async () => {
  const profile = { dob: '2007-01-01', annual_family_income: 500000 };
  const env = await encryptVault('correct-horse-battery-staple', profile, 600_000);
  assert.equal(env.kdf, 'PBKDF2-HMAC-SHA256');
  const decoded = await decryptVault('correct-horse-battery-staple', env);
  assert.deepEqual(decoded, profile);
  await assert.rejects(() => decryptVault('wrong-passphrase', env));
});

test('ECDSA P-256 consent receipt sign and verify', async () => {
  const kp = await generateReceiptKeyPair();
  const receipt = await signReceipt(kp.privateKey, {
    purpose: 'eligibility-check',
    scope: ['dob', 'annual_family_income'],
    recipient: 'local-wasm',
    issued_at: '2026-12-02T00:00:00Z',
  });
  assert.equal(await verifyReceipt(kp.publicKey, receipt), true);
  const tampered = { ...receipt, payload: { ...receipt.payload, recipient: 'other' } };
  assert.equal(await verifyReceipt(kp.publicKey, tampered), false);
});

test('national identifier guard blocks SSN and Verhoeff-valid Aadhaar', () => {
  assert.equal(looksLikeNationalId('123-45-6789'), 'US_SSN');
  assert.equal(looksLikeNationalId('234123412346'), 'IN_AADHAAR');
  assert.equal(looksLikeNationalId('500000'), null);
});

test('national identifier guard detects CA SIN, UK NINO, ZA ID, and SG NRIC/FIN (#296)', () => {
  // CA SIN (Luhn)
  assert.equal(looksLikeNationalId('900-123-456'), 'CA_SIN');
  assert.equal(looksLikeNationalId('900123456'), 'CA_SIN');
  assert.equal(looksLikeNationalId('000-123-456'), null); // not SSN, bad Luhn
  assert.equal(looksLikeNationalId('000123455'), null); // SIN first digit 0 not issued to individuals (not SSN either)
  assert.equal(looksLikeNationalId('800123457'), 'US_SSN'); // SIN first digit 8 reserved for BN, but valid SSN area takes priority

  // UK NINO (format/prefix)
  assert.equal(looksLikeNationalId('AB123456C'), 'UK_NINO');
  assert.equal(looksLikeNationalId('ab123456c'), 'UK_NINO');
  assert.equal(looksLikeNationalId('QQ123456C'), null); // bad prefix
  assert.equal(looksLikeNationalId('BG123456A'), null); // disallowed prefix
  assert.equal(looksLikeNationalId('AB123456E'), null); // bad suffix

  // ZA ID (13 digits, valid DOB, Luhn)
  assert.equal(looksLikeNationalId('8001015009087'), 'ZA_ID');
  assert.equal(looksLikeNationalId('8001015009084'), null); // bad Luhn
  assert.equal(looksLikeNationalId('9913325009087'), null); // invalid DOB month/day

  // SG NRIC/FIN (mod-11 checksum)
  assert.equal(looksLikeNationalId('S1234567D'), 'SG_NRIC_FIN');
  assert.equal(looksLikeNationalId('T1234567J'), 'SG_NRIC_FIN'); // T uses S table, +4 offset → J
  assert.equal(looksLikeNationalId('F1234567N'), 'SG_NRIC_FIN');
  assert.equal(looksLikeNationalId('G1234567X'), 'SG_NRIC_FIN'); // G uses F table, +4 offset → X
  assert.equal(looksLikeNationalId('M1234567K'), 'SG_NRIC_FIN'); // M: XWUTRQPNJLK, +3 offset → K
  assert.equal(looksLikeNationalId('T1234567G'), null); // old wrong checksum for T
  assert.equal(looksLikeNationalId('G1234567R'), null); // old wrong checksum for G
  assert.equal(looksLikeNationalId('M1234567W'), null); // old wrong checksum for M
  assert.equal(looksLikeNationalId('S1234567A'), null); // bad checksum
  assert.equal(looksLikeNationalId('A1234567D'), null); // bad prefix
});

test('MockClaimProvider verifies receipt and computeDecisionAssurance uses weakest provenance', async () => {
  const kp = await generateReceiptKeyPair();
  const receipt = await signReceipt(kp.privateKey, {
    purpose: 'income-verification',
    scope: ['annual_family_income'],
    recipient: 'mock',
    issued_at: '2026-12-02T00:00:00Z',
  });
  const provider = new MockClaimProvider();
  const claims = await provider.request(['annual_family_income'], receipt, kp.publicKey, { annual_family_income: 500000 });
  assert.equal(claims[0].provenance, 'issuer_verified');
  assert.equal(computeDecisionAssurance(['issuer_verified', 'issuer_verified']), 'verified');
  assert.equal(computeDecisionAssurance(['issuer_verified', 'self_declared']), 'self_declared');
  assert.equal(computeDecisionAssurance(['constructor']), 'self_declared');
  assert.equal(computeDecisionAssurance(['toString']), 'self_declared');
});

test('ephemeral-static ECDH P-256 + AAD recipient-bound receipt sharing', async () => {
  const recipient = await generateECDHKeyPair();
  const otherRecipient = await generateECDHKeyPair();
  const receipt = { purpose: 'share', scope: ['dob'], recipient: 'ngo-1' };

  const env1 = await encryptForRecipient(recipient.publicKey, receipt);
  const env2 = await encryptForRecipient(recipient.publicKey, receipt);

  assert.equal(env1.alg, SHARING_ALG);
  assert.ok(env1.ephemeral_public_key);
  assert.equal('d' in env1.ephemeral_public_key, false);

  // Forward secrecy: fresh ephemeral keypair and ciphertext per encryption.
  assert.notDeepEqual(env1.ephemeral_public_key, env2.ephemeral_public_key);
  assert.notEqual(env1.ciphertext, env2.ciphertext);
  assert.notEqual(env1.salt, env2.salt);
  assert.notEqual(env1.iv, env2.iv);

  assert.deepEqual(await decryptFromSender(recipient.privateKey, recipient.publicKey, env1), receipt);
  assert.deepEqual(await decryptFromSender(recipient.privateKey, recipient.publicKey, env2), receipt);

  // Unsupported algorithm.
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, alg: 'AES-128-CBC' }),
    /Unsupported sharing envelope algorithm/,
  );

  // AAD / recipient binding tampering.
  await assert.rejects(
    () => decryptFromSender(otherRecipient.privateKey, otherRecipient.publicKey, env1),
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, otherRecipient.publicKey, env1),
  );

  // Tampered salt, IV, ciphertext.
  const badSalt = btoa(String.fromCharCode(...new Uint8Array(16).fill(1)));
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: badSalt }),
  );
  const badIv = btoa(String.fromCharCode(...new Uint8Array(12).fill(2)));
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: badIv }),
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, ciphertext: btoa('corrupted') }),
  );

  // Malformed binary field lengths and invalid base64.
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: btoa('short') }),
    /Invalid salt length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: btoa('x'.repeat(17)) }),
    /Invalid salt length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: btoa('short') }),
    /Invalid iv length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: btoa('x'.repeat(13)) }),
    /Invalid iv length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: '!!!bad!!!' }),
    /Invalid base64/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: undefined }),
    /Missing or invalid salt/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: undefined }),
    /Missing or invalid iv/,
  );

  // Invalid ephemeral public key / wrong curve / private key rejected.
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, ephemeral_public_key: { kty: 'EC', crv: 'P-384', x: 'a', y: 'b' } }),
    /Unsupported ECDH key type or curve/,
  );
  await assert.rejects(
    () => importECDHPublicKeyJwk({ kty: 'EC', crv: 'P-256', x: 'a', y: 'b', d: 'secret' }),
    /Refusing to import a private key/,
  );
  const exported = await exportECDHPublicKeyJwk(recipient.publicKey);
  const reimported = await importECDHPublicKeyJwk(exported);
  assert.equal(reimported.algorithm.namedCurve, 'P-256');
});

test('nested receipt payloads preserve canonical keys and detect nested tampering', async () => {
  const kp = await generateReceiptKeyPair();
  const payload = {
    purpose: 'eligibility-check',
    recipient: 'local-wasm',
    evidence: {
      scheme: 'pm-scholarship',
      nested: { zKey: 10, aKey: 'valid' },
      tags: ['income', 'residency'],
    },
    issued_at: '2026-12-09T00:00:00Z',
  };
  const receipt = await signReceipt(kp.privateKey, payload);
  assert.equal(await verifyReceipt(kp.publicKey, receipt), true);

  // Reordered nested object keys must still verify
  const reordered = {
    ...receipt,
    payload: {
      ...payload,
      evidence: {
        tags: ['income', 'residency'],
        nested: { aKey: 'valid', zKey: 10 },
        scheme: 'pm-scholarship',
      },
    },
  };
  assert.equal(await verifyReceipt(kp.publicKey, reordered), true);

  // Tampering a nested field must fail verification
  const tampered = {
    ...receipt,
    payload: {
      ...payload,
      evidence: {
        ...payload.evidence,
        nested: { zKey: 99, aKey: 'valid' },
      },
    },
  };
  assert.equal(await verifyReceipt(kp.publicKey, tampered), false);
});

test('vault, receipts, and sharing execute without global Buffer', async () => {
  const originalBuffer = globalThis.Buffer;
  globalThis.Buffer = undefined;
  try {
    const profile = { dob: '2007-01-01', meta: { verified: true } };
    const vaultEnv = await encryptVault('buffer-free-passphrase', profile, 600_000);
    assert.deepEqual(await decryptVault('buffer-free-passphrase', vaultEnv), profile);

    const kp = await generateReceiptKeyPair();
    const signed = await signReceipt(kp.privateKey, { purpose: 'browser-test', nested: { ok: true } });
    assert.equal(await verifyReceipt(kp.publicKey, signed), true);

    const recipient = await generateECDHKeyPair();
    const sharedEnv = await encryptForRecipient(recipient.publicKey, signed);
    assert.deepEqual(await decryptFromSender(recipient.privateKey, recipient.publicKey, sharedEnv), signed);
  } finally {
    globalThis.Buffer = originalBuffer;
  }
});

test('receipts preserve own __proto__ properties in canonical signature', async () => {
  const kp = await generateReceiptKeyPair();
  const payload = JSON.parse('{"__proto__":{"purpose":"allowed"},"purpose":"x"}');
  const receipt = await signReceipt(kp.privateKey, payload);
  assert.equal(await verifyReceipt(kp.publicKey, receipt), true);

  const tampered = {
    ...receipt,
    payload: JSON.parse('{"__proto__":{"purpose":"tampered"},"purpose":"x"}'),
  };
  assert.equal(await verifyReceipt(kp.publicKey, tampered), false);
});

test('verifyReceipt returns false on a malformed base64 signature instead of throwing', async () => {
  const kp = await generateReceiptKeyPair();
  const receipt = await signReceipt(kp.privateKey, { scope: ['dob'], issued_at: '2026-12-02T00:00:00Z' });
  assert.equal(await verifyReceipt(kp.publicKey, { ...receipt, signature: '!!!not-base64!!!' }), false);
});

test('MockClaimProvider rejects expired receipts and out-of-scope fields', async () => {
  const kp = await generateReceiptKeyPair();
  const provider = new MockClaimProvider();
  const expired = await signReceipt(kp.privateKey, {
    scope: ['annual_family_income'],
    issued_at: '2020-01-01T00:00:00Z',
    expires_at: '2020-06-01T00:00:00Z',
  });
  await assert.rejects(
    () => provider.request(['annual_family_income'], expired, kp.publicKey, {}),
    /expired/,
  );
  const receipt = await signReceipt(kp.privateKey, {
    scope: ['annual_family_income'],
    issued_at: '2026-12-02T00:00:00Z',
    expires_at: '2999-01-01T00:00:00Z',
  });
  await assert.rejects(
    () => provider.request(['bank_account'], receipt, kp.publicKey, {}),
    /outside consent scope/,
  );
});

test('MockClaimProvider fails closed on a missing or non-array scope and a malformed expires_at', async () => {
  const kp = await generateReceiptKeyPair();
  const provider = new MockClaimProvider();
  const request = async (payload) =>
    provider.request(['annual_family_income'], await signReceipt(kp.privateKey, payload), kp.publicKey, {});

  await assert.rejects(() => request({ issued_at: '2026-12-02T00:00:00Z' }), /scope must be an array/);
  await assert.rejects(
    () => request({ scope: 'annual_family_income', issued_at: '2026-12-02T00:00:00Z' }),
    /scope must be an array/,
  );
  await assert.rejects(
    () => request({ scope: ['annual_family_income'], issued_at: '2026-12-02T00:00:00Z', expires_at: 'not-a-date' }),
    /invalid expires_at/,
  );
  await assert.rejects(
    () => request({ scope: ['annual_family_income'], issued_at: '2026-12-02T00:00:00Z', expires_at: 4102444800000 }),
    /invalid expires_at/,
  );
  // A well-formed receipt without expires_at is still accepted.
  const claims = await request({ scope: ['annual_family_income'], issued_at: '2026-12-02T00:00:00Z' });
  assert.equal(claims.length, 1);
});

test('national identifier guard ignores 9-digit numbers SSA never issues', () => {
  for (const s of ['000123456', '666123456', '123006789', '123450000']) {
    assert.equal(looksLikeNationalId(s), null, s);
  }
  // Luhn-valid 9-digit non-SSN is treated as CA_SIN (#296), not US_SSN.
  assert.equal(looksLikeNationalId('900123456'), 'CA_SIN');
  assert.equal(looksLikeNationalId('123456789'), 'US_SSN');
});

test('vault v2 binds AAD metadata and rejects tampering', async () => {
  const profile = { dob: '2007-01-01', income: 12345 };
  const env = await encryptVault('strong-passphrase', profile, MIN_PBKDF2_ITERATIONS);
  assert.equal(env.version, VAULT_VERSION_AAD);
  assert.deepEqual(await decryptVault('strong-passphrase', env), profile);

  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, version: 99 }), /Unsupported vault envelope version/);
  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, kdf: 'OTHER-KDF' }), /Unsupported vault KDF/);
  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, iterations: MIN_PBKDF2_ITERATIONS + 1 }));
  const otherSalt = btoa(String.fromCharCode(...new Uint8Array(16).fill(9)));
  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, salt: otherSalt }));
});

test('WebAuthn PRF helpers validate 32-byte output and roundtrip cleanly', async () => {
  const prf = new Uint8Array(32).fill(7);
  const wrongPrf = new Uint8Array(32).fill(8);
  const salt = new Uint8Array(16).fill(3);

  await assert.rejects(() => deriveVaultKeyFromPRF(new Uint8Array(16), salt), /expected 32 bytes/);
  await assert.rejects(() => deriveVaultKeyFromPRF(null, salt), /Missing or invalid/);
  await assert.rejects(() => deriveVaultKeyFromPRF(prf, new Uint8Array(8)), /expected 16 bytes/);

  const profile = { enrolled: true };
  const env = await encryptVaultWithPRF(prf, profile);
  assert.equal(env.version, VAULT_VERSION_AAD);
  assert.equal(env.kdf, 'HKDF-SHA256-PRF');
  assert.deepEqual(await decryptVaultWithPRF(prf, env), profile);
  await assert.rejects(() => decryptVaultWithPRF(wrongPrf, env));
});

test('dual-slot vault protects one DEK with independent passphrase and PRF slots', async () => {
  const prf = new Uint8Array(32).fill(5);
  const profile = { dob: '2006-05-04', enrolled: true };
  const env = await encryptVaultDualSlot(profile, {
    passphrase: 'correct-horse-battery-staple',
    prfOutputBytes: prf,
  });
  assert.equal(env.version, VAULT_VERSION_DUAL_AAD);
  assert.deepEqual(await decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', env), profile);
  assert.deepEqual(await decryptVaultDualSlotWithPRF(prf, env), profile);

  // Corrupting the PRF slot must not break passphrase unlock.
  const corruptPrf = { ...env, slots: { ...env.slots, prf: { ...env.slots.prf, wrapped_dek: btoa('bad') } } };
  assert.deepEqual(await decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', corruptPrf), profile);
  await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, corruptPrf));

  // Corrupting the passphrase slot must not break PRF unlock.
  const corruptPass = { ...env, slots: { ...env.slots, passphrase: { ...env.slots.passphrase, wrapped_dek: btoa('bad') } } };
  assert.deepEqual(await decryptVaultDualSlotWithPRF(prf, corruptPass), profile);
  await assert.rejects(() => decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', corruptPass));

  // Tampering envelope version (4 -> 3) must fail AAD check on both slot and data ciphertext.
  await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, { ...env, version: VAULT_VERSION_DUAL }));
  await assert.rejects(() => decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', { ...env, version: VAULT_VERSION_DUAL }));

  // Tampering data ciphertext must fail decryption.
  const rawCt = Uint8Array.from(atob(env.data.ciphertext), (c) => c.charCodeAt(0));
  rawCt[0] ^= 0xff;
  const tamperedCt = { ...env, data: { ...env.data, ciphertext: btoa(String.fromCharCode(...rawCt)) } };
  await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, tamperedCt));
  await assert.rejects(() => decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', tamperedCt));

  // PRF slot iterations must strictly be 0.
  for (const badIter of [1, MIN_PBKDF2_ITERATIONS, '0', null, undefined]) {
    const badSlot = { ...env, slots: { ...env.slots, prf: { ...env.slots.prf, iterations: badIter } } };
    await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, badSlot), /Invalid PRF slot iterations/);
  }
});

test('dual-slot vault v4 binds data AAD, validates DEK length, and stays compatible with legacy v3 (#294)', async () => {
  const subtle = globalThis.crypto.subtle;
  const enc = new TextEncoder();
  const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const lp = (bytes) => {
    const out = new Uint8Array(4 + bytes.byteLength);
    new DataView(out.buffer).setUint32(0, bytes.byteLength, false);
    out.set(bytes, 4);
    return out;
  };
  const slotAad = (version, kdf, iterations, saltBytes) => {
    const parts = [lp(enc.encode(String(version))), lp(enc.encode(kdf)), lp(enc.encode(String(iterations))), lp(saltBytes)];
    const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.byteLength; }
    return out;
  };

  const prf = new Uint8Array(32).fill(11);
  const profile = { dob: '2005-03-02', legacy: true };

  // Build a legacy v3 dual-slot envelope (no AAD on data.ciphertext).
  const rawDEK = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const dek = await subtle.importKey('raw', rawDEK, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const dataNonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const dataCt = await subtle.encrypt({ name: 'AES-GCM', iv: dataNonce }, dek, enc.encode(JSON.stringify(profile)));
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const wrapNonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const wrapKey = await deriveVaultKeyFromPRF(prf, salt);
  const wrappedDek = await subtle.encrypt(
    { name: 'AES-GCM', iv: wrapNonce, additionalData: slotAad(VAULT_VERSION_DUAL, 'HKDF-SHA256-PRF', 0, salt) },
    wrapKey,
    rawDEK,
  );
  const legacyV3 = {
    version: VAULT_VERSION_DUAL,
    data: { nonce: b64(dataNonce), ciphertext: b64(dataCt) },
    slots: { prf: { kdf: 'HKDF-SHA256-PRF', iterations: 0, salt: b64(salt), nonce: b64(wrapNonce), wrapped_dek: b64(wrappedDek) } },
  };
  await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, legacyV3), /allowLegacyV3/);
  assert.deepEqual(await decryptVaultDualSlotWithPRF(prf, legacyV3, { allowLegacyV3: true }), profile);

  // A v4 envelope whose data.ciphertext was encrypted WITHOUT AAD must fail (proves AAD is enforced on v4).
  const wrapNonce4 = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const wrappedDek4 = await subtle.encrypt(
    { name: 'AES-GCM', iv: wrapNonce4, additionalData: slotAad(VAULT_VERSION_DUAL_AAD, 'HKDF-SHA256-PRF', 0, salt) },
    wrapKey,
    rawDEK,
  );
  const v4MissingDataAad = {
    version: VAULT_VERSION_DUAL_AAD,
    data: { nonce: b64(dataNonce), ciphertext: b64(dataCt) },
    slots: { prf: { kdf: 'HKDF-SHA256-PRF', iterations: 0, salt: b64(salt), nonce: b64(wrapNonce4), wrapped_dek: b64(wrappedDek4) } },
  };
  await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, v4MissingDataAad));

  // A v4 wrapped DEK of wrong length (16 bytes instead of 32 bytes) must be rejected in unwrapRawDEK.
  const shortDEK = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const wrapNonceShort = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const wrappedShort = await subtle.encrypt(
    { name: 'AES-GCM', iv: wrapNonceShort, additionalData: slotAad(VAULT_VERSION_DUAL_AAD, 'HKDF-SHA256-PRF', 0, salt) },
    wrapKey,
    shortDEK,
  );
  const badDekLenEnv = {
    version: VAULT_VERSION_DUAL_AAD,
    data: { nonce: b64(dataNonce), ciphertext: b64(dataCt) },
    slots: { prf: { kdf: 'HKDF-SHA256-PRF', iterations: 0, salt: b64(salt), nonce: b64(wrapNonceShort), wrapped_dek: b64(wrappedShort) } },
  };
  await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, badDekLenEnv), /Invalid DEK length: expected 32 bytes/);

  // PBKDF2 slot with iterations below MIN_PBKDF2_ITERATIONS must be rejected.
  const v4Env = await encryptVaultDualSlot(profile, { passphrase: 'correct-horse-battery-staple' });
  const lowIterEnv = {
    ...v4Env,
    slots: { passphrase: { ...v4Env.slots.passphrase, iterations: MIN_PBKDF2_ITERATIONS - 1 } },
  };
  await assert.rejects(() => decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', lowIterEnv), /PBKDF2 iterations/);
});

test('importReceiptPublicKeyJwk rejects a private JWK', async () => {
  const keys = await generateReceiptKeyPair();
  const publicJwk = await globalThis.crypto.subtle.exportKey('jwk', keys.publicKey);
  // Same coordinates plus a private scalar: a private JWK passed by mistake.
  await assert.rejects(importReceiptPublicKeyJwk({ ...publicJwk, d: 'c2VjcmV0' }), TypeError);
  assert.ok(await importReceiptPublicKeyJwk(publicJwk));
});

test('vault rejects empty and non-string passphrases and gates legacy v1 envelopes (#422)', async () => {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const profile = { dob: '2007-01-01' };

  for (const bad of ['', null, 12345, {}, ['pw']]) {
    await assert.rejects(() => deriveVaultKey(bad, salt, MIN_PBKDF2_ITERATIONS), /non-empty string/);
    await assert.rejects(() => encryptVault(bad, profile, MIN_PBKDF2_ITERATIONS), /non-empty string/);
    await assert.rejects(() => encryptVaultDualSlot(profile, { passphrase: bad }), /non-empty string/);
  }
  await assert.rejects(() => deriveVaultKey(undefined, salt, MIN_PBKDF2_ITERATIONS), /non-empty string/);
  await assert.rejects(() => encryptVault(undefined, profile, MIN_PBKDF2_ITERATIONS), /non-empty string/);

  // Construct a legacy v1 envelope (no version field, no AAD).
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveVaultKey('legacy-passphrase', salt, MIN_PBKDF2_ITERATIONS);
  const ct = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      key,
      new TextEncoder().encode(JSON.stringify(profile)),
    ),
  );
  const b64 = (bytes) => Buffer.from(bytes).toString('base64');
  const legacyEnv = {
    kdf: 'PBKDF2-HMAC-SHA256',
    iterations: MIN_PBKDF2_ITERATIONS,
    salt: b64(salt),
    nonce: b64(nonce),
    ciphertext: b64(ct),
  };

  await assert.rejects(() => decryptVault('legacy-passphrase', legacyEnv), /allowLegacyV1/);
  assert.deepEqual(
    await decryptVault('legacy-passphrase', legacyEnv, { allowLegacyV1: true }),
    profile,
  );
});

test('encodeLengthPrefixed writes a 4-byte big-endian length before the bytes', () => {
  assert.deepEqual([...encodeLengthPrefixed(new Uint8Array([7, 8, 9]))], [0, 0, 0, 3, 7, 8, 9]);
  assert.deepEqual([...encodeLengthPrefixed(new Uint8Array(0))], [0, 0, 0, 0]);
  const big = encodeLengthPrefixed(new Uint8Array(0x10203));
  assert.deepEqual([...big.subarray(0, 4)], [0, 1, 2, 3]);
  assert.equal(big.byteLength, 4 + 0x10203);
});

test('concatBytes joins parts in order, including empty parts and subarrays', () => {
  const backing = new Uint8Array([0, 5, 6, 0]);
  const joined = concatBytes([new Uint8Array([1, 2]), new Uint8Array(0), backing.subarray(1, 3), new Uint8Array([3])]);
  assert.deepEqual([...joined], [1, 2, 5, 6, 3]);
  assert.equal(concatBytes([]).byteLength, 0);
});

test('receipt SPKI export/import roundtrip still verifies signatures', async () => {
  const { publicKey, privateKey } = await generateReceiptKeyPair();
  const spki = await exportReceiptPublicKeySpki(publicKey);
  const imported = await importReceiptPublicKeySpki(spki);
  assert.equal(imported.type, 'public');
  assert.equal(imported.algorithm.namedCurve, 'P-256');
  const receipt = await signReceipt(privateKey, { program_id: 'synthetic-program', decision: 'eligible' });
  assert.equal(await verifyReceipt(imported, receipt), true);
  const jwk = await exportReceiptPublicKeyJwk(publicKey);
  assert.deepEqual(Object.keys(jwk).sort(), ['crv', 'kty', 'x', 'y']);
});

test('importReceiptPublicKeySpki rejects non-strings, empty input and bad base64 with TypeError', async () => {
  for (const bad of [undefined, null, 42, {}, new Uint8Array(4), '']) {
    await assert.rejects(importReceiptPublicKeySpki(bad), TypeError);
  }
  for (const bad of ['not base64!', 'abc', 'ab c=', 'YWJj\n', '-_-_', 'YQ===']) {
    await assert.rejects(importReceiptPublicKeySpki(bad), { name: 'TypeError', message: /base64/ });
  }
  await assert.rejects(importReceiptPublicKeySpki(bytesToBase64(new Uint8Array([1, 2, 3, 4]))),
    { name: 'TypeError', message: 'Expected a P-256 public key' });
});

test('importReceiptPublicKeySpki rejects other curves and non-EC keys with TypeError', async () => {
  const subtle = globalThis.crypto.subtle;
  const p384 = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
  const p384Spki = bytesToBase64(await subtle.exportKey('spki', p384.publicKey));
  await assert.rejects(importReceiptPublicKeySpki(p384Spki), { name: 'TypeError', message: 'Expected a P-256 public key' });
  const rsa = await subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']);
  const rsaSpki = bytesToBase64(await subtle.exportKey('spki', rsa.publicKey));
  await assert.rejects(importReceiptPublicKeySpki(rsaSpki), { name: 'TypeError', message: 'Expected a P-256 public key' });
});

test('receipt public key exports reject private, wrong-curve, wrong-algorithm and non-key input', async () => {
  const subtle = globalThis.crypto.subtle;
  const { privateKey } = await generateReceiptKeyPair();
  const p384 = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']);
  const ecdh = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const fake = { type: 'public', algorithm: { name: 'ECDSA', namedCurve: 'P-256' } };
  for (const bad of [privateKey, p384.publicKey, ecdh.publicKey, fake, null, 'key']) {
    await assert.rejects(exportReceiptPublicKeySpki(bad), { name: 'TypeError', message: 'Expected an ECDSA P-256 public CryptoKey' });
    await assert.rejects(exportReceiptPublicKeyJwk(bad), { name: 'TypeError', message: 'Expected an ECDSA P-256 public CryptoKey' });
  }
});

// A receipt payload has to be there, and a signature has to be well-formed base64
// before it is decoded: "undefined" used to be signed as the literal string.
test('receipts reject a missing payload and a malformed signature', async () => {
  const kp = await generateReceiptKeyPair();
  await assert.rejects(() => signReceipt(kp.privateKey, undefined), TypeError);

  const receipt = await signReceipt(kp.privateKey, { scheme: 'x', answer: 'yes' });
  assert.equal(await verifyReceipt(kp.publicKey, receipt), true);

  for (const signature of ['', 'not base64!', 'abc', receipt.signature + '===']) {
    assert.equal(await verifyReceipt(kp.publicKey, { ...receipt, signature }), false, signature);
  }
  assert.equal(await verifyReceipt(kp.publicKey, { ...receipt, payload: undefined }), false);
});

// A malformed passphrase slot must fail before the 600k PBKDF2 rounds, not after.
test('a bad passphrase slot is rejected before the key derivation', async () => {
  const b64 = (bytes) => Buffer.from(bytes).toString('base64');
  const envelope = {
    version: VAULT_VERSION_DUAL_AAD,
    data: { nonce: b64(new Uint8Array(12)), ciphertext: b64(new Uint8Array(16)) },
    slots: { passphrase: { kdf: 'PBKDF2-HMAC-SHA256', iterations: 1, salt: b64(new Uint8Array(16)), nonce: b64(new Uint8Array(12)), wrapped_dek: b64(new Uint8Array(48)) } },
  };
  const started = Date.now();
  await assert.rejects(() => decryptVaultDualSlotWithPassphrase('correct horse', envelope), /iterations/);
  assert.ok(Date.now() - started < 1000, 'the slot was checked before deriving');

  await assert.rejects(
    () => decryptVaultDualSlotWithPassphrase('correct horse', { ...envelope, slots: { passphrase: { ...envelope.slots.passphrase, kdf: 'scrypt' } } }),
    /Invalid vault key slot/,
  );
});

test('a Luhn-valid SIN that is also a plausible SSN is reported as CA_SIN (#524)', () => {
  // Synthetic values: 130-692-544 and 123-456-782 pass Luhn and fall in SSA-issuable ranges.
  assert.equal(looksLikeNationalId('130 692 544'), 'CA_SIN');
  assert.equal(looksLikeNationalId('130-692-544'), 'CA_SIN');
  assert.equal(looksLikeNationalId('123456782'), 'CA_SIN');
  // Fails Luhn, so it can only be an SSN.
  assert.equal(looksLikeNationalId('123-45-6789'), 'US_SSN');
  assert.equal(looksLikeNationalId('130692545'), 'US_SSN');
  // First digit 8 is never an individual SIN, so the SSN check still applies.
  assert.equal(looksLikeNationalId('800123457'), 'US_SSN');
  // Neither rule matches.
  assert.equal(looksLikeNationalId('000123456'), null);
  assert.equal(looksLikeNationalId('123450000'), null);
});
