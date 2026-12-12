/**
 * End-to-end check for plan B (local Hardhat node + vault service).
 *
 * Prereqs (run from the repository root):
 *   1. hardhat node            -> http://127.0.0.1:8545
 *   2. hardhat deploy --network default
 *   3. VAULT_CONTRACT / VAULT_RPC_URL pointed at the local deployment, then start the vault
 *   4. node packages/hardhat/scripts/vault-e2e.mjs
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  createRecipientKeyPair,
  decryptCapsule,
  encryptCapsuleForRecipient,
  hashCapsule,
  keyHashOf,
  unwrapContentKey,
} from "../../capsule/dist/index.js";
import { Contract, JsonRpcProvider } from "ethers";

const RPC_URL = process.env.E2E_RPC_URL ?? "http://127.0.0.1:8545";
const VAULT_URL = process.env.E2E_VAULT_URL ?? "http://127.0.0.1:8790";
const VAULT_DATA_DIR = process.env.E2E_VAULT_DATA_DIR ?? "";
const ZERO_HASH = `0x${"00".repeat(32)}`;
const SECRET = "端到端联调：这封信只该由指定钱包在封存后打开。";

const here = path.dirname(fileURLToPath(import.meta.url));
const deploymentPath = path.join(here, "../../hardhat/deployments/default/EternalGarden.json");
const deployment = JSON.parse(readFileSync(deploymentPath, "utf8"));

const toHex = bytes =>
  `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;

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
const baseIndex = Number(process.env.E2E_ACCOUNT_BASE ?? 0);
const owner = await provider.getSigner(baseIndex);
const witness = await provider.getSigner(baseIndex + 1);
const recipient = await provider.getSigner(baseIndex + 2);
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
assert.equal(await provider.getNetwork().then(network => network.chainId), 31337n, "local chain id");
const health = await get("/health");
assert.equal(health.status, 200, "vault health");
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
const escrowBody = {
  owner: ownerAddress,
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

step("链上种花并登记托管承诺");
await (await garden.plant(escrowed.cipherHash, ZERO_HASH)).wait();
await (await garden.setVault(escrowed.vaultCommitment, escrowed.recipientHash, escrowed.keyHash)).wait();
const vault = await garden.vaultOf(ownerAddress);
assert.equal(vault.vaultCommitment, escrowed.vaultCommitment);
assert.equal(await garden.isRevealable(ownerAddress), false);

step("未到期时领取必须被拒绝");
const early = await get(`/claim?owner=${ownerAddress}&address=${recipientAddress}`);
assert.equal(early.status, 409, JSON.stringify(early.body));
assert.equal(early.body.capsule, undefined);

step("非指定钱包领取必须被拒绝");
const wrongWallet = await get(`/claim?owner=${ownerAddress}&address=${witnessAddress}`);
assert.equal(wrongWallet.status, 403);

step("推进时间到封存窗口之后，由第三方见证花开");
await provider.send("evm_increaseTime", [91]);
await provider.send("evm_mine", []);
await (await gardenAsWitness.sealEternally(ownerAddress)).wait();
assert.equal(await garden.isRevealable(ownerAddress), true);

step("指定钱包领取并本地解密");
const claimed = await get(`/claim?owner=${ownerAddress}&address=${recipientAddress}`);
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

console.log("\n✅ E2E PASS：加密 → 托管 → 种花 → 拒领 → 封存 → 领取 → 解密 → 防篡改");
