"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Address } from "@scaffold-ui/components";
import type { NextPage } from "next";
import { useAccount } from "wagmi";
import {
  useDeployedContractInfo,
  useScaffoldReadContract,
  useScaffoldWriteContract,
  useTargetNetwork,
} from "~~/hooks/scaffold-eth";
import { getParsedError, notification } from "~~/utils/scaffold-eth";

const STATE_LABEL = ["尚未种植", "生长中 🌱", "已永恒封存 🌼"] as const;
const ZERO_HASH = `0x${"00".repeat(32)}`;

type FlowerData = {
  cipherHash: string;
  publicMetaHash: string;
  plantedAt: bigint | number;
  sealedAt: bigint | number;
  state: number;
  vaultCommitment: string;
  recipientHash: string;
  keyHash: string;
};

function FlowerCard({
  ownerAddress,
  flowerId,
  flower,
  onSealed,
}: {
  ownerAddress: string;
  flowerId: number;
  flower: FlowerData;
  onSealed: () => void;
}) {
  const { writeContractAsync, isPending, isMining } = useScaffoldWriteContract({ contractName: "EternalGarden" });
  const { chain } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const [sealing, setSealing] = useState(false);
  const state = Number(flower.state);
  const isWrongNetwork = chain !== undefined && chain.id !== targetNetwork.id;
  const isBusy = isPending || isMining || sealing;
  const { data: canSeal } = useScaffoldReadContract({
    contractName: "EternalGarden",
    functionName: "canSeal",
    args: [ownerAddress, BigInt(flowerId)],
  });
  const hasVault = flower.vaultCommitment !== ZERO_HASH;

  const handleSeal = async () => {
    setSealing(true);
    try {
      const tx = await writeContractAsync({
        functionName: "sealEternally",
        args: [ownerAddress, BigInt(flowerId)],
      });
      if (!tx) return;
      notification.success(`🌼 第 ${flowerId} 朵花已被见证，进入永恒封存`);
      onSealed();
    } catch (error) {
      notification.error(getParsedError(error));
    } finally {
      setSealing(false);
    }
  };

  return (
    <div className="card bg-base-100 border border-base-300 shadow-lg">
      <div className="card-body">
        <h3 className="card-title text-lg">
          <span className="text-2xl">{state === 2 ? "🌼" : "🌱"}</span>第 {flowerId} 朵花 ·{" "}
          {STATE_LABEL[state] ?? "未知状态"}
        </h3>
        <ul className="text-sm space-y-1 mt-2">
          <li>种植时间：{new Date(Number(flower.plantedAt) * 1000).toLocaleString()}</li>
          {state === 2 && <li>封存时间：{new Date(Number(flower.sealedAt) * 1000).toLocaleString()}</li>}
          <li>
            密文承诺：<code className="text-xs break-all">{flower.cipherHash}</code>
          </li>
          {hasVault && (
            <li>
              已托管，托管承诺：<code className="text-xs">{flower.vaultCommitment.slice(0, 12)}…</code>
            </li>
          )}
        </ul>
        {hasVault && (
          <p className="text-xs opacity-70 mt-2">
            封存后指定接收人可在{" "}
            <a className="link" href={`/claim?owner=${ownerAddress}&flower=${flowerId}`}>
              领取页
            </a>{" "}
            解密这朵花。
          </p>
        )}
        {state === 1 && (
          <div className="mt-3">
            {canSeal ? (
              <button className="btn btn-secondary btn-sm" onClick={handleSeal} disabled={isWrongNetwork || isBusy}>
                {isBusy ? "等待链上确认…" : "🌼 见证花开（任何人都可以调用）"}
              </button>
            ) : (
              <p className="text-xs opacity-60">窗口期结束后，任何人都能见证花开并永久封存这朵花。</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const GardenView: NextPage = () => {
  const params = useParams<{ address: string }>();
  const gardenAddress = params?.address as `0x${string}` | undefined;
  const { address: connectedAddress, chain, isConnected } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const { data: deployedContract, isLoading: isContractLoading } = useDeployedContractInfo({
    contractName: "EternalGarden",
  });
  const [now, setNow] = useState(0);

  const { data: garden, refetch: refetchGarden } = useScaffoldReadContract({
    contractName: "EternalGarden",
    functionName: "gardenOf",
    args: [gardenAddress],
  });
  const { data: flowers, refetch: refetchFlowers } = useScaffoldReadContract({
    contractName: "EternalGarden",
    functionName: "flowersOf",
    args: [gardenAddress],
  });
  const { data: deadline } = useScaffoldReadContract({
    contractName: "EternalGarden",
    functionName: "deadlineOf",
    args: [gardenAddress],
  });
  const { writeContractAsync, isPending, isMining } = useScaffoldWriteContract({ contractName: "EternalGarden" });
  const isWrongNetwork = isConnected && chain?.id !== targetNetwork.id;
  const isTransactionBusy = isPending || isMining;

  useEffect(() => {
    const update = () => setNow(Math.floor(Date.now() / 1000));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, []);

  if (!gardenAddress) return <div className="grow" />;

  const flowerList = (flowers ?? []) as readonly FlowerData[];
  const growing = flowerList.filter(flower => Number(flower.state) === 1);
  const isOwner = connectedAddress?.toLowerCase() === gardenAddress.toLowerCase();
  const remaining = deadline ? Number(deadline) - now : 0;
  const expired = Boolean(deadline) && growing.length > 0 && now > Number(deadline);

  const refreshAll = () => {
    void refetchGarden();
    void refetchFlowers();
  };

  const handleHeartbeat = async () => {
    if (!deployedContract || isWrongNetwork) return;
    try {
      const transactionHash = await writeContractAsync({ functionName: "heartbeat" });
      if (!transactionHash) return;

      notification.success("💧 心跳已上链，花园里的花继续生长");
      refreshAll();
    } catch (error) {
      notification.error(getParsedError(error));
    }
  };

  const handleSealExpired = async () => {
    if (!deployedContract || isWrongNetwork) return;
    try {
      const transactionHash = await writeContractAsync({ functionName: "sealExpired", args: [gardenAddress] });
      if (!transactionHash) return;
      notification.success("🌼 已到期的花全部进入永恒封存");
      refreshAll();
    } catch (error) {
      notification.error(getParsedError(error));
    }
  };

  return (
    <div className="flex items-center flex-col grow pt-10 px-5">
      <div className="max-w-3xl w-full">
        <h1 className="text-3xl font-bold text-center">花园</h1>
        <div className="flex justify-center mt-2">
          <Address address={gardenAddress} />
        </div>

        <div className={`alert mt-5 text-sm ${deployedContract ? "alert-success" : "alert-info"}`}>
          <span>
            当前目标网络：{targetNetwork.name}。{isContractLoading && "正在检查合约…"}
            {!isContractLoading && deployedContract && `合约可用：${deployedContract.address}`}
            {!isContractLoading && !deployedContract && "该网络尚未部署 EternalGarden 合约。"}
          </span>
        </div>

        <div className="text-center text-6xl my-6">{flowerList.length === 0 ? "🌱" : "🌱🌿🌼"}</div>

        <div className="card bg-base-100 border border-base-300 shadow-xl mb-6">
          <div className="card-body">
            <h2 className="card-title">
              {flowerList.length === 0
                ? "尚未种植"
                : growing.length > 0
                  ? `花园生长中 · 共 ${flowerList.length} 朵花（${growing.length} 朵未封存）`
                  : `花园已全部封存 · 共 ${flowerList.length} 朵花`}
            </h2>
            {garden && flowerList.length > 0 && (
              <ul className="text-sm space-y-1 mt-2">
                <li>首次种植：{new Date(Number(garden.plantedAt) * 1000).toLocaleString()}</li>
                <li>心跳次数：{garden.heartbeatCount.toString()}</li>
                <li>最后心跳：{new Date(Number(garden.lastHeartbeat) * 1000).toLocaleString()}</li>
                {growing.length > 0 && (
                  <li>距封存倒计时：{remaining > 0 ? `${remaining} 秒` : "已到期，任何人可逐朵见证花开"}</li>
                )}
              </ul>
            )}
            {flowerList.length === 0 && <p className="text-sm opacity-70 mt-2">这座花园还没有被种植。</p>}
          </div>
        </div>

        {isOwner && growing.length > 0 && !expired && (
          <div className="flex flex-col items-center gap-3 mb-6">
            <button
              className="btn btn-primary"
              onClick={handleHeartbeat}
              disabled={!deployedContract || isWrongNetwork || isTransactionBusy}
            >
              {isTransactionBusy ? "等待链上确认…" : "💧 我还在（心跳，续期花园内所有花）"}
            </button>
          </div>
        )}

        {growing.length > 0 && expired && (
          <div className="flex flex-col items-center gap-3 mb-6">
            <button
              className="btn btn-secondary"
              onClick={handleSealExpired}
              disabled={!deployedContract || isWrongNetwork || isTransactionBusy}
            >
              {isTransactionBusy ? "等待链上确认…" : `🌼 一键封存全部到期花（${growing.length} 朵）`}
            </button>
          </div>
        )}

        {isConnected && !isOwner && (
          <p className="text-center text-xs opacity-60 mb-4">只有花园主人可以心跳续期；到期后任何人都可以见证花开。</p>
        )}

        <div className="grid gap-4 md:grid-cols-2">
          {flowerList.map((flower, index) => (
            <FlowerCard
              key={index}
              ownerAddress={gardenAddress}
              flowerId={index}
              flower={flower}
              onSealed={refreshAll}
            />
          ))}
        </div>

        {isWrongNetwork && (
          <p className="text-sm text-error text-center mt-4">
            当前钱包网络为 {chain?.name ?? "未知网络"}，请切换到 {targetNetwork.name} 后再提交交易。
          </p>
        )}
      </div>
    </div>
  );
};

export default GardenView;
