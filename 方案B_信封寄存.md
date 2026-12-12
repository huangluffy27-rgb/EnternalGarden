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
- 新增 `vault/` 服务；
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
