# 方案 B：信封寄存（Vault Escrow）

> 探索稿 · 分支 `explore/vault-escrow-b` · 2026-12-12
> 本文只描述设计与验证口径，不含实现代码。

## 0. 与现有 v1 的关系

- 默认仍是**焚毁模式**：密钥不可导出，胶囊只能证明存在与完整性。
- 托管是**每朵花独立**的可选开关，未开启托管的花保持 v1 行为。
- ADR-001 的表述需要收窄：协议仍不持有明文与内容密钥，但「协议相关方永远不能解密」不再成立——接收人在条件满足后可以解密。

## 1. 角色

| 角色 | 职责 | 是否持有可解密材料 |
|---|---|---|
| 主人 | 种花、心跳、指定接收人 | 加密瞬间持有明文，之后不保留 |
| 接收人 | 用钱包确认身份并解密 | 持有解密私钥（钱包派生） |
| 库方 | 寄存胶囊与密钥信封，超时后交付 | **不持有**，只有解不开的 `wrappedKey` |
| 见证人 | 任意地址调用 `sealEternally` | 无 |

**库方不是「钥匙保管人」，而是「信封寄存处 + 到点邮差」。** 它可以由三种身份承担：

1. 团队自建服务 + 对象存储（演示期默认）；
2. 云厂商 WORM 存储（S3 Object Lock / Azure 不可变 Blob）+ 调度器；
3. 第三方托管机构（律所、公证、托管服务商）。

## 2. 密钥与数据流

```
明文 ──AES-256-GCM(K)──► capsule ──keccak256──► cipherHash（链上）
                          │
                          └──► 库方存储（密文，可公开也无妨）

K ──ECIES(接收人公钥)──► wrappedKey（约 94 B）──► 库方存储
K ──keccak256──────────► keyHash（链上，交付时校验未被掉包）

vaultCommitment = keccak256(capsule ‖ wrappedKey)   链上，用于审计寄存物
recipientHash   = keccak256(接收人地址)             链上，不公开社交关系
```

- 每朵花一把独立 K，不可互相推导。
- 接收人只拿到自己那朵花的 `wrappedKey`，其他花的信封解不开。
- 链上不出现明文、K、`wrappedKey`、明文地址。

## 3. 接收人公钥登记

地址是公钥哈希，无法直接做 ECIES，必须先登记公钥：

1. **钱包签名派生（推荐）**：接收人对固定消息签名 → HKDF → secp256k1 密钥对。换设备可重建，无需备份文件；风险是部分钱包对同一消息签名不稳定（需实测 MetaMask / Rabby / OKX）。
2. **自生成密钥对**：接收人本地生成 x25519 密钥对，私钥入库并强制下载备份。确定性强，丢失即永久不可解。

P0 建议登记在库方（`recipientHash → pubkey`），链上只存 `recipientHash`；链上注册表留到 P1。

## 4. 合约改动

合约只做记录与计时，不做分发。

```solidity
struct VaultMeta {
    bytes32 vaultCommitment;  // keccak256(capsule ‖ wrappedKey)
    bytes32 recipientHash;    // keccak256(recipient)
    bytes32 keyHash;          // keccak256(K)
}
```

- `plant(cipherHash, publicMetaHash)` 保持不变；
- 新增 `setVault(bytes32 vaultCommitment, bytes32 recipientHash, bytes32 keyHash)`：仅 owner、仅 `GROWING`、可覆盖（封存前允许更换接收人；一旦 `sealEternally` 即冻结）；
- 新增事件 `VaultRegistered(owner, vaultCommitment, recipientHash)`；
- `sealEternally` 不变，仍是「任何人可调、超时后生效」。

**不做**：不在合约里存 `wrappedKey`；不做投递；不做领取权限判断。

## 5. 库方接口

```
POST /escrow   { owner, cipherHash, capsule, wrappedKey, recipientHash, keyHash }
GET  /claim    ?owner=0x...  → 200 { capsule, wrappedKey } | 409 未到可领时点 | 403 非接收人
GET  /status   ?owner=0x...  → { state: ESCROWED | DELIVERABLE | CLAIMED }
```

- 存储：只写目录或 S3 Object Lock（compliance 模式），写入后不可覆盖、不可删除；
- 入库校验：`keccak256(capsule ‖ wrappedKey) == vaultCommitment` 且 `keccak256(capsule) == cipherHash`，不匹配直接拒绝；
- worker：每 5–10 秒 `eth_call canSeal(owner)`，为真则状态转 `DELIVERABLE`；
- 领取：校验 `keccak256(addr) == recipientHash` 且状态为 `DELIVERABLE`，返回两份文件。

## 6. 领取流程

1. 主人定稿 → 本地加密 → 上传库方 → 链上 `setVault`；
2. 主人正常心跳；
3. 停止心跳超过窗口，任意地址 `sealEternally`；
4. worker 检测到 `canSeal`，状态转 `DELIVERABLE`；
5. 接收人打开 `/claim` 连接钱包，服务端比对 `recipientHash`；
6. 浏览器本地解密：ECIES 解出 K → 校验 `keccak256(K) == keyHash` → 解胶囊 → 展示明文；
7. 接收人可自行核对 `keccak256(capsule) == 链上 cipherHash`。

## 7. 四条产品约束的落实与边界

| 约束 | 落实方式 | 边界 |
|---|---|---|
| 加密后主人不可编辑 | 定稿即加密，密文哈希上链，前端销毁明文草稿 | 只有「定稿」后成立，草稿阶段仍可改 |
| 加密后主人不可见 | 不写 IndexedDB 明文、不提供预览与「查看原文」入口 | 无法防截屏/复制，输入时明文在内存中 |
| 托管后不可删除、不可撤回 | 库方无删除/撤回接口 + WORM 存储 + `vaultCommitment` 可检测替换 | 单一库方物理上始终可能删除；真正不可删需多副本或 Arweave |
| 无心跳后自动投递 | worker 轮询链上 `canSeal` | 合约不能主动执行；库方宕机则无法交付 |

## 8. 信任边界（必须写进产品文案）

- 库方**不能解密**：密码学保证，可用存储镜像与人工检查证明；
- 库方**可能提前交付**或**拒绝交付**：运营承诺，链上无法强制；
- 接收人一旦提前拿到 `wrappedKey` 就能提前解密，因此库方不得在封存前返回任何数据；
- 库方是单点：宕机则交付停摆，需备份实例或多副本；
- 主人放弃撤回权：定稿不可改、托管不可取消，UI 需显式勾选确认。

## 9. 验证清单

- [ ] 封存前 `GET /claim` 返回 409，响应体不含 capsule / wrappedKey；
- [ ] 非接收人地址请求返回 403；
- [ ] 库方存储目录中不存在明文 K（人工检查 + 脚本扫描）；
- [ ] 篡改 capsule 后 `cipherHash` 不匹配，`/escrow` 拒绝入库；
- [ ] 替换 `wrappedKey` 后 `keyHash` 校验失败，解密中止；
- [ ] 封存后接收人可在浏览器完整解出明文；
- [ ] `sealEternally` 由第三方地址调用同样触发可领取。

## 10. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 库方跑路/停运 | 接收人永远拿不到 | 多副本、把 CID 与信封另存给接收人 |
| 库方提前泄露信封 | 提前解密 | 最小权限、审计日志、传输加密 |
| 接收人地址填错 | 内容永久锁死 | 定稿前二次确认 + 要求接收人已登记公钥 |
| 主人反悔 | 无法撤回 | UI 明示「托管即放弃撤回权」 |
| 交付被掉包 | 解码错误或泄密 | 强制 `keyHash` 校验 |

## 11. 与现有实现的差异

- `packages/capsule`：新增 `encryptForRecipient`、`deriveRecipientKeyPair`；原焚毁函数不动；
- `packages/hardhat/contracts/EternalGarden.sol`：新增 `setVault` 与事件；
- 新增 `packages/vault` 服务；
- `packages/nextjs`：`/plant` 加托管开关与接收人输入，新增 `/claim`，`/garden/[address]` 显示托管状态。

## 12. 未决问题

1. 库方自建（演示）还是直接上 WORM 云存储？
2. 封存前是否允许更换接收人（本稿允许，`setVault` 可覆盖）？
3. 接收人密钥用签名派生还是自生成密钥对？
4. 是否需要「领取回执」（接收人领取时写一条链上事件）？

## 13. 明确不做

- 不做链上存密钥或信封；
- 不做自动邮件/短信通知（通知靠接收人主动查询）；
- 不做容错分片、不做 M-of-N 门限；
- 不改动焚毁模式的默认行为。

## 14. 实现进度（2026-12-12）

### 已完成

| 模块 | 文件 | 内容 |
|---|---|---|
| 本地加密 | `packages/capsule/src/escrow.ts` | secp256k1 ECIES 封装内容密钥，`wrappedKey` 94 字节；签名派生接收人密钥对；`recipientHash` / `keyHash` / `vaultCommitment` |
| 胶囊接口 | `packages/capsule/src/index.ts` | `encryptCapsuleForRecipient`、`decryptCapsule`、`decryptEscrowedCapsule`；原焚毁接口未改 |
| 合约 | `packages/hardhat/contracts/EternalGarden.sol` | `setVault`、`vaultOf`、`VaultRegistered`、`isRevealable`；新一轮 `plant` 清空旧托管 |
| 托管库 | `packages/vault/src/server.mjs` | `/register`、`/pubkey`、`/escrow`、`/status`、`/claim`；只写存储；领取前实时读链 |
| 前端 | `packages/nextjs/app/plant/page.tsx` | 托管开关、接收人地址、上传托管库、`setVault` |
| 前端 | `packages/nextjs/app/claim/page.tsx` | 登记公钥、按主人地址领取、本地解密与哈希校验 |
| 前端 | `packages/nextjs/app/garden/[address]/page.tsx` | 显示托管状态与领取入口 |

### 关键修正

- 原设计用 `canSeal` 判断可否领取，但花园封存后 `canSeal` 返回 false，会导致永远领不到；因此合约新增 `isRevealable`（已封存或已过期即为 true），托管库改为读该视图。
- 托管库不信任缓存的 `state`，每次 `/claim` 都实时 `eth_call isRevealable`；链不可达时返回 503 而不是放行。
- `/register` 返回的公钥缺少 `0x` 前缀，已统一为带前缀的十六进制。
- `hashAddress` 漏了 `0x` 前缀，导致合法接收人也被判 403；已修正，这也是端到端联调发现的问题。
- `/plant` 种花成功后 `cipherHash` 被清空，而「已托管」状态文本原先嵌在 `{cipherHash && …}` 条件块内，导致成功提示永远不显示；已移出条件块，页面级走查发现。

### 验证结果

| 检查 | 结果 |
|---|---|
| `yarn workspace @eternal-garden/capsule test` | 13/13 通过（含信封往返、错误接收人、篡改检测、签名派生稳定性） |
| `yarn workspace @se-2/hardhat test` | 22/22 通过 |
| `yarn hardhat:check-types` | 通过 |
| `yarn next:check-types` | 通过 |
| `yarn next:lint` / `hardhat:lint` | 0 error，0 warning |
| 本地链端到端（`packages/hardhat/scripts/vault-e2e.mjs`） | 通过：加密 → 托管 → 种花 → 未到期拒领 → 非接收人拒领 → 第三方封存 → 领取 → 解密 → 篡改信封拒解 → 落盘无明文 |
| 浏览器钱包页面走查（注入式 MetaMask 兼容 provider，owner + recipient 双角色） | 通过：`/claim` 登记公钥 → `/plant` 加密并托管种花 → `/garden` 等待 90 秒 → 见证花开 → `/claim` 领取并解密显示明文；控制台无 error |

### Monad Testnet 部署与联调（2026-12-17）

- 合约地址：`0x93b13ecb7073824a2db59028ac300092b39a1f11`
- 部署交易：`0x5e1900203eea0b1d27f727758cf8a7e377a7cb69251e1c597cab12882769336f`（区块 `88897962`）
- 部署账户：`0xa52fD1921aB87F3F5F400125BFfF43D65f185602`
- 链上读取 `inactivityWindow()` = `90` 秒；运行时代码 3,089 字节，与本地构建一致
- 源码验证：BlockVision Sourcify 端点验证通过
- 前端 `packages/nextjs/contracts/deployedContracts.ts` 已由部署任务重新生成（仅保留 10143 条目，ABI 含 `setVault` / `vaultOf` / `isRevealable`）
- 测试网端到端通过：owner `0xed56…c23d`、witness `0x4A6C…929F`、recipient `0xA340…71A7`；真实等待 90 秒窗口后由第三方地址封存，接收人领取并解出明文
- 测试网限制与对策：远端链不支持 `evm_increaseTime`，脚本改为真实等待到期；远程模式通过 `E2E_OWNER_KEY` / `E2E_DEPLOYMENT` / `E2E_CHAIN_ID` 切换
- 测试网 gas 提示：`eth_estimateGas` 给出的 maxFee 约 202 gwei，`plant` + `setVault` + 给 witness 转账，owner 至少需要约 0.05 MON

### 尚未完成

- 未接入 WORM 存储，演示版使用本地目录；生产需换 S3 Object Lock 或 Arweave。
- 未接入邮件/推送通知，接收人需主动打开 `/claim` 查询。
- 前端未部署公网托管，本地 `yarn start` 时需设置 `NEXT_PUBLIC_VAULT_URL` 指向运行中的托管库。

## 15. 一园多花改造（2026-12-17）

### 变更内容

原实现一个地址同一时刻只能有一朵 `GROWING` 的花，第二轮必须等第一朵封存后才能种。现改为**一个花园可同时种多朵花**，共享一次心跳窗口：

- 合约 `Garden` 只保留 `lastHeartbeat / plantedAt / heartbeatCount / flowerCount`，花朵改存 `Flower[]`：每朵有独立 `cipherHash / publicMetaHash / plantedAt / sealedAt / state` 与独立的 `vaultCommitment / recipientHash / keyHash`；
- `plant(cipherHash, publicMetaHash)` 追加一朵花并返回 `flowerId`（从 0 自增），种植本身计作一次心跳；
- `heartbeat()` 仍是花园级：一次心跳续期所有未封存的花；
- 到期后由任何人逐朵调用 `sealEternally(owner, flowerId)`；全部花封存后同一地址可继续种新一轮（旧花记录仍保留在 `flowersOf` 中）；
- 新增 `flowerOf(owner, id)`、`flowersOf(owner)`、`hasGrowing(owner)`；`canSeal / isRevealable` 增加 `flowerId` 参数；`setVault` 增加 `flowerId` 参数；
- 托管库存储改为 `escrow/<owner>/<flowerId>/`，接口统一带 `flower` 参数，链上校验改为 `isRevealable(owner, flowerId)`；
- 前端 `/garden/[address]` 改为多花卡片列表（每朵独立封存按钮与领取链接），`/plant` 种完显示第几朵并可继续种，`/claim` 增加花编号输入，`/verify` 在多朵花中匹配胶囊哈希。

### 新部署

- 合约地址：`0xbb0d7b0ae08daeba265050cd9b636f00152df938`
- 部署交易：`0x32d9b78963bd338f8d3f31cf29fd84e9d839f3ce1ce2a721f8c5af15fe3eb82a`
- 链上读取 `inactivityWindow()` = `90` 秒；运行时代码 4,470 字节；BlockVision Sourcify 验证通过
- 旧合约 `0x93b13ecb7073824a2db59028ac300092b39a1f11` 保留为历史版本

### 验证结果

| 检查 | 结果 |
|---|---|
| Hardhat 测试 | 22/22 通过（多朵并存、共享心跳、到期逐朵封存、封存后开新一轮、按花独立托管） |
| `hardhat:check-types` / `next:check-types` / `next:lint` | 通过 |
| 测试网端到端（一园两朵花：一朵托管、一朵普通） | 通过：两朵同时 `GROWING`；未到期拒领、非接收人拒领、第三方逐朵封存、第 0 朵领取解密成功、第 1 朵无托管返回 404、落盘无明文 |
| 页面核对 | `/garden` 显示两朵花且均为「已永恒封存」、第 0 朵显示「已托管」；`/claim?owner=…&flower=0` 自动回填花编号 |

## 16. 交互优化（2026-12-18）

### 改动内容

- **种花合并为一笔交易**：`plant(cipherHash, publicMetaHash, vaultCommitment, recipientHash, keyHash)`，托管参数直接并入种花交易（`vaultCommitment` 非零时同时发出 `VaultRegistered`）。`setVault` 保留，用于封存前更换接收人。
- **批量封存**：新增 `sealExpired(owner)`，一次交易封存该花园所有 `GROWING` 且共享窗口已到期的花，逐朵发出 `GardenEternallySealed`；未到期 revert `GardenStillAlive`，无生长中花 revert `GardenNotGrowing`。
- **前端一键种花**：`/plant` 合并为单个「🌱 种花（本地加密，一次确认）」按钮，自动完成本地加密、校验接收人公钥、发一笔 `plant` 交易、上传托管库；成功后显示第几朵花并可下载胶囊。
- **发送前预检**：若地址存在「已到期但尚未封存」的花，前端在发交易前拦截并提示先到花园页一键封存，避免用户确认一笔必然 revert 的交易。
- **一键封存**：`/garden` 到期后显示「🌼 一键封存全部到期花（N 朵）」，同时到期后隐藏心跳按钮。

### 新部署

- 合约地址：`0xf757420892da88539e8d019c162bf84c9ce6276b`
- 部署交易：`0xe63c6be00ddeab02730ab6de46a5dd552f4969be20a1fe90c0d9c9684e6b44a1`
- 链上读取 `inactivityWindow()` = `90` 秒；运行时代码 5,199 字节；BlockVision Sourcify 验证通过
- 旧合约 `0xbb0d7b0ae08daeba265050cd9b636f00152df938` 与更早的 `0x93b1…1f11` 保留为历史版本

### 验证结果

| 检查 | 结果 |
|---|---|
| Hardhat 测试 | 26/26 通过（新增 plant 合并托管参数、`sealExpired` 批量封存的用例） |
| `hardhat:check-types` / `next:check-types` / `next:lint` | 通过 |
| 测试网端到端 | 通过：第 0 朵在 `plant` 交易内带上托管承诺；两朵并存；到期后 `sealExpired` 一笔封存两朵；第 0 朵领取解密成功；第 1 朵无托管 404 |
| 页面核对 | `/plant` 显示单按钮「本地加密，一次确认」；`/garden` 显示两朵已封存花、第 0 朵已托管；`/claim` 花编号字段正常 |

### 后续可选优化（未实现）

- 正式部署把 `inactivityWindow` 设为 30 天并加到期提醒，将心跳确认频率降到每月一次；
- 智能账户会话密钥（ERC-4337 / ERC-7702）或 EIP-712 + relayer，实现心跳免弹窗续期。

