import assert from "node:assert/strict";
import test from "node:test";

import {
  CapsuleError,
  EscrowError,
  createRecipientKeyPair,
  decryptEscrowedCapsule,
  deriveRecipientKeyPair,
  encryptCapsuleForRecipient,
  hashCapsule,
  keyHashOf,
  recipientHashOf,
  unwrapContentKey,
  vaultCommitmentOf,
  wrapContentKey,
} from "../src/index.js";

const RECIPIENT = "0x0E59D4A1C0Ab5cF2CdC9646854F85ADeb7E67390";

test("round-trips an escrowed capsule with the designated recipient", async () => {
  const recipient = createRecipientKeyPair();
  const secret = new TextEncoder().encode("给十年后的你：这封信只该由你打开。");

  const escrowed = await encryptCapsuleForRecipient(secret, {
    address: RECIPIENT,
    publicKey: recipient.publicKey,
  });

  assert.match(escrowed.cipherHash, /^0x[0-9a-f]{64}$/);
  assert.equal(escrowed.wrappedKey.byteLength, 94);
  assert.equal(escrowed.cipherHash, hashCapsule(escrowed.capsule));
  assert.equal(escrowed.vaultCommitment, vaultCommitmentOf(escrowed.capsule, escrowed.wrappedKey));
  assert.equal(escrowed.recipientHash, recipientHashOf(RECIPIENT));

  const plaintext = await decryptEscrowedCapsule(escrowed.capsule, escrowed.wrappedKey, recipient.secretKey);
  assert.deepEqual(plaintext, secret);
});

test("keeps the content key hidden behind the wrapped key", async () => {
  const recipient = createRecipientKeyPair();
  const escrowed = await encryptCapsuleForRecipient(new TextEncoder().encode("hidden"), {
    address: RECIPIENT,
    publicKey: recipient.publicKey,
  });

  const contentKey = await unwrapContentKey(escrowed.wrappedKey, recipient.secretKey);
  assert.equal(keyHashOf(contentKey), escrowed.keyHash);
  assert.equal(Buffer.from(escrowed.capsule).includes(Buffer.from(contentKey)), false);
});

test("rejects a different recipient key", async () => {
  const recipient = createRecipientKeyPair();
  const stranger = createRecipientKeyPair();
  const escrowed = await encryptCapsuleForRecipient(new TextEncoder().encode("only for one"), {
    address: RECIPIENT,
    publicKey: recipient.publicKey,
  });

  await assert.rejects(
    decryptEscrowedCapsule(escrowed.capsule, escrowed.wrappedKey, stranger.secretKey),
    EscrowError,
  );
});

test("detects tampering with the capsule or the wrapped key", async () => {
  const recipient = createRecipientKeyPair();
  const escrowed = await encryptCapsuleForRecipient(new TextEncoder().encode("tamper check"), {
    address: RECIPIENT,
    publicKey: recipient.publicKey,
  });

  const changedCapsule = escrowed.capsule.slice();
  const capsuleIndex = changedCapsule.length - 1;
  changedCapsule[capsuleIndex] = (changedCapsule[capsuleIndex] ?? 0) ^ 0x01;
  assert.notEqual(hashCapsule(changedCapsule), escrowed.cipherHash);

  const changedWrapped = escrowed.wrappedKey.slice();
  const wrappedIndex = changedWrapped.length - 1;
  changedWrapped[wrappedIndex] = (changedWrapped[wrappedIndex] ?? 0) ^ 0x01;
  await assert.rejects(
    decryptEscrowedCapsule(escrowed.capsule, changedWrapped, recipient.secretKey),
    EscrowError,
  );
});

test("derives a stable recipient key pair from a wallet signature", () => {
  const signature = new Uint8Array(65).fill(7);
  const first = deriveRecipientKeyPair(signature);
  const second = deriveRecipientKeyPair(`0x${Buffer.from(signature).toString("hex")}`);

  assert.deepEqual(first.publicKey, second.publicKey);
  assert.deepEqual(first.secretKey, second.secretKey);
  assert.equal(first.publicKey.byteLength, 33);

  const other = deriveRecipientKeyPair(new Uint8Array(65).fill(8));
  assert.notDeepEqual(first.publicKey, other.publicKey);
});

test("rejects invalid recipient inputs", async () => {
  await assert.rejects(
    wrapContentKey(new Uint8Array(32), new Uint8Array(33).fill(1)),
    EscrowError,
  );
  assert.throws(() => recipientHashOf("0x1234"), EscrowError);
  await assert.rejects(
    encryptCapsuleForRecipient(new Uint8Array(), {
      address: RECIPIENT,
      publicKey: createRecipientKeyPair().publicKey,
    }),
    CapsuleError,
  );
});
