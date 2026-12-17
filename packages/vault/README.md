# @eternal-garden/vault

方案 B 的「信封寄存库」：保存胶囊密文与接收人的密钥信封，**自己解不开**；花园超时后由指定钱包领取。

## 启动

```bash
node packages/vault/src/server.mjs
```

环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `VAULT_PORT` | `8790` | 监听端口 |
| `VAULT_RPC_URL` | `https://testnet-rpc.monad.xyz` | Monad Testnet RPC |
| `VAULT_CONTRACT` | `0x8481…87e9` | EternalGarden 地址，换部署后必须改 |
| `VAULT_DATA_DIR` | `./data` | 托管数据目录 |
| `VAULT_POLL_MS` | `5000` | 轮询 `isRevealable` 的间隔 |

## 接口

```bash
# 接收人登记加密公钥（由 /claim 页面自动调用）
POST /register   { address, publicKey }

# 查询接收人公钥
GET /pubkey?address=0x...

# 托管（只写一次，已存在则 409），绑定到 owner + flowerId
POST /escrow     { owner, flowerId, cipherHash, recipientHash, keyHash, vaultCommitment, capsule, wrappedKey }

# 查询状态
GET /status?owner=0x...&flower=0

# 领取：校验地址哈希 + 实时读取链上 isRevealable(owner, flowerId)，未到期返回 409
GET /claim?owner=0x...&flower=0&address=0x...
```

## 约束

- 写入一次性：每朵花一个目录（`escrow/<owner>/<flowerId>/`），`capsule.bin` 已存在时拒绝覆盖，删除只能由运维手动操作，接口不提供；
- 领取前必须实时 `eth_call isRevealable(owner, flowerId) == true`，链不可达时返回 503 而不是放行；
- 托管库不存明文、不存内容密钥，只存 `wrappedKey` 密文；
- 库方仍可「提前投递」或「拒绝服务」，这是运营承诺，不是密码学保证。
