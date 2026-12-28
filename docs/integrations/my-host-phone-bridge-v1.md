# My Host ↔ My Agent Phone 接入契约 v1

更新日期：2026-12-28

这份契约定义 Phone 侧已经实现的桥接边界。它不改变电脑 Host 的本地 `/v1/*` 路由，也不把 Host 主令牌交给浏览器或 Android。手机网页服务使用服务端专用 bridge token，电脑通过主动出站连接接入 bridge；Android 可以使用同一 bridge 的设备访问令牌。

## 授权模型

登录账号只证明 `ownerId`，不授予任何电脑权限。每个客户端都必须有自己的 `clientId`：

- 网页：由服务端会话派生，不把会话 Cookie 或 bridge token发送给 Host。
- Android：由 Android Keystore 保存的客户端公钥派生，不能复用网页客户端身份。

电脑配对码只能建立一条 `grantId` 授权。授权记录至少包含：

```json
{
  "version": 1,
  "ownerId": "account-id",
  "clientId": "client-id",
  "grantId": "grant-id",
  "name": "我的电脑",
  "authorized": true,
  "expiresAt": 1767000000000,
  "online": true,
  "canControl": true,
  "target": {
    "agentId": "codex",
    "hostId": "host-id",
    "workspaceId": "workspace-id",
    "runtimeId": "desktop-runtime"
  },
  "capabilities": ["reply", "events", "desktop:creations"]
}
```

同账号的网页和 Android 不共享 `grantId` 或设备密钥。撤权、过期、目标四元组变化或客户端身份变化时，服务端必须拒绝后续访问；不能用“同账号已登录”绕过再次验证。

## Bridge HTTP 路由

以下路由只允许茄子网页服务端调用，使用 `Authorization: Bearer <server-only-bridge-token>`。浏览器不能直调这些路由。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `GET` | `/v1/phone/authorizations?ownerId=…&clientId=…` | 返回当前客户端的有效授权列表，响应为 `{version:1,bindings:[…]}` |
| `POST` | `/v1/phone/pairing/claim` | 用电脑一次性配对码建立当前客户端授权 |
| `PATCH` | `/v1/phone/authorizations/{grantId}` | 修改当前客户端授权显示名称 |
| `DELETE` | `/v1/phone/authorizations/{grantId}` | 撤销当前客户端授权 |
| `POST` | `/v1/phone/grants/{grantId}/request` | 按授权转发一个已列入白名单的 Host `/v1/*` 请求 |

配对请求正文：

```json
{
  "version": 1,
  "ownerId": "account-id",
  "clientId": "client-id",
  "platform": "web",
  "code": "computer-pair-code",
  "name": "我的电脑"
}
```

Android 还应提供 `publicKey`，由 Host 绑定到该 Android 客户端。配对成功返回 `{binding: …}`，且返回内容必须通过 `ownerId`、`clientId`、`grantId`、有效期和完整电脑目标校验。

RPC 请求正文：

```json
{
  "path": "/v1/replies/status",
  "query": {
    "hostId": "host-id",
    "threadId": "thread-id",
    "id": "client-message-id"
  },
  "body": null,
  "target": {
    "agentId": "codex",
    "hostId": "host-id",
    "workspaceId": "workspace-id",
    "runtimeId": "desktop-runtime"
  }
}
```

`path` 只能取 Phone 适配层白名单中的 Host 路由；bridge 不接受任意 URL、任意方法名、命令或 Host 凭据。每次转发前重新检查授权、有效期、目标四元组、threadId 和操作号。`/v1/replies`、`/v1/desktop/creations` 的响应必须保留原 `clientMessageId` / `clientOperationId`；Phone 断线后只用原操作号查询 `/v1/replies/status` 或 `/v1/desktop/creation-receipts`，不能换号重放。

## Phone 侧实现

- `apps/web/src/my-host-bridge.mjs`：服务端 bridge provider，校验地址、凭据、授权记录、目标四元组和路由白名单。
- `apps/web/src/my-host.mjs`：将授权记录适配成网页现有设备/会话接口，并提供配对、改名、撤权入口。
- `apps/web/src/server.mjs`：支持 `config.myHostBridge` 配置；`POST /api/device-pairings/claim`、`POST /api/devices/{id}/rename` 和 `POST /api/devices/{id}/revoke` 只在 provider 明确提供对应能力时开放。
- `apps/android/src/main/kotlin/com/agenthub/android/MyHostPhoneContract.kt`：在 Android 发送前校验客户端身份、授权有效期、完整目标、白名单路由和原操作号回执。
- `apps/android/src/main/kotlin/com/agenthub/android/MyHostPhoneBridgeClient.kt`：提供授权列表、配对、改名、撤权和 Host RPC 的可替换 transport；`OkHttpMyHostPhoneBridgeTransport` 只接受 HTTPS（本机回环测试才允许 HTTP），关闭重定向和自动写入重试。

当前活动仓中的网页测试 provider 和 Android JVM fake transport 仍是隔离合成 Host。没有真实 bridge 路由和真实账号返回前，不能把源码、模拟器或隔离联验写成生产可用。Android 原生授权 UI 仍待 Host phone 路由确定后接入。
