import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

const PORT = Number(process.env.VAULT_PORT ?? 8790);
const RPC_URL = process.env.VAULT_RPC_URL ?? "https://testnet-rpc.monad.xyz";
const CONTRACT = (process.env.VAULT_CONTRACT ?? "0x848118da99a88b93f81f79fc2f8ef5b9a7ea87e9").toLowerCase();
const DATA_DIR = process.env.VAULT_DATA_DIR ?? path.resolve(process.cwd(), "data");
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const POLL_MS = Number(process.env.VAULT_POLL_MS ?? 5000);

const ESCROW_DIR = path.join(DATA_DIR, "escrow");
const RECIPIENTS_FILE = path.join(DATA_DIR, "recipients.json");

const REVEALABLE_SELECTOR = toHex(keccak_256(new TextEncoder().encode("isRevealable(address,uint256)")).slice(0, 4));

function toHex(bytes) {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function fromHex(value) {
  const clean = value.startsWith("0x") ? value.slice(2) : value;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const output = new Uint8Array(clean.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

function keccakHex(bytes) {
  return toHex(keccak_256(bytes));
}

function isHash(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function isAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function normalizeFlowerId(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function hashAddress(address) {
  return `0x${keccakHex(fromHex(address))}`;
}

function escrowDir(owner, flowerId) {
  return path.join(ESCROW_DIR, owner.toLowerCase(), String(flowerId));
}

function metaPath(owner, flowerId) {
  return path.join(escrowDir(owner, flowerId), "meta.json");
}

async function readMeta(owner, flowerId) {
  const file = metaPath(owner, flowerId);
  if (!existsSync(file)) return null;
  return JSON.parse(await readFile(file, "utf8"));
}

async function writeMeta(owner, flowerId, meta) {
  await mkdir(escrowDir(owner, flowerId), { recursive: true });
  await writeFile(metaPath(owner, flowerId), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
}

async function readRecipients() {
  if (!existsSync(RECIPIENTS_FILE)) return {};
  return JSON.parse(await readFile(RECIPIENTS_FILE, "utf8"));
}

async function saveRecipient(address, publicKey) {
  const recipients = await readRecipients();
  recipients[address.toLowerCase()] = publicKey;
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(RECIPIENTS_FILE, `${JSON.stringify(recipients, null, 2)}\n`, "utf8");
}

/** Reads `isRevealable(owner, flowerId)` from the chain. Returns null when the chain cannot be reached. */
async function readRevealable(owner, flowerId) {
  const ownerArg = owner.slice(2).toLowerCase().padStart(64, "0");
  const flowerArg = flowerId.toString(16).padStart(64, "0");
  const data = `0x${REVEALABLE_SELECTOR}${ownerArg}${flowerArg}`;
  try {
    const response = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: CONTRACT, data }, "latest"] }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (typeof payload.result !== "string") return null;
    return BigInt(payload.result) === 1n;
  } catch {
    return null;
  }
}

function send(response, status, body) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "cache-control": "no-store",
  });
  response.end(payload);
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleRegister(body) {
  if (!isAddress(body.address)) return [400, { error: "address is invalid" }];
  const publicKey = fromHex(body.publicKey ?? "");
  if (!secp256k1.utils.isValidPublicKey(publicKey)) return [400, { error: "publicKey is invalid" }];
  const publicKeyHex = `0x${toHex(publicKey)}`;
  await saveRecipient(body.address, publicKeyHex);
  return [200, { address: body.address.toLowerCase(), publicKey: publicKeyHex }];
}

async function handleEscrow(body) {
  const { owner, cipherHash, recipientHash, keyHash, vaultCommitment } = body;
  const flowerId = normalizeFlowerId(body.flowerId);
  if (!isAddress(owner)) return [400, { error: "owner is invalid" }];
  if (flowerId === null) return [400, { error: "flowerId is invalid" }];
  if (!isHash(cipherHash) || !isHash(recipientHash) || !isHash(keyHash) || !isHash(vaultCommitment)) {
    return [400, { error: "commitments must be 32-byte hex values" }];
  }

  let capsule;
  let wrappedKey;
  try {
    capsule = fromHex(body.capsule ?? "");
    wrappedKey = fromHex(body.wrappedKey ?? "");
  } catch {
    return [400, { error: "capsule or wrappedKey is not hex" }];
  }
  if (capsule.byteLength === 0 || wrappedKey.byteLength !== 94) {
    return [400, { error: "capsule is empty or wrappedKey has an unexpected length" }];
  }

  const combined = new Uint8Array(capsule.byteLength + wrappedKey.byteLength);
  combined.set(capsule, 0);
  combined.set(wrappedKey, capsule.byteLength);

  if (`0x${keccakHex(capsule)}` !== cipherHash.toLowerCase()) return [400, { error: "cipherHash mismatch" }];
  if (`0x${keccakHex(combined)}` !== vaultCommitment.toLowerCase()) return [400, { error: "vaultCommitment mismatch" }];

  const directory = escrowDir(owner, flowerId);
  await mkdir(directory, { recursive: true });
  const capsuleFile = path.join(directory, "capsule.bin");
  if (existsSync(capsuleFile)) {
    return [409, { error: "escrow is write-once and already exists for this flower" }];
  }

  await writeFile(capsuleFile, Buffer.from(capsule), { flag: "wx" });
  await writeFile(path.join(directory, "wrapped_key.bin"), Buffer.from(wrappedKey), { flag: "wx" });
  const meta = {
    owner: owner.toLowerCase(),
    flowerId,
    cipherHash: cipherHash.toLowerCase(),
    recipientHash: recipientHash.toLowerCase(),
    keyHash: keyHash.toLowerCase(),
    vaultCommitment: vaultCommitment.toLowerCase(),
    createdAt: new Date().toISOString(),
    state: "ESCROWED",
  };
  await writeMeta(owner, flowerId, meta);
  return [201, { owner: meta.owner, flowerId, state: meta.state, vaultCommitment: meta.vaultCommitment }];
}

async function handleStatus(owner, flowerParam) {
  const flowerId = normalizeFlowerId(flowerParam);
  if (!isAddress(owner)) return [400, { error: "owner is invalid" }];
  if (flowerId === null) return [400, { error: "flowerId is invalid" }];
  const meta = await readMeta(owner, flowerId);
  if (!meta) return [404, { error: "no escrow for this flower" }];
  return [200, { owner: meta.owner, flowerId, state: meta.state, vaultCommitment: meta.vaultCommitment }];
}

async function handleClaim(owner, flowerParam, address) {
  const flowerId = normalizeFlowerId(flowerParam);
  if (!isAddress(owner) || !isAddress(address)) return [400, { error: "owner or address is invalid" }];
  if (flowerId === null) return [400, { error: "flowerId is invalid" }];
  const meta = await readMeta(owner, flowerId);
  if (!meta) return [404, { error: "no escrow for this flower" }];
  if (hashAddress(address) !== meta.recipientHash) return [403, { error: "this wallet is not the designated recipient" }];

  const revealable = await readRevealable(owner, flowerId);
  if (revealable === null) return [503, { error: "cannot confirm the flower state on chain" }];
  if (!revealable) return [409, { error: "the flower is still growing; the escrow is not deliverable yet" }];

  if (meta.state !== "DELIVERABLE") {
    meta.state = "DELIVERABLE";
    await writeMeta(owner, flowerId, meta);
  }

  const capsule = await readFile(path.join(escrowDir(owner, flowerId), "capsule.bin"));
  const wrappedKey = await readFile(path.join(escrowDir(owner, flowerId), "wrapped_key.bin"));
  return [
    200,
    {
      owner: meta.owner,
      flowerId,
      cipherHash: meta.cipherHash,
      keyHash: meta.keyHash,
      vaultCommitment: meta.vaultCommitment,
      capsule: toHex(capsule),
      wrappedKey: toHex(wrappedKey),
    },
  ];
}

async function handlePubkey(address) {
  if (!isAddress(address)) return [400, { error: "address is invalid" }];
  const recipients = await readRecipients();
  const publicKey = recipients[address.toLowerCase()];
  if (!publicKey) return [404, { error: "recipient has not registered an encryption key" }];
  return [200, { address: address.toLowerCase(), publicKey }];
}

const server = createServer(async (request, response) => {
  if (request.method === "OPTIONS") return send(response, 204, {});

  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  try {
    if (request.method === "GET" && url.pathname === "/health") {
      return send(response, 200, { ok: true, contract: CONTRACT, rpc: RPC_URL });
    }
    if (request.method === "GET" && url.pathname === "/pubkey") {
      const [status, body] = await handlePubkey(url.searchParams.get("address") ?? "");
      return send(response, status, body);
    }
    if (request.method === "GET" && url.pathname === "/status") {
      const [status, body] = await handleStatus(url.searchParams.get("owner") ?? "", url.searchParams.get("flower") ?? "");
      return send(response, status, body);
    }
    if (request.method === "GET" && url.pathname === "/claim") {
      const [status, body] = await handleClaim(
        url.searchParams.get("owner") ?? "",
        url.searchParams.get("flower") ?? "",
        url.searchParams.get("address") ?? "",
      );
      return send(response, status, body);
    }
    if (request.method === "POST") {
      const body = JSON.parse((await readBody(request)) || "{}");
      if (url.pathname === "/register") {
        const [status, payload] = await handleRegister(body);
        return send(response, status, payload);
      }
      if (url.pathname === "/escrow") {
        const [status, payload] = await handleEscrow(body);
        return send(response, status, payload);
      }
    }
    return send(response, 404, { error: "not found" });
  } catch (error) {
    return send(response, 400, { error: error instanceof Error ? error.message : "request failed" });
  }
});

async function listEscrows() {
  if (!existsSync(ESCROW_DIR)) return [];
  const escrows = [];
  for (const ownerEntry of await readdir(ESCROW_DIR, { withFileTypes: true })) {
    if (!ownerEntry.isDirectory() || !isAddress(ownerEntry.name)) continue;
    for (const flowerEntry of await readdir(path.join(ESCROW_DIR, ownerEntry.name), { withFileTypes: true })) {
      if (!flowerEntry.isDirectory() || normalizeFlowerId(flowerEntry.name) === null) continue;
      escrows.push({ owner: ownerEntry.name, flowerId: Number(flowerEntry.name) });
    }
  }
  return escrows;
}

async function pollDeliverables() {
  for (const { owner, flowerId } of await listEscrows()) {
    const meta = await readMeta(owner, flowerId);
    if (!meta || meta.state === "DELIVERABLE") continue;
    const revealable = await readRevealable(owner, flowerId);
    if (revealable === true) {
      meta.state = "DELIVERABLE";
      await writeMeta(owner, flowerId, meta);
      console.log(`[vault] escrow deliverable: ${owner}#${flowerId}`);
    }
  }
}

await mkdir(ESCROW_DIR, { recursive: true });
setInterval(() => {
  pollDeliverables().catch(error => console.error("[vault] poll failed", error));
}, POLL_MS);

server.listen(PORT, () => {
  console.log(`[vault] listening on http://localhost:${PORT}`);
  console.log(`[vault] contract ${CONTRACT} via ${RPC_URL}`);
  console.log(`[vault] data dir ${DATA_DIR}`);
});
