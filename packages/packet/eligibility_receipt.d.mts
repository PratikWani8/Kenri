import type { SignedEligibilityReceipt } from '../consent/receipts.mjs';
export declare function serializeEligibilityReceipt(receipt: SignedEligibilityReceipt, publicJwk: JsonWebKey): string;
export declare function parseEligibilityReceipt(serialized: string): {
  receipt: SignedEligibilityReceipt;
  publicKey: JsonWebKey;
};
export declare function encodeReceiptFragment(serialized: string): string;
export declare function decodeReceiptFragment(input: string): {
  receipt: SignedEligibilityReceipt;
  publicKey: JsonWebKey;
  json: string;
};
