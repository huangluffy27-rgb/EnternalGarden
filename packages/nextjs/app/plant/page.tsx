"use client";

import { useState } from "react";
import { type EscrowedCapsule, encryptCapsuleForRecipient, encryptTextCapsule } from "@eternal-garden/capsule";
import type { NextPage } from "next";
import { isAddress } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { useDeployedContractInfo, useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { getParsedError, notification } from "~~/utils/scaffold-eth";

const ZERO_HASH = `0x${"00".repeat(32)}` as const;
const ZERO_META_HASH = ZERO_HASH;
const VAULT_URL = process.env.NEXT_PUBLIC_VAULT_URL ?? "http://localhost:8790";

const toHex = (bytes: Uint8Array) => `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;

type PlantResult = {
  flowerId: number;
  cipherHash: string;
  capsule: Uint8Array;
  vaultCommitment: string | null;
  vaultWarning: string | null;
};

const Plant: NextPage = () => {
  const { address: connectedAddress, chain, isConnected } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient();
  const { data: deployedContract, isLoading: isContractLoading } = useDeployedContractInfo({
    contractName: "EternalGarden",
  });
  const [secret, setSecret] = useState("");
  const [escrowEnabled, setEscrowEnabled] = useState(false);
  const [recipient, setRecipient] = useState("");
  const [phase, setPhase] = useState<string | null>(null);
  const [result, setResult] = useState<PlantResult | null>(null);
  const { writeContractAsync, isPending, isMining } = useScaffoldWriteContract({ contractName: "EternalGarden" });
  const isWrongNetwork = isConnected && chain?.id !== targetNetwork.id;
  const isBusy = isPending || isMining || phase !== null;

  const ensureCanPlant = async () => {
    if (!publicClient || !deployedContract || !connectedAddress) return;
    const garden = (await publicClient.readContract({
      address: deployedContract.address,
      abi: deployedContract.abi,
      functionName: "gardenOf",
      args: [connectedAddress],
    })) as { heartbeatCount: number; flowerCount: number };
    if (Number(garden.heartbeatCount) === 0 || Number(garden.flowerCount) === 0) return;

    const growing = (await publicClient.readContract({
      address: deployedContract.address,
      abi: deployedContract.abi,
      functionName: "hasGrowing",
      args: [connectedAddress],
    })) as boolean;
    if (!growing) return;

    const deadline = (await publicClient.readContract({
      address: deployedContract.address,
      abi: deployedContract.abi,
      functionName: "deadlineOf",
      args: [connectedAddress],
    })) as bigint;
    if (BigInt(Math.floor(Date.now() / 1000)) > deadline) {
      throw new Error("你的花园里有已到期的花尚未封存，请先到花园页点「一键封存」后再种新花");
    }
  };

  const handlePlant = async () => {
    if (!secret.trim()) {
      notification.error("请输入要种下的秘密");
      return;
    }
    if (!deployedContract || isWrongNetwork || !connectedAddress || !publicClient) return;

    setResult(null);
    let escrowed: EscrowedCapsule | null = null;
    let capsule: Uint8Array;
    let cipherHash: string;
    let vaultCommitment: string = ZERO_HASH;
    let recipientHash: string = ZERO_HASH;
    let keyHash: string = ZERO_HASH;

    try {
      setPhase("本地加密中…");
      if (escrowEnabled) {
        if (!isAddress(recipient)) throw new Error("请填写有效的接收人钱包地址");
        const response = await fetch(`${VAULT_URL}/pubkey?address=${recipient}`);
        if (!response.ok) throw new Error("接收人尚未登记加密公钥，请对方先打开 /claim 页面登记");

        const { publicKey } = (await response.json()) as { publicKey: string };
        escrowed = await encryptCapsuleForRecipient(new TextEncoder().encode(secret), {
          address: recipient,
          publicKey,
        });
        capsule = escrowed.capsule;
        cipherHash = escrowed.cipherHash;
        vaultCommitment = escrowed.vaultCommitment;
        recipientHash = escrowed.recipientHash;
        keyHash = escrowed.keyHash;
      } else {
        const encrypted = await encryptTextCapsule(secret);
        capsule = encrypted.capsule;
        cipherHash = encrypted.cipherHash;
      }

      setPhase("发送种花交易…");
      await ensureCanPlant();
      const transactionHash = await writeContractAsync({
        functionName: "plant",
        args: [
          cipherHash as `0x${string}`,
          ZERO_META_HASH,
          vaultCommitment as `0x${string}`,
          recipientHash as `0x${string}`,
          keyHash as `0x${string}`,
        ],
      });
      if (!transactionHash) return;

      const garden = (await publicClient.readContract({
        address: deployedContract.address,
        abi: deployedContract.abi,
        functionName: "gardenOf",
        args: [connectedAddress],
      })) as { flowerCount: number };
      const flowerId = Number(garden.flowerCount) - 1;

      let vaultWarning: string | null = null;
      if (escrowed) {
        setPhase("上传托管库中…");
        try {
          const response = await fetch(`${VAULT_URL}/escrow`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              owner: connectedAddress,
              flowerId,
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
            vaultWarning = `托管上传失败：${payload.error ?? "托管库拒绝接收"}`;
          }
        } catch (error) {
          vaultWarning = `托管上传失败：${error instanceof Error ? error.message : "网络异常"}`;
        }
      }

      notification.success(`🌱 第 ${flowerId} 朵花已种下`);
      setResult({
        flowerId,
        cipherHash,
        capsule,
        vaultCommitment: escrowed ? escrowed.vaultCommitment : null,
        vaultWarning,
      });
      setSecret("");
    } catch (error) {
      notification.error(getParsedError(error));
    } finally {
      setPhase(null);
    }
  };

  const handleDownload = () => {
    if (!result) return;
    const blob = new Blob([result.capsule.slice().buffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${result.cipherHash}.garden`;
    anchor.click();
    URL.revokeObjectURL(url);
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
          disabled={isBusy}
        />

        <div className="rounded-box border border-base-300 p-4 mt-4">
          <label className="label cursor-pointer justify-start gap-3 p-0">
            <input
              type="checkbox"
              className="checkbox checkbox-sm"
              checked={escrowEnabled}
              onChange={event => setEscrowEnabled(event.target.checked)}
              disabled={isBusy}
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
                disabled={isBusy}
              />
              <p className="text-xs opacity-60 mt-2">
                对方必须先在自己的钱包里登记加密公钥。托管后不可撤回，本机不保留明文与密钥。
              </p>
            </>
          )}
        </div>

        <div className="flex gap-3 mt-4">
          <button
            className="btn btn-primary"
            onClick={handlePlant}
            disabled={!isConnected || !deployedContract || isWrongNetwork || isBusy}
          >
            {phase ?? (isBusy ? "等待链上确认…" : !deployedContract ? "合约未部署" : "🌱 种花（本地加密，一次确认）")}
          </button>
        </div>

        {!isConnected && <p className="text-sm text-error mt-3">请先连接钱包再种花。</p>}
        {isWrongNetwork && (
          <p className="text-sm text-error mt-3">
            当前钱包网络为 {chain?.name ?? "未知网络"}，请切换到 {targetNetwork.name}。
          </p>
        )}

        {result && (
          <div className="mt-6">
            <div className="alert alert-success text-sm">
              <span>
                🌱 第 {result.flowerId} 朵花已种下
                {result.vaultCommitment ? "，并已登记托管承诺" : ""}。
                <a className="link ml-1" href={`/garden/${connectedAddress}`}>
                  查看我的花园
                </a>
              </span>
            </div>
            {result.vaultWarning && (
              <p className="text-xs text-error mt-2">
                {result.vaultWarning}（花已上链，但托管库缺少这份密文，接收人暂时无法领取）
              </p>
            )}
            <div className="mt-3 text-xs">
              <p className="font-medium">链上承诺 cipherHash：</p>
              <code className="block break-all bg-base-300 p-3 rounded mt-1">{result.cipherHash}</code>
              {result.vaultCommitment && (
                <>
                  <p className="font-medium mt-3">托管承诺 vaultCommitment：</p>
                  <code className="block break-all bg-base-300 p-3 rounded mt-1">{result.vaultCommitment}</code>
                </>
              )}
              <div className="mt-3">
                <button className="btn btn-outline btn-sm" onClick={handleDownload}>
                  下载 .garden 胶囊
                </button>
              </div>
            </div>
          </div>
        )}

        {connectedAddress && (
          <p className="text-xs opacity-60 mt-6">
            你的花园地址：{connectedAddress}（一个花园可同时种多朵花；同一花园共享心跳窗口）
          </p>
        )}
      </div>
    </div>
  );
};

export default Plant;
