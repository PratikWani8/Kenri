import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateReceiptKeyPair, signEligibilityReceipt, verifyEligibilityReceipt, exportReceiptPublicKeyJwk, importReceiptPublicKeyJwk, exportReceiptPublicKeySpki, importReceiptPublicKeySpki } from '../../../packages/consent/receipts.mjs';
import { serializeEligibilityReceipt, parseEligibilityReceipt, encodeReceiptFragment, decodeReceiptFragment } from '../../../packages/packet/eligibility_receipt.mjs';
import { encodeQrMatrix, qrMatrixToSvgPath } from '../src/lib/qr-encode.mjs';

const decision = {
  scheme_id: 'sample.scheme', version: '1.0', rulepack_digest: 'a'.repeat(64),
  decision_digest: 'b'.repeat(64), outcome: 'eligible', as_of: '2026-12-19',
  answers: { annual_income: 123456, dob: '2007-01-01' },
  profile: { national_id: 'SENSITIVE-ANSWER' },
  criteria: [{ id: 'private-criterion', result: 1 }],
  missing_inputs: ['income'],
};

test('eligibility receipts export the six approved decision fields and no answers', async () => {
  const keys = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const publicKey = await exportReceiptPublicKeyJwk(keys.publicKey);
  const json = serializeEligibilityReceipt(receipt, publicKey);
  const parsed = parseEligibilityReceipt(json);
  assert.deepEqual(Object.keys(parsed.receipt.payload).sort(), [
    'as_of', 'decision_digest', 'outcome', 'rulepack_digest', 'scheme_id', 'version',
  ]);
  for (const secret of ['123456', '2007-01-01', 'SENSITIVE-ANSWER', 'annual_income',
    'national_id', 'private-criterion', 'missing_inputs', 'profile', 'answers']) {
    assert.ok(!json.includes(secret), secret);
  }
  const imported = await importReceiptPublicKeyJwk(parsed.publicKey);
  assert.equal(await verifyEligibilityReceipt(imported, parsed.receipt), true);
});

test('offline verification rejects tampering and public-key mismatch', async () => {
  const keys = await generateReceiptKeyPair();
  const other = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const good = parseEligibilityReceipt(serializeEligibilityReceipt(receipt,
    await exportReceiptPublicKeyJwk(keys.publicKey)));
  assert.equal(await verifyEligibilityReceipt(other.publicKey, good.receipt), false);
  assert.equal(await verifyEligibilityReceipt(keys.publicKey, {
    ...good.receipt, payload: { ...good.receipt.payload, outcome: 'ineligible' },
  }), false);
  assert.equal(await verifyEligibilityReceipt(keys.publicKey, {
    ...good.receipt, payload: { ...good.receipt.payload, answers: { dob: 'private' } },
  }), false);
  assert.throws(() => parseEligibilityReceipt(JSON.stringify({
    ...JSON.parse(serializeEligibilityReceipt(receipt, good.publicKey)), answers: 'secret',
  })), /Unexpected receipt fields/);
});

test('JWK and SPKI export/import verify offline without persisting a private key', async () => {
  const keys = await generateReceiptKeyPair();
  assert.equal(keys.privateKey.extractable, false);
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const spki = await exportReceiptPublicKeySpki(keys.publicKey);
  assert.equal(await verifyEligibilityReceipt(await importReceiptPublicKeySpki(spki), receipt), true);
  const jwk = await exportReceiptPublicKeyJwk(keys.publicKey);
  assert.equal(await verifyEligibilityReceipt(await importReceiptPublicKeyJwk(jwk), receipt), true);
});

test('receipt input validation blocks empty fields, invalid dates and non-allowlisted outcomes', async () => {
  const keys = await generateReceiptKeyPair();
  await assert.rejects(() => signEligibilityReceipt(keys.privateKey, { ...decision, as_of: '2026-02-30' }));
  await assert.rejects(() => signEligibilityReceipt(keys.privateKey, { ...decision, outcome: 'approved' }));
  await assert.rejects(() => signEligibilityReceipt(keys.privateKey, { ...decision, rulepack_digest: null }));
});

test('compact #receipt= URL-fragment round-trips without leaking answers or trusting private keys', async () => {
  const keys = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const publicKey = await exportReceiptPublicKeyJwk(keys.publicKey);
  const json = serializeEligibilityReceipt(receipt, publicKey);

  const fragment = encodeReceiptFragment(json);
  assert.ok(fragment.startsWith('#receipt='));
  assert.ok(!fragment.includes('123456') && !fragment.includes('SENSITIVE-ANSWER'));

  const fromUrl = decodeReceiptFragment(`https://kenri.example/programs/detail${fragment}`);
  assert.equal(fromUrl.json, json);
  const imported = await importReceiptPublicKeyJwk(fromUrl.publicKey);
  assert.equal(await verifyEligibilityReceipt(imported, fromUrl.receipt), true);

  assert.throws(() => decodeReceiptFragment('#other=abc'), /Missing receipt fragment/);
  assert.throws(() => decodeReceiptFragment('#receipt=not-valid-base64!!!'), /Invalid base64url/);
  assert.throws(() => decodeReceiptFragment(`#receipt=${'a'.repeat(17000)}`), /too large/);
});

test('local QR matrix encoder generates valid SVG QR matrices for receipts and #receipt= links', async () => {
  const keys = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const publicKey = await exportReceiptPublicKeyJwk(keys.publicKey);
  const json = serializeEligibilityReceipt(receipt, publicKey);
  const url = `https://kenri.example/programs/detail${encodeReceiptFragment(json)}`;

  const qr = encodeQrMatrix(url);
  assert.equal(qr.size, qr.version * 4 + 17);
  assert.equal(qr.modules.length, qr.size);
  assert.equal(qr.modules[0].length, qr.size);

  // Verify 7x7 finder pattern outer rings at top-left, top-right, bottom-left
  for (let i = 0; i < 7; i += 1) {
    assert.equal(qr.modules[0][i], true);
    assert.equal(qr.modules[6][i], true);
    assert.equal(qr.modules[0][qr.size - 7 + i], true);
    assert.equal(qr.modules[qr.size - 7][i], true);
  }

  const svgPath = qrMatrixToSvgPath(qr.modules);
  assert.ok(svgPath.startsWith('M') && svgPath.length > 100);
  assert.throws(() => encodeQrMatrix('x'.repeat(1000)), /too large/);
});

test('Version 7 QR codes place alignment patterns at (6, 22) and (22, 6) over timing lines', () => {
  const qr = encodeQrMatrix('a'.repeat(145));
  assert.equal(qr.version, 7);
  assert.equal(qr.size, 45);
  for (const [centerR, centerC] of [[6, 22], [22, 6]]) {
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const expected = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
        assert.equal(
          qr.modules[centerR + dr][centerC + dc],
          expected,
          `alignment module (${centerR + dr}, ${centerC + dc}) mismatch`
        );
      }
    }
  }
});

test('all 7 locales define non-empty translations for every receipt.* key', () => {
  const locales = ['en', 'es', 'hi', 'bn', 'ta', 'ar', 'ur'];
  const i18nDir = resolve(import.meta.dirname, '../src/i18n');
  const readReceiptKeys = (locale) => {
    const data = JSON.parse(readFileSync(resolve(i18nDir, `${locale}.json`), 'utf8'));
    return Object.fromEntries(
      Object.entries(data).filter(([k]) => k.startsWith('receipt.'))
    );
  };
  const enKeys = readReceiptKeys('en');
  assert.ok(Object.keys(enKeys).length >= 43);
  for (const locale of locales) {
    const locKeys = readReceiptKeys(locale);
    assert.deepEqual(Object.keys(locKeys).sort(), Object.keys(enKeys).sort(), `${locale} key parity`);
    for (const [k, v] of Object.entries(locKeys)) {
      assert.equal(typeof v, 'string', `${locale}:${k}`);
      assert.ok(v.trim().length > 0, `${locale}:${k} empty`);
    }
  }
});
