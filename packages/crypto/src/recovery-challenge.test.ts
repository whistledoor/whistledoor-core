import { describe, expect, it } from 'vitest';
import { RECOVERY_VECTORS } from '../vectors/recovery.generated.js';
import { CiphertextFormatError, DecryptionError } from './errors.js';
import { generateKeyPair, grantTenantKey, tenantKeyMatches } from './keys.js';
import { deriveRecoveryKeyPair } from './recovery.js';
import {
  RECOVERY_PROOF_BYTES,
  answerRecoveryChallenge,
  createRecoveryChallenge,
  recoveryProofMatches,
} from './recovery-challenge.js';
import { getSodium } from './sodium.js';

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe.each(RECOVERY_VECTORS)('vector: $name', (vector) => {
  it('answers the fixed challenge with the fixed proof', async () => {
    const pair = await deriveRecoveryKeyPair(fromHex(vector.bytes));
    expect(toHex(await answerRecoveryChallenge(fromHex(vector.sealedChallenge), pair))).toBe(vector.proof);
  });

  it('keeps the same proof on the server side', async () => {
    const { sealed, expected } = await createRecoveryChallenge(fromHex(vector.publicKey), fromHex(vector.challenge));
    expect(toHex(expected)).toBe(vector.proof);
    const pair = await deriveRecoveryKeyPair(fromHex(vector.bytes));
    expect(await answerRecoveryChallenge(sealed, pair)).toEqual(expected);
  });

  // The attack the shape exists for: a compromised server sends the recovery
  // grant as the challenge. It is rejected by length, before it is opened.
  it('refuses the recovery grant as a challenge', async () => {
    const pair = await deriveRecoveryKeyPair(fromHex(vector.bytes));
    await expect(answerRecoveryChallenge(fromHex(vector.grant), pair)).rejects.toThrow(CiphertextFormatError);
  });
});

describe('recovery challenge', () => {
  it('round-trips with fresh randomness and a new challenge each time', async () => {
    const pair = await deriveRecoveryKeyPair(fromHex(RECOVERY_VECTORS[2].bytes));
    const first = await createRecoveryChallenge(pair.publicKey);
    const second = await createRecoveryChallenge(pair.publicKey);
    expect(first.expected).not.toEqual(second.expected);
    const proof = await answerRecoveryChallenge(first.sealed, pair);
    expect(await recoveryProofMatches(first.expected, proof)).toBe(true);
    expect(await recoveryProofMatches(second.expected, proof)).toBe(false);
  });

  it('fails with DecryptionError for another recovery key', async () => {
    const owner = await deriveRecoveryKeyPair(fromHex(RECOVERY_VECTORS[0].bytes));
    const other = await deriveRecoveryKeyPair(fromHex(RECOVERY_VECTORS[1].bytes));
    const { sealed } = await createRecoveryChallenge(owner.publicKey);
    await expect(answerRecoveryChallenge(sealed, other)).rejects.toThrow(DecryptionError);
  });

  it('refuses a 40-byte message without the challenge prefix', async () => {
    const sodium = await getSodium();
    const pair = await deriveRecoveryKeyPair(fromHex(RECOVERY_VECTORS[0].bytes));
    const forged = new Uint8Array([1, ...sodium.crypto_box_seal(new Uint8Array(40), pair.publicKey)]);
    await expect(answerRecoveryChallenge(forged, pair)).rejects.toThrow(CiphertextFormatError);
  });

  it('rejects a proof of the wrong length without throwing', async () => {
    const expected = new Uint8Array(RECOVERY_PROOF_BYTES);
    expect(await recoveryProofMatches(expected, new Uint8Array(31))).toBe(false);
    expect(await recoveryProofMatches(expected, new Uint8Array(32))).toBe(true);
  });

  it('rejects a challenge of the wrong size', async () => {
    const pair = await generateKeyPair();
    await expect(createRecoveryChallenge(pair.publicKey, new Uint8Array(31))).rejects.toThrow(RangeError);
  });
});

describe('tenantKeyMatches', () => {
  it('accepts the matching secret key and refuses another', async () => {
    const tenant = await generateKeyPair();
    const other = await generateKeyPair();
    expect(await tenantKeyMatches(tenant.publicKey, tenant.secretKey)).toBe(true);
    expect(await tenantKeyMatches(tenant.publicKey, other.secretKey)).toBe(false);
  });

  it('refuses a server-made grant for a key of its own', async () => {
    const tenant = await generateKeyPair();
    const fake = await generateKeyPair();
    const recovery = await deriveRecoveryKeyPair(fromHex(RECOVERY_VECTORS[2].bytes));
    // What a compromised server could store as the recovery grant.
    const grant = await grantTenantKey(fake.secretKey, recovery.publicKey);
    expect(grant).toHaveLength(81);
    expect(await tenantKeyMatches(tenant.publicKey, fake.secretKey)).toBe(false);
  });
});
