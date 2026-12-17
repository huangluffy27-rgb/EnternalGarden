"use client";

import { useState } from "react";
import {
  type CipherHash,
  type EscrowedCapsule,
  encryptCapsuleForRecipient,
  encryptTextCapsule,
} from "@eternal-garden/capsule";
import type { NextPage } from "next";
import { isAddress } from "viem";
import { useAccount } from "wagmi";
import { useDeployedContractInfo, useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { getParsedError, notification } from "~~/utils/scaffold-eth";

const ZERO_META_HASH = `0x${"00".repeat(32)}` as const;
const VAULT_URL = process.env.NEXT_PUBLIC_VAULT_URL ?? "http://localhost:8790";

const toHex = (bytes: Uint8Array) => `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;

const Plant: NextPage = () => {
  const { address: connectedAddress, chain, isConnected } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const { data: deployedContract, isLoading: isContractLoading } = useDeployedContractInfo({
    contractName: "EternalGarden",
  });
  const [secret, setSecret] = useState("");
  const [capsule, setCapsule] = useState<Uint8Array | null>(null);
  const [cipherHash, setCipherHash] = useState<CipherHash | null>(null);
  const [escrowEnabled, setEscrowEnabled] = useState(false);
  const [recipient, setRecipient] = useState("");
  const [escrowed, setEscrowed] = useState<EscrowedCapsule | null>(null);
  const [vaultState, setVaultState] = useState<string | null>(null);
  const [encrypting, setEncrypting] = useState(false);
  const { writeContractAsync, isPending, isMining } = useScaffoldWriteContract({ contractName: "EternalGarden" });
  const isWrongNetwork = isConnected && chain?.id !== targetNetwork.id;
  const isTransactionBusy = isPending || isMining;

  const handleEncrypt = async () => {
    if (!secret.trim()) {
      notification.error("请输入要种下的秘密");
      return;
    }
    setEncrypting(true);
    setEscrowed(null);
    setVaultState(null);
    try {
      if (escrowEnabled) {
        if (!isAddress(recipient)) throw new Error("请填写有效的接收人钱包地址");
        const response = await fetch(`${VAULT_URL}/pubkey?address=${recipient}`);
        if (!response.ok) throw new Error("接收人尚未登记加密公钥，请对方先打开 /claim 页面登记");

        const { publicKey } = (await response.json()) as { publicKey: string };
        const encrypted = await encryptCapsuleForRecipient(new TextEncoder().encode(secret), {
          address: recipient,
          publicKey,
        });
        setEscrowed(encrypted);
        setCapsule(encrypted.capsule);
        setCipherHash(encrypted.cipherHash);
        notification.success("已在本地完成加密，并为接收人封装了密钥信封");
      } else {
        const encrypted = await encryptTextCapsule(secret);
        setCapsule(encrypted.capsule);
        setCipherHash(encrypted.cipherHash);
        notification.success("已在本地完成 AES-256-GCM 加密");
      }
    } catch (error) {
      notification.error(error instanceof Error ? error.message : "本地加密失败");
    } finally {
      setEncrypting(false);
    }
  };

  const handleDownload = () => {
    if (!capsule) return;
    const blob = new Blob([capsule.slice().buffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${cipherHash ?? "garden"}.garden`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const handlePlant = async () => {
    if (!cipherHash || !deployedContract || isWrongNetwork) return;
    try {
      if (escrowed) {
        if (!connectedAddress) {
          notification.error("请先连接钱包再托管");
          return;
        }
        setVaultState("上传托管库中…");
        const response = await fetch(`${VAULT_URL}/escrow`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            owner: connectedAddress,
            cipherHash: escrowed.cipherHash,
            recipientHash: escrowed.recipientHash,
            keyHash: escrowed.keyHash,
            vaultCommitment: escrowed.vaultCommitment,
            capsule: toHex(escrowed.capsule),
            wrappedKey: toHex(escrowed.wrappedKey),
          }),
        });
        if (!response.ok) {
          const payload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(payload.error ?? "托管库拒绝接收");
        }
      }

      const transactionHash = await writeContractAsync({
        functionName: "plant",
        args: [cipherHash, ZERO_META_HASH],
      });
      if (!transactionHash) return;

      if (escrowed) {
        setVaultState("登记托管承诺…");
        const vaultTx = await writeContractAsync({
          functionName: "setVault",
          args: [escrowed.vaultCommitment, escrowed.recipientHash, escrowed.keyHash],
        });
        if (!vaultTx) return;
        setVaultState("已托管：封存后由接收人领取");
      }

      notification.success("🌱 种花交易已确认，花园开始生长");
      setSecret("");
      setCapsule(null);
      setCipherHash(null);
      setEscrowed(null);
    } catch (error) {
      setVaultState(null);
      notification.error(getParsedError(error));
    }
  };

  return (
    <div className="flex items-center flex-col grow pt-10 px-5">
      <div className="max-w-2xl w-full">
        <h1 className="text-3xl font-bold text-center">种花 Plant</h1>
        <p className="text-center mt-2 opacity-80">
          加密完全在你的浏览器内完成。明文与密钥不会发送给协议，链上只记录密文胶囊的哈希承诺。
        </p>

        <div className="alert alert-warning mt-6 text-sm">
          协议从未持有或提供解密密钥。请保存 .garden 密文文件，以便日后验证它与链上承诺一致。
        </div>

        <div className={`alert mt-3 text-sm ${deployedContract ? "alert-success" : "alert-info"}`}>
          <span>
            当前目标网络：{targetNetwork.name}。{isContractLoading && "正在检查合约…"}
            {!isContractLoading && deployedContract && `合约可用：${deployedContract.address}`}
            {!isContractLoading && !deployedContract && "该网络尚未部署 EternalGarden 合约。"}
          </span>
        </div>

        <textarea
          className="textarea textarea-bordered w-full h-40 mt-6"
          placeholder="写下你想封存的话：一段回忆、一个秘密、一份创作……"
          value={secret}
          onChange={event => setSecret(event.target.value)}
        />

        <div className="rounded-box border border-base-300 p-4 mt-4">
          <label className="label cursor-pointer justify-start gap-3 p-0">
            <input
              type="checkbox"
              className="checkbox checkbox-sm"
              checked={escrowEnabled}
              onChange={event => setEscrowEnabled(event.target.checked)}
              disabled={Boolean(capsule)}
            />
            <span className="label-text">托付给指定钱包（封存后由对方解密）</span>
          </label>
          {escrowEnabled && (
            <>
              <input
                className="input input-bordered w-full mt-3"
                placeholder="接收人钱包地址 0x…"
                value={recipient}
                onChange={event => setRecipient(event.target.value)}
                disabled={Boolean(capsule)}
              />
              <p className="text-xs opacity-60 mt-2">
                对方必须先在自己的钱包里登记加密公钥。托管后不可撤回，本机不保留明文与密钥。
              </p>
            </>
          )}
        </div>

        <div className="flex gap-3 mt-4">
          <button className="btn btn-secondary" onClick={handleEncrypt} disabled={encrypting}>
            {encrypting ? "本地加密中…" : "1. 本地加密"}
          </button>
          <button className="btn btn-outline" onClick={handleDownload} disabled={!capsule}>
            2. 下载 .garden 胶囊
          </button>
          <button
            className="btn btn-primary"
            onClick={handlePlant}
            disabled={!cipherHash || !isConnected || !deployedContract || isWrongNetwork || isTransactionBusy}
          >
            {isTransactionBusy ? "等待链上确认…" : !deployedContract ? "合约未部署" : "3. 种花"}
          </button>
        </div>

        {!isConnected && <p className="text-sm text-error mt-3">请先连接钱包再种花。</p>}
        {isWrongNetwork && (
          <p className="text-sm text-error mt-3">
            当前钱包网络为 {chain?.name ?? "未知网络"}，请切换到 {targetNetwork.name}。
          </p>
        )}

        {cipherHash && (
          <div className="mt-6">
            <p className="text-sm font-medium">链上承诺 cipherHash：</p>
            <code className="block break-all bg-base-300 p-3 rounded mt-1 text-xs">{cipherHash}</code>
            <p className="text-xs opacity-60 mt-2">交易 calldata 中只会出现这个哈希，没有任何明文或密钥。</p>
            {escrowed && (
              <div className="mt-3 text-xs">
                <p className="font-medium">托管承诺 vaultCommitment：</p>
                <code className="block break-all bg-base-300 p-3 rounded mt-1">{escrowed.vaultCommitment}</code>
                <p className="opacity-60 mt-2">
                  托管库只保存密文与密钥信封，自己解不开；封存后由接收人 0x…{recipient.slice(-6)} 领取。
                </p>
              </div>
            )}
            {vaultState && <p className="text-xs text-success mt-2">{vaultState}</p>}
          </div>
        )}
        {!cipherHash && vaultState && <p className="text-xs text-success mt-2">{vaultState}</p>}

        {connectedAddress && (
          <p className="text-xs opacity-60 mt-6">
            你的花园地址：{connectedAddress}（当前周期封存后，可用同一地址开启新一轮）
          </p>
        )}
      </div>
    </div>
  );
};

export default Plant;
