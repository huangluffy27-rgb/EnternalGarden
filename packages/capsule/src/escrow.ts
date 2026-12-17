import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

import { toBuffer } from "./bytes.js";

const WRAP_VERSION = 1;
const WRAP_IV_LENGTH = 12;
const WRAP_TAG_LENGTH = 16;
const WRAP_PREFIX_LENGTH = 1 + 33 + WRAP_IV_LENGTH;
const WRAP_AAD = new TextEncoder().encode("EternalGarden:v1:key-wrap");
const DERIVE_SALT = new TextEncoder().encode("EternalGarden:v1:recipient-salt");
const DERIVE_INFO = new TextEncoder().encode("EternalGarden:v1:recipient-key");

export type CipherHash = `0x${string}`;

export interface RecipientKeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export class EscrowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EscrowError";
  }
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function fromHex(value: string): Uint8Array {
  const clean = value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new EscrowError("Value is not a hex string");
  }
  const output = new Uint8Array(clean.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

function hashBytes(bytes: Uint8Array): CipherHash {
  return `0x${toHex(keccak_256(bytes))}`;
}

async function importAesKey(rawKey: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  if (rawKey.byteLength !== 32) throw new EscrowError("AES-256-GCM key must be 32 bytes");
  return crypto.subtle.importKey("raw", toBuffer(rawKey), { name: "AES-GCM" }, false, [usage]);
}

function deriveSecretKey(signature: Uint8Array): Uint8Array {
  for (let counter = 0; counter < 16; counter += 1) {
    const info = concatBytes(DERIVE_INFO, new Uint8Array([counter]));
    const candidate = hkdf(sha256, signature, DERIVE_SALT, info, 32);
    if (secp256k1.utils.isValidSecretKey(candidate)) return candidate;
  }
  throw new EscrowError("Unable to derive a valid recipient secret key");
}

/**
 * Deterministically derives the recipient encryption key pair from a wallet signature.
 * The same wallet and the same signed message always produce the same key pair.
 */
export function deriveRecipientKeyPair(signature: Uint8Array | string): RecipientKeyPair {
  const bytes = typeof signature === "string" ? fromHex(signature) : Uint8Array.from(signature);
  if (bytes.byteLength < 32) throw new EscrowError("Signature is too short to derive a key");
  const secretKey = deriveSecretKey(bytes);
  return { secretKey, publicKey: secp256k1.getPublicKey(secretKey, true) };
}

/** Creates a throwaway recipient key pair for tests and local demos. */
export function createRecipientKeyPair(): RecipientKeyPair {
  const secretKey = secp256k1.utils.randomSecretKey();
  return { secretKey, publicKey: secp256k1.getPublicKey(secretKey, true) };
}

export function validateRecipientPublicKey(publicKey: Uint8Array | string): Uint8Array {
  const bytes = typeof publicKey === "string" ? fromHex(publicKey) : Uint8Array.from(publicKey);
  if (!secp256k1.utils.isValidPublicKey(bytes)) throw new EscrowError("Recipient public key is invalid");
  return bytes;
}

/** Hashes a 20-byte wallet address into the on-chain `recipientHash`. */
export function recipientHashOf(address: string): CipherHash {
  const bytes = fromHex(address);
  if (bytes.byteLength !== 20) throw new EscrowError("Recipient address must be 20 bytes");
  return hashBytes(bytes);
}

export function keyHashOf(contentKey: Uint8Array): CipherHash {
  return hashBytes(contentKey);
}

export function vaultCommitmentOf(capsule: Uint8Array, wrappedKey: Uint8Array): CipherHash {
  return hashBytes(concatBytes(capsule, wrappedKey));
}

/**
 * Wraps a content key for a recipient public key using ECIES over secp256k1.
 * Layout: version(1) | ephemeralPubKey(33) | iv(12) | ciphertext+tag(48)。
 */
export async function wrapContentKey(
  contentKey: Uint8Array,
  recipientPublicKey: Uint8Array | string,
): Promise<Uint8Array> {
  if (contentKey.byteLength !== 32) throw new EscrowError("Content key must be 32 bytes");
  const publicKey = validateRecipientPublicKey(recipientPublicKey);

  const ephemeralSecret = secp256k1.utils.randomSecretKey();
  const ephemeralPublic = secp256k1.getPublicKey(ephemeralSecret, true);
  const shared = secp256k1.getSharedSecret(ephemeralSecret, publicKey, true);
  const wrapKey = hkdf(sha256, shared, concatBytes(ephemeralPublic, publicKey), WRAP_AAD, 32);

  const iv = crypto.getRandomValues(new Uint8Array(WRAP_IV_LENGTH));
  const key = await importAesKey(wrapKey, "encrypt");
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: WRAP_AAD, tagLength: 128 },
    key,
    toBuffer(contentKey),
  );

  const ciphertext = new Uint8Array(encrypted);
  if (ciphertext.byteLength !== 32 + WRAP_TAG_LENGTH) throw new EscrowError("Unexpected wrapped key length");
  const output = new Uint8Array(WRAP_PREFIX_LENGTH + ciphertext.byteLength);
  output[0] = WRAP_VERSION;
  output.set(ephemeralPublic, 1);
  output.set(iv, 34);
  output.set(ciphertext, WRAP_PREFIX_LENGTH);
  return output;
}

export async function unwrapContentKey(
  wrappedKey: Uint8Array,
  recipientSecretKey: Uint8Array,
): Promise<Uint8Array> {
  if (wrappedKey.byteLength !== WRAP_PREFIX_LENGTH + 32 + WRAP_TAG_LENGTH) {
    throw new EscrowError("Wrapped key has an unexpected length");
  }
  if (wrappedKey[0] !== WRAP_VERSION) throw new EscrowError("Unsupported wrapped key version");

  const ephemeralPublic = wrappedKey.slice(1, 34);
  const iv = wrappedKey.slice(34, 46);
  const ciphertext = wrappedKey.slice(46);
  const shared = secp256k1.getSharedSecret(recipientSecretKey, ephemeralPublic, true);
  const wrapKey = hkdf(sha256, shared, concatBytes(ephemeralPublic, secp256k1.getPublicKey(recipientSecretKey, true)), WRAP_AAD, 32);

  const key = await importAesKey(wrapKey, "decrypt");
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: WRAP_AAD, tagLength: 128 },
      key,
      toBuffer(ciphertext),
    );
    return new Uint8Array(decrypted);
  } catch {
    throw new EscrowError("Wrapped key cannot be opened by this recipient");
  }
}
