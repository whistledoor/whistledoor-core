import { CiphertextFormatError, DecryptionError } from './errors.js';
import { KEY_BYTES, assertLength, readVersioned, versioned } from './format.js';
import type { KeyPair } from './keys.js';
import { getSodium } from './sodium.js';

// crypto-design.md section 4, recovery proof. A handler who lost their second
// factor proves they hold the recovery key by opening a challenge sealed to
// `recoveryPk`. Two things keep a compromised server from turning this into a
// way to read `tenantSk`, which is sealed to the same key in the recovery grant:
//
// - The challenge has its own shape (`WDchal01` || 32 random bytes), so a grant
//   sent as a challenge has the wrong length and is rejected before it is opened.
// - The client returns a keyed hash of the random bytes, never the bytes, so even
//   a challenge that slipped through would give the server nothing it can use.

/** Random part of a challenge. */
export const RECOVERY_CHALLENGE_BYTES = 32;

/** Length of a proof and of the value the server keeps. */
export const RECOVERY_PROOF_BYTES = 32;

const CHALLENGE_PREFIX = new TextEncoder().encode('WDchal01');
const PLAINTEXT_BYTES = CHALLENGE_PREFIX.length + RECOVERY_CHALLENGE_BYTES;
// crypto_generichash key, so a proof never equals a hash computed anywhere else.
const PROOF_KEY = new TextEncoder().encode('WDrcvr01 recovery proof');

export interface RecoveryChallenge {
  /** `0x01 || crypto_box_seal("WDchal01" || random, recoveryPk)`: goes to the client. */
  sealed: Uint8Array;
  /** The proof a holder of the recovery key will send: the only thing the server keeps. */
  expected: Uint8Array;
}

/**
 * Server side: a fresh challenge for `recoveryPk`. `random` is for test vectors
 * only; production callers omit it and get `randombytes_buf(32)`.
 */
export async function createRecoveryChallenge(recoveryPk: Uint8Array, random?: Uint8Array): Promise<RecoveryChallenge> {
  const sodium = await getSodium();
  assertLength('recoveryPk', recoveryPk, KEY_BYTES);
  const challenge = random ? Uint8Array.from(random) : sodium.randombytes_buf(RECOVERY_CHALLENGE_BYTES);
  assertLength('challenge', challenge, RECOVERY_CHALLENGE_BYTES);
  const plaintext = new Uint8Array(PLAINTEXT_BYTES);
  plaintext.set(CHALLENGE_PREFIX);
  plaintext.set(challenge, CHALLENGE_PREFIX.length);
  try {
    return {
      sealed: versioned(sodium.crypto_box_seal(plaintext, recoveryPk)),
      expected: sodium.crypto_generichash(RECOVERY_PROOF_BYTES, challenge, PROOF_KEY),
    };
  } finally {
    sodium.memzero(plaintext);
    sodium.memzero(challenge);
  }
}

/**
 * Client side: opens the challenge with the recovery key pair and returns the
 * proof. Never returns what it opened. Throws CiphertextFormatError for anything
 * that is not a challenge (a grant included) and DecryptionError for a wrong key.
 */
export async function answerRecoveryChallenge(sealed: Uint8Array, recovery: KeyPair): Promise<Uint8Array> {
  const sodium = await getSodium();
  assertLength('recovery publicKey', recovery.publicKey, KEY_BYTES);
  assertLength('recovery secretKey', recovery.secretKey, KEY_BYTES);
  const body = readVersioned(sealed, sodium.crypto_box_SEALBYTES + PLAINTEXT_BYTES);
  let opened: Uint8Array;
  try {
    opened = sodium.crypto_box_seal_open(body, recovery.publicKey, recovery.secretKey);
  } catch {
    throw new DecryptionError('Cannot open the recovery challenge with this key');
  }
  try {
    if (!CHALLENGE_PREFIX.every((byte, index) => opened[index] === byte)) {
      throw new CiphertextFormatError('Not a recovery challenge');
    }
    return sodium.crypto_generichash(RECOVERY_PROOF_BYTES, opened.subarray(CHALLENGE_PREFIX.length), PROOF_KEY);
  } finally {
    sodium.memzero(opened);
  }
}

/** Server side: constant-time comparison of the kept value with the client's proof. */
export async function recoveryProofMatches(expected: Uint8Array, proof: Uint8Array): Promise<boolean> {
  const sodium = await getSodium();
  assertLength('expected', expected, RECOVERY_PROOF_BYTES);
  return proof.length === RECOVERY_PROOF_BYTES && sodium.memcmp(expected, proof);
}
