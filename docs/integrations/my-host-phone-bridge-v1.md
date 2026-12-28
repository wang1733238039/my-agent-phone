# My Host ↔ My Agent Phone 接入契约 v1

更新日期：2026-12-28

这份文档定义 Phone 对 My Host 的**待实现服务端契约**和当前客户端适配边界。My Host 已有企业身份、设备会话和企业设备配对源码，但尚未实现下列 `/v1/phone/*` 路由、完整 Phone 授权模型或电脑到茄子 HTTPS/WSS 的业务桥，不能据此配置生产接入。最新 Host 主线核对记录见 `E:\CodexProjects\ChatGPT\host项目\evidence\MAP-HOST-01\phone-contract-followup-20261229.md`，当前源码基线为 `415459f818636b2f86b9f1f7dc0572ed878444f3`。企业身份的可复用范围与限制另见 `docs/integrations/my-host-enterprise-identity-evaluation.md`。它不改变电脑 Host 的本地 `/v1/*` 路由，也不把 Host 主令牌交给浏览器或 Android。

网络和凭据必须按入口分开：手机网页服务使用服务端专用 bridge token，电脑通过主动出站连接接入公网 bridge；Android 在局域网时应直接走 Host 的局域网入口。Android 需要由 My Host 账号会话签发、绑定到该安装实例的客户端凭据。它不能复用网页服务端专用 bridge token。Android 原型目前仍把临时手填凭据发给中心 `/v1/phone/*` 路由，因此只用于接口联调，尚未符合这条生产边界。My Host 已有企业身份登录/签名源码，但尚未提供 Phone 所需的正式账号会话绑定、Phone 授权或 Android 局域网发现/授权接口。

现有 Codex 私有局域网入口不能直接冒充这条 Phone 路径：`GET /host` 只返回发现描述；`POST /connection/claim` 成功后签发的是绑定 `{target, publicKey, token, revoked}` 的设备票据。当前 Host `HEAD 415459f` 的实现没有可供 Phone 依赖的 Host Key 检查；Host 工作树里的未提交修改才补了桌面模式 Host Key 校验，未提交或未部署的修改不能当作安全契约。无论哪种实现，它都没有 `ownerId/clientId/grantId/expiresAt`，也不执行 Phone 账号授权、电脑配对码确认或 Phone grant 撤权。因此 Phone 适配层不会把 Host Key、现有设备票据或 `peerDeviceId` 转成手机授权；Host 需要单独冻结 Phone LAN claim/route，或者明确由 Phone 服务签发可验证的局域网授权。

当前 LAN claim 的 `publicKey` 是 X25519 设备公钥；Android Phone 原型保存的安装公钥是 Android Keystore 的 EC 公钥。两者算法和授权语义都没有被 Host 冻结为同一身份，Phone 不把原型公钥直接拿去调用 LAN claim，也不把 LAN 设备票据投影成 Phone grant。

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

以下路由只允许茄子网页服务端调用，使用 `Authorization: Bearer <server-only-bridge-token>`。浏览器和 Android 都不能直调这些路由；Android 的个人会话与局域网 API 契约尚待 My Host 确认。

| 方法     | 路径                                            | 作用                                                            |
| -------- | ----------------------------------------------- | --------------------------------------------------------------- |
| `GET`    | `/v1/phone/authorizations?ownerId=…&clientId=…` | 返回当前客户端的有效授权列表，响应为 `{version:1,bindings:[…]}` |
| `POST`   | `/v1/phone/pairing/claim`                       | 用电脑一次性配对码建立当前客户端授权                            |
| `PATCH`  | `/v1/phone/authorizations/{grantId}`            | 修改当前客户端授权显示名称                                      |
| `DELETE` | `/v1/phone/authorizations/{grantId}`            | 撤销当前客户端授权                                              |
| `POST`   | `/v1/phone/grants/{grantId}/request`            | 按授权转发一个已列入白名单的 Host `/v1/*` 请求                  |

以上全部为**Phone 提出的契约，Host 当前均未实现**。Host 的企业 identity 路由不能替代这些路径：它的 grant 范围是设备间的项目/会话/任务协作，不是绑定完整 RuntimeTarget 的通用 Phone bridge，也没有通用 HTTP 转发。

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

### 附件边界

Phone 不能把文件内容塞进上述 JSON RPC，也不能把 Host 凭据或临时 URL 交给浏览器。Host 已有的附件接口约定是原始字节请求，至少包含：

- 请求体：文件原始字节，不使用 Base64；
- `Content-Type`：文件的实际媒体类型；
- `X-Content-SHA256`：请求体的 SHA-256 十六进制值；
- 单文件上限：20 MiB。

Phone bridge 还需要 Host 明确以下绑定后才能开放附件上传、解析和下载：`grantId`、完整 RuntimeTarget、thread/message/creation 归属、文件 ID、大小和摘要、撤权后的拒绝语义，以及网页公网桥和 Android 局域网两条传输路径。当前 `/v1/phone/grants/{grantId}/request` 只有 JSON RPC，客户端对附件操作明确返回未接入，不把 Host 现有本地附件接口误写成 Phone 已可用。

## Phone 侧实现

- `apps/web/src/my-host-bridge.mjs`：服务端 bridge provider，校验地址、凭据、授权记录、目标四元组和路由白名单。
- `apps/web/src/my-host.mjs`：将授权记录适配成网页现有设备/会话接口，并提供配对、改名、撤权入口。
- `apps/web/src/server.mjs`：支持 `config.myHostBridge` 配置；`POST /api/device-pairings/claim`、`POST /api/devices/{id}/rename` 和 `POST /api/devices/{id}/revoke` 只在 provider 明确提供对应能力时开放。
- `apps/android/src/main/kotlin/com/agenthub/android/MyHostPhoneContract.kt`：在 Android 发送前校验客户端身份、授权有效期、完整目标、白名单路由和原操作号回执。
- `apps/android/src/main/kotlin/com/agenthub/android/MyHostPhoneBridgeClient.kt`：提供授权列表、配对、改名、撤权和 Host RPC 的可替换 transport；`OkHttpMyHostPhoneBridgeTransport` 只接受 HTTPS（本机回环测试才允许 HTTP），关闭重定向和自动写入重试。
- `apps/android/src/main/kotlin/com/agenthub/android/MyHostPhoneAgentClient.kt`：把草拟 bridge RPC 接入现有 `AgentReads` / `AgentCommands` 边界，由 `MobileClient.mode = "my-host-phone"` 选择；本机授权记录校验账号、安装身份、授权有效期和完整目标。`MainActivity` 已装配该 provider；使用 Android 安装级 `clientId` 和必需的 Keystore 公钥，配置与授权记录写入本机加密存储。配对失败时回滚上一次本机配置和授权列表，避免把未确认的远端结果写成当前连接。`MyHostPhoneConnectionPage.kt` 是临时接口联调页，当前手填 owner/Bridge/凭据，不是正式登录或生产配对流程。Android 当前安装公钥生成逻辑尚未证明兼容 Host 企业 identity 所要求的 Ed25519 enrollment；在 Host 冻结客户端注册方案前，不把它写成企业会话凭据。二进制附件暂时明确拒绝，等待 Host 冻结上传传输契约。

当 Host 对 `/v1/phone/*` 返回 404 或 501 时，网页和 Android 都显示“`My Host 手机授权接口尚未上线`”，不把缺少接口误报成配对码错误或电脑离线。其他 Host 业务路由仍保留原始错误语义。

Phone 适配层允许的 Host 业务路径包括 workspace、history、search-history、events、models、usage、replies、receipts、reply status、threads、桌面创建及创建附件、open、stop、队列、审批、附件资源、语音和 workspace 管理。白名单只表示客户端适配层允许提出转发请求，不表示 My Host 已实现这些接口。

当前活动仓中的网页测试 provider、Android JVM fake transport 和 enterprise identity transport 仍是隔离合成 Host。Android 27 项 JVM 测试（含 My Host 契约/bridge/adapter 与 enterprise identity 签名测试）通过，网页 121 项测试通过；这些结果只证明本地适配边界。没有真实 bridge 路由和真实账号返回前，不能把源码、模拟器或隔离联验写成生产可用。Android 原生授权 UI 已接入，但须先由 My Host 明确并实现账号会话、局域网直连及网页公网 bridge 三条接口边界，才能做真实配对。
