"use client";

import { useEffect, useState } from "react";
import {
  decryptCapsule,
  deriveRecipientKeyPair,
  hashCapsule,
  keyHashOf,
  unwrapContentKey,
} from "@eternal-garden/capsule";
import type { NextPage } from "next";
import { isAddress } from "viem";
import { useAccount, useSignMessage } from "wagmi";
import { RainbowKitCustomConnectButton } from "~~/components/scaffold-eth";
import { notification } from "~~/utils/scaffold-eth";

const VAULT_URL = process.env.NEXT_PUBLIC_VAULT_URL ?? "http://localhost:8790";
const KEY_MESSAGE = "Eternal Garden recipient key v1";

const toHex = (bytes: Uint8Array) => `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;

const fromHex = (value: string) => {
  const clean = value.startsWith("0x") ? value.slice(2) : value;
  const output = new Uint8Array(clean.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
};

const Claim: NextPage = () => {
  const [owner, setOwner] = useState("");
  const [flowerId, setFlowerId] = useState("");
  const [busy, setBusy] = useState(false);
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const { address, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ownerParam = params.get("owner");
    if (ownerParam) setOwner(ownerParam);
    const flowerParam = params.get("flower");
    if (flowerParam) setFlowerId(flowerParam);
  }, []);

  const register = async () => {
    if (!address) return;
    setBusy(true);
    try {
      const signature = await signMessageAsync({ message: KEY_MESSAGE });
      const { publicKey } = deriveRecipientKeyPair(signature);
      const response = await fetch(`${VAULT_URL}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address, publicKey: toHex(publicKey) }),
      });
      if (!response.ok) throw new Error("登记失败，请确认托管库已启动");
      notification.success("加密公钥已登记，可以接收托管");
    } catch (error) {
      notification.error(error instanceof Error ? error.message : "登记失败");
    } finally {
      setBusy(false);
    }
  };

  const claim = async () => {
    if (!address || !isAddress(owner) || !/^\d+$/.test(flowerId.trim())) {
      notification.error("请填写花园主人地址与花编号");
      return;
    }
    setBusy(true);
    setPlaintext(null);
    try {
      const signature = await signMessageAsync({ message: KEY_MESSAGE });
      const { secretKey } = deriveRecipientKeyPair(signature);

      const response = await fetch(`${VAULT_URL}/claim?owner=${owner}&flower=${flowerId.trim()}&address=${address}`);
      const payload = (await response.json()) as {
        error?: string;
        cipherHash?: string;
        keyHash?: string;
        capsule?: string;
        wrappedKey?: string;
      };
      if (!response.ok) {
        const message =
          response.status === 403
            ? "该钱包不是这朵花园指定的接收人"
            : response.status === 409
              ? "花园仍在生长，托管尚未到期"
              : (payload.error ?? "领取失败");
        throw new Error(message);
      }

      const capsule = fromHex(payload.capsule as string);
      const wrappedKey = fromHex(payload.wrappedKey as string);
      if (hashCapsule(capsule) !== payload.cipherHash) throw new Error("胶囊与链上承诺不一致");

      const contentKey = await unwrapContentKey(wrappedKey, secretKey);
      if (keyHashOf(contentKey) !== payload.keyHash) throw new Error("密钥校验失败，信封可能被替换");

      const decrypted = await decryptCapsule(capsule, contentKey);
      setPlaintext(new TextDecoder().decode(decrypted));
      notification.success("已解出明文");
    } catch (error) {
      notification.error(error instanceof Error ? error.message : "领取失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center flex-col grow pt-10 px-5">
      <div className="max-w-2xl w-full">
        <h1 className="text-3xl font-bold text-center">领取 Reveal</h1>
        <p className="text-center mt-2 opacity-80">
          托管库只保存密文与密钥信封，自己解不开；花园封存后，指定钱包可在这里取回并本地解密。
        </p>

        <div className="mt-8">
          <p className="text-sm font-medium mb-2">1. 登记你的加密公钥（只需一次）</p>
          <p className="text-xs opacity-60 mb-3">
            用钱包对固定消息签名，派生出的公钥交给托管库。同一钱包每次签名都会得到同一把钥匙。
          </p>
          {isConnected ? (
            <button className="btn btn-secondary" onClick={register} disabled={busy}>
              {busy ? "处理中…" : "登记加密公钥"}
            </button>
          ) : (
            <RainbowKitCustomConnectButton />
          )}
        </div>

        <div className="mt-8">
          <p className="text-sm font-medium mb-2">2. 花园主人地址</p>
          <input
            className="input input-bordered w-full"
            placeholder="0x…"
            value={owner}
            onChange={event => setOwner(event.target.value)}
          />
        </div>

        <div className="mt-8">
          <p className="text-sm font-medium mb-2">3. 花的编号（从 0 开始，见花园页）</p>
          <input
            className="input input-bordered w-full"
            placeholder="0"
            value={flowerId}
            onChange={event => setFlowerId(event.target.value)}
          />
        </div>

        <div className="mt-8">
          <p className="text-sm font-medium mb-2">4. 封存后领取并解密</p>
          <button className="btn btn-primary" onClick={claim} disabled={busy || !isConnected}>
            {busy ? "等待解密…" : "领取并解密"}
          </button>
          {!isConnected && <p className="text-xs text-error mt-2">请先连接钱包。</p>}
        </div>

        {plaintext !== null && (
          <div className="mt-8">
            <p className="text-sm font-medium mb-2">解出的明文</p>
            <pre className="bg-base-300 rounded p-4 text-sm whitespace-pre-wrap break-words">{plaintext}</pre>
          </div>
        )}

        <p className="text-xs opacity-60 mt-8">协议与托管库都没有解密能力；解密只发生在你的浏览器里。</p>
      </div>
    </div>
  );
};

export default Claim;
