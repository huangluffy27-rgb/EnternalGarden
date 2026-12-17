/**
 * End-to-end check for plan B (local Hardhat node or Monad Testnet + vault service).
 * Covers multiple flowers under one garden: one escrowed flower and one plain flower.
 *
 * Prereqs (run from the repository root):
 *   1. deploy the contract (local `hardhat deploy --network default`, or the testnet deployment)
 *   2. VAULT_CONTRACT / VAULT_RPC_URL pointed at that deployment, then start the vault
 *   3. node packages/hardhat/scripts/vault-e2e.mjs
 *
 * Remote networks: set E2E_RPC_URL, E2E_OWNER_KEY (funded deployer key), E2E_DEPLOYMENT and E2E_CHAIN_ID.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  createRecipientKeyPair,
  decryptCapsule,
  encryptCapsuleForRecipient,
  encryptTextCapsule,
  hashCapsule,
  keyHashOf,
  unwrapContentKey,
} from "../../capsule/dist/index.js";
import { Contract, JsonRpcProvider, Wallet, parseEther } from "ethers";

const RPC_URL = process.env.E2E_RPC_URL ?? "http://127.0.0.1:8545";
const VAULT_URL = process.env.E2E_VAULT_URL ?? "http://127.0.0.1:8790";
const VAULT_DATA_DIR = process.env.E2E_VAULT_DATA_DIR ?? "";
const OWNER_KEY = process.env.E2E_OWNER_KEY ?? "";
const EXPECTED_CHAIN_ID = BigInt(process.env.E2E_CHAIN_ID ?? "31337");
const ZERO_HASH = `0x${"00".repeat(32)}`;
const SECRET = "端到端联调：这封信只该由指定钱包在封存后打开。";
const PLAIN_SECRET = "同一花园里的第二朵花（普通模式）。";

const here = path.dirname(fileURLToPath(import.meta.url));
const deploymentPath =
  process.env.E2E_DEPLOYMENT ?? path.join(here, "../deployments/default/EternalGarden.json");
const deployment = JSON.parse(readFileSync(deploymentPath, "utf8"));

const toHex = bytes => `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;

const fromHex = value => {
  const clean = value.startsWith("0x") ? value.slice(2) : value;
  const output = new Uint8Array(clean.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
};

async function post(pathname, body) {
  const response = await fetch(`${VAULT_URL}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function get(pathname) {
  const response = await fetch(`${VAULT_URL}${pathname}`);
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

function step(name) {
  console.log(`\n▶ ${name}`);
}

const provider = new JsonRpcProvider(RPC_URL);
let owner;
let witness;
let recipient;
if (OWNER_KEY) {
  owner = new Wallet(OWNER_KEY, provider);
  witness = Wallet.createRandom().connect(provider);
  const funding = await owner.sendTransaction({ to: witness.address, value: parseEther("0.03") });
  await funding.wait();
  recipient = Wallet.createRandom();
  console.log("remote mode: witness funded from owner; recipient is a fresh address");
} else {
  const baseIndex = Number(process.env.E2E_ACCOUNT_BASE ?? 0);
  owner = await provider.getSigner(baseIndex);
  witness = await provider.getSigner(baseIndex + 1);
  recipient = await provider.getSigner(baseIndex + 2);
}
const ownerAddress = await owner.getAddress();
const witnessAddress = await witness.getAddress();
const recipientAddress = await recipient.getAddress();

const garden = new Contract(deployment.address, deployment.abi, owner);
const gardenAsWitness = garden.connect(witness);

console.log(`contract ${deployment.address}`);
console.log(`owner ${ownerAddress}`);
console.log(`witness ${witnessAddress}`);
console.log(`recipient ${recipientAddress}`);

step("健康检查：本地链与托管库");
assert.equal(await provider.getNetwork().then(network => network.chainId), EXPECTED_CHAIN_ID, "chain id");
const health = await get("/health");
assert.equal(health.status, 200, "vault health");
assert.equal(health.body.contract.toLowerCase(), deployment.address.toLowerCase(), "vault points at this contract");
console.log("ok");

step("接收人登记加密公钥");
const recipientKeys = createRecipientKeyPair();
const registered = await post("/register", {
  address: recipientAddress,
  publicKey: toHex(recipientKeys.publicKey),
});
assert.equal(registered.status, 200, JSON.stringify(registered.body));
const pubkeyLookup = await get(`/pubkey?address=${recipientAddress}`);
assert.equal(pubkeyLookup.status, 200);
assert.equal(pubkeyLookup.body.publicKey, toHex(recipientKeys.publicKey));

step("本地加密并托管（主人不可再解密，库方也解不开）");
const escrowed = await encryptCapsuleForRecipient(new TextEncoder().encode(SECRET), {
  address: recipientAddress,
  publicKey: recipientKeys.publicKey,
});

step("链上种下两朵花（一园多花；第 0 朵在种花交易里直接带上托管承诺）");
const plantReceipt = await (
  await garden.plant(
    escrowed.cipherHash,
    ZERO_HASH,
    escrowed.vaultCommitment,
    escrowed.recipientHash,
    escrowed.keyHash,
  )
).wait();
assert.ok(plantReceipt);
let flowers = await garden.flowersOf(ownerAddress);
assert.equal(flowers.length, 1, "first flower planted");
const flowerId = flowers.length - 1;
assert.equal(flowers[flowerId].cipherHash, escrowed.cipherHash);
assert.equal(flowers[flowerId].vaultCommitment, escrowed.vaultCommitment);

const plain = await encryptTextCapsule(PLAIN_SECRET);
await (await garden.plant(plain.cipherHash, ZERO_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH)).wait();
flowers = await garden.flowersOf(ownerAddress);
assert.equal(flowers.length, 2, "second flower coexists with the first");
assert.equal(flowers[1].cipherHash, plain.cipherHash);
assert.equal(flowers[1].vaultCommitment, ZERO_HASH);
console.log("flower ids 0 and 1 both GROWING");

step("上传托管（绑定到第 0 朵花）并登记托管承诺");
const escrowBody = {
  owner: ownerAddress,
  flowerId,
  cipherHash: escrowed.cipherHash,
  recipientHash: escrowed.recipientHash,
  keyHash: escrowed.keyHash,
  vaultCommitment: escrowed.vaultCommitment,
  capsule: toHex(escrowed.capsule),
  wrappedKey: toHex(escrowed.wrappedKey),
};
const stored = await post("/escrow", escrowBody);
assert.equal(stored.status, 201, JSON.stringify(stored.body));

step("托管只写一次：重复提交必须被拒绝");
const duplicate = await post("/escrow", escrowBody);
assert.equal(duplicate.status, 409);

const flower = await garden.flowerOf(ownerAddress, flowerId);
assert.equal(flower.vaultCommitment, escrowed.vaultCommitment);
assert.equal(await garden.isRevealable(ownerAddress, flowerId), false);

step("未到期时领取必须被拒绝");
const early = await get(`/claim?owner=${ownerAddress}&flower=${flowerId}&address=${recipientAddress}`);
assert.equal(early.status, 409, JSON.stringify(early.body));
assert.equal(early.body.capsule, undefined);

step("非指定钱包领取必须被拒绝");
const wrongWallet = await get(`/claim?owner=${ownerAddress}&flower=${flowerId}&address=${witnessAddress}`);
assert.equal(wrongWallet.status, 403);

step("推进时间到封存窗口之后，由第三方一次交易封存全部到期花");
if (OWNER_KEY) {
  const deadline = Number(await garden.deadlineOf(ownerAddress));
  const waitMs = deadline * 1000 - Date.now() + 3000;
  if (waitMs > 0) {
    console.log(`waiting ${Math.ceil(waitMs / 1000)}s for the inactivity window on chain...`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const tx = await gardenAsWitness.sealExpired(ownerAddress);
      await tx.wait();
      break;
    } catch (error) {
      console.log(`sealExpired not ready yet (${attempt + 1}/10), retrying in 3s`);
      if (attempt === 9) throw error;
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
} else {
  await provider.send("evm_increaseTime", [91]);
  await provider.send("evm_mine", []);
  await (await gardenAsWitness.sealExpired(ownerAddress)).wait();
}
assert.equal(await garden.isRevealable(ownerAddress, flowerId), true);
assert.equal(Number((await garden.flowerOf(ownerAddress, 0)).state), 2);
assert.equal(Number((await garden.flowerOf(ownerAddress, 1)).state), 2);

step("指定钱包领取第 0 朵花并本地解密");
const claimed = await get(`/claim?owner=${ownerAddress}&flower=${flowerId}&address=${recipientAddress}`);
assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
const capsule = fromHex(claimed.body.capsule);
const wrappedKey = fromHex(claimed.body.wrappedKey);
assert.equal(hashCapsule(capsule), claimed.body.cipherHash);
assert.equal(hashCapsule(capsule), escrowed.cipherHash);

const contentKey = await unwrapContentKey(wrappedKey, recipientKeys.secretKey);
assert.equal(keyHashOf(contentKey), claimed.body.keyHash);
const plaintext = new TextDecoder().decode(await decryptCapsule(capsule, contentKey));
assert.equal(plaintext, SECRET);
console.log(`decrypted: ${plaintext}`);

step("没有托管的第 1 朵花不可领取");
const plainClaim = await get(`/claim?owner=${ownerAddress}&flower=1&address=${recipientAddress}`);
assert.equal(plainClaim.status, 404);

step("信封被篡改时必须解不开");
const tampered = wrappedKey.slice();
tampered[tampered.length - 1] ^= 0x01;
await assert.rejects(() => unwrapContentKey(tampered, recipientKeys.secretKey));

step("托管库落盘内容不含明文");
if (VAULT_DATA_DIR) {
  const files = readdirSync(VAULT_DATA_DIR, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath ?? entry.path, entry.name));
  const needle = Buffer.from(SECRET, "utf8");
  for (const file of files) {
    assert.equal(readFileSync(file).includes(needle), false, `plaintext leaked into ${file}`);
  }
  console.log(`scanned ${files.length} files under ${VAULT_DATA_DIR}`);
}

console.log("\n✅ E2E PASS：一园多花 + 加密 → 托管 → 拒领 → 封存 → 领取 → 解密 → 防篡改");
