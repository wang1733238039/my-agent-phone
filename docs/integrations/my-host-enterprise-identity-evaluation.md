# My Host 企业身份复用评估

更新时间：2026-12-29

## 结论

My Host 已有一套企业 identity 基础能力，可以作为 My Agent Phone 账号和客户端身份的候选底座。它目前不能直接替代 Phone bridge，也不能把企业 grant 列表直接显示成手机可操作的电脑列表。

当前核对的 Host 源码基线是 `415459f818636b2f86b9f1f7dc0572ed878444f3`。没有连接部署中的 Host 服务、读取真实账号或完成端到端联调；另外运行了 Host 自带的内存数据库本地 identity HTTP 测试。

## 已存在的企业能力

Host 的企业 identity 路由包括：

- 登录：`POST /v1/auth/dev`、`/v1/auth/trial`、`/v1/auth/start`、`/v1/auth/exchange`、`/v1/auth/activate`
- 身份：`POST /v1/identity/me`、`create`、`invite`、`join`
- 企业设备协作：`pair`、`accept`、`peers`、`unpair`、`revoke-device`、`revoke-member`

登录返回的会话形状为：

```json
{
  "token": "opaque-session-token",
  "expiresAt": "2026-12-30T00:00:00.000Z",
  "userId": "user-id",
  "deviceId": "device-id"
}
```

企业业务请求不能只带 Bearer token，还必须带：

- `x-myhost-time`：13 位毫秒时间戳
- `x-myhost-nonce`：24 字节随机值的 base64url，编码后 32 个字符
- `x-myhost-signature`：Ed25519 签名的 base64url

签名消息是以下 JSON 数组的 UTF-8 字节：

```text
["myhost.request.v1", sha256(token), METHOD.toUpperCase(), path,
 sha256(bodyBytes), time, nonce]
```

请求签名和 enrollment 使用的都是 Ed25519。Host enrollment 还要求客户端提供规范 Ed25519 SPKI PEM、独立的 32 字节 transport key 对应的 64 位十六进制 transportId，以及两份对同一 binding message 的签名证明。

## 企业 pair/accept 的实际边界

企业 `pair` 请求是：

```json
{
  "orgId": "org-id",
  "projectId": "project-id",
  "threadId": "thread-id",
  "taskId": "optional-task-id"
}
```

另一设备用 `accept` 消费一次性 code 后得到 `grantId`。企业 grant 绑定：

- `orgId`
- 两个 `deviceId`
- `projectId`
- `threadId`
- 可选 `taskId`

它不是 Phone grant。企业 grant 没有完整 `agentId/hostId/workspaceId/runtimeId`，没有 Phone 要求的独立 `expiresAt`、改名、浏览器/Android 平台类型和通用 Host HTTP 转发权限。登录会话的 7 天到期和 pair code 的 5 分钟到期，也不能直接当作 Phone grant 到期时间。

## 为什么不能直接接入当前 Phone provider

当前 Phone provider 的 `authorized()` 必须返回一条绑定完整 RuntimeTarget 的电脑授权记录，并在每次转发前检查：

1. 当前账号和本端客户端身份；
2. `grantId` 是否仍有效、未撤销、未过期；
3. `agentId/hostId/workspaceId/runtimeId` 是否与请求及回执完全一致；
4. 业务路径是否在 Phone 白名单内；
5. `clientMessageId` / `clientOperationId` 是否仍是原操作号。

企业 `peers` 只返回企业设备协作范围，不能证明以上五项。尤其不能把 `peerDeviceId` 当成 `hostId`，不能把 `projectId` 当成 `workspaceId`，也不能把企业 `grantId` 直接标成 `canControl=true`。

另外，网页 provider 使用服务端专用 bridge token，Android 不能复用该 secret。Android 还需要兼容 Host 要求的 Ed25519 enrollment；当前 Phone 原型的本地安装公钥生成代码尚未完成这项兼容性验证。

## 适配原则和后续 Host 依赖

Phone 侧可以先适配以下稳定协议事实：

- 账号主体从已验证的 Host 会话取得，不接受客户端自行声明的 `ownerId`；
- Android 和网页保持独立 `clientId`；
- 请求签名使用 Host 的 canonical `requestMessage`；
- 现有 RuntimeTarget、`threadId`、`clientMessageId`、`clientOperationId`、事件游标和原回执状态继续沿用；
- 企业 `peers` 不直接进入 Phone `authorized()`。

要完成真实整合，Host 仍需明确并实现：

- 账号会话到浏览器客户端和 Android 安装客户端的绑定；
- 电脑一次性配对码到 Phone grant 的签发、确认、过期和撤销；
- Phone grant 到完整 RuntimeTarget 的可信映射；
- `/v1/phone/authorizations`、`/v1/phone/pairing/claim`、改名、撤权和 `/v1/phone/grants/{grantId}/request`；
- Android 局域网发现/授权与直接路由；
- 电脑主动连接 `codex.qieziai.vip` 的 HTTPS/WSS 业务桥；
- 二进制附件的上传和回执契约。

在这些 Host 依赖落地并用真实账号、真实电脑和 Android 真机完成双端互读、双向发送、原号恢复、撤权拒绝后，才能把 My Agent Phone 报告为可用。

## 本轮互操作验证

2026-12-29 使用 Host 当前源码基线 `415459f818636b2f86b9f1f7dc0572ed878444f3` 完成了两层验证：

- Host 官方 `scripts/enterprise/identity/identity.test.mjs`：7/7 通过，覆盖真实本地 HTTP、企业登录、Ed25519 enrollment、session、nonce 防重放、pair/accept/unpair、撤权和 OIDC 回调。
- Phone 网页模块与 Host 官方 client 共用同一组 Ed25519 密钥做互操作检查：enrollment JSON 字节一致，`requestMessage` 字节一致，Phone 生成的请求签名由 Host 公钥验证通过。

这证明 Phone 侧签名适配与 Host 企业 identity 的现有 canonical 算法兼容。它没有证明 `/v1/phone/*` 已实现，也没有证明企业 grant 已绑定完整 RuntimeTarget、网页公网桥、Android 局域网路径或真实生产服务。
