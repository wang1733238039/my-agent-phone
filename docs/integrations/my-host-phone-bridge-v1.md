# My Host ↔ My Agent Phone 接入说明

2026-12-29 · MAP-PHONE-HOST-01。依据 My Host 项目「My Agent Phone 整合咨询（My Host 分支，只讨论）」的接口复核和该仓 `apps/host-agent/src/phone-grants.ts`、`docs/phone-grants.md`。截至 `f7133a2`，主线未包含这组接口；下表描述本机未提交草稿。没有冻结版本、生产部署或主线排期承诺。[验证结果与证据](../acceptance/my-host-phone-completion-audit.md)。

## 账号、电脑与客户端

产品目标是先登录，再由电脑分别确认网页和 Android。个人与团队沿用相同流程。登录、知道电脑编号或另一端已配对，都不能替代本端授权。两端看到的内容应来自同一 `agentId/hostId/workspaceId/runtimeId` 和 `threadId`；每端有自己的 `clientId/grantId`，不共用凭据或本地待确认记录。Codex 登录账号变化不改变机器目标。

当前 `ownerId` 由电脑侧管理凭据派生，不能证明 Phone 账号归属。网页使用现有账号与浏览器登录会话隔离授权；Android 在安装内保存局域网授权，尚无正式 Phone 登录。企业身份与组织授权的[评估](my-host-enterprise-identity-evaluation.md)保留；普通设备票、企业组织授权和 Phone 授权不可互换。

## 当前 Host 本机接口

| 方法和路径                                  | 认证               | 约束                                                                                                            |
| ------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `POST /v1/phone/pairing/offers`             | Host Bearer        | 电脑选择目标、名称和 `web` 或 `android`                                                                         |
| `POST /v1/phone/pairing/confirm`            | Host Bearer        | 电脑确认 `{code,target}`，不能由手机代替                                                                        |
| `POST /v1/phone/pairing/claim`              | 已确认的一次性码   | 正文仅 `{code}`；201 返回 `{version:1,grant,grantSecret}`。校验平台、有效期、授权状态、身份、目标；拒绝重复使用 |
| `GET /v1/phone/authorizations`              | Host Bearer        | `version:1,bindings`。列表无 `platform`；`online:false` 不能据此推断电脑离线                                    |
| `PATCH /v1/phone/authorizations/{grantId}`  | Host Bearer        | 更新名称或有效期，网页只提供改名                                                                                |
| `DELETE /v1/phone/authorizations/{grantId}` | Host Bearer        | 单独撤销，其他端保持原授权                                                                                      |
| `POST /v1/phone/grants/{grantId}/request`   | Phone grant secret | 只开放回复，JSON 正文见下文                                                                                     |
| `GET /v1/phone/grants/{grantId}/request`    | Phone grant secret | 原四项编号放在 URL 查询参数中，无正文，不执行写入                                                               |

`grant` 包含 `ownerId/clientId/grantId/platform/name/target/expiresAt/state/revokedAt`，没有授权列表的 `authorized/capabilities`。有效 claim 必须为 `active`、`revokedAt:null`、平台匹配且未过期。列表中只有符合本客户端原凭据和完整目标的记录才可用。

### 回复和回执

两端发送授权头 `Authorization: Phone <grantSecret>`，手机和浏览器不接收 Host 管理凭据。POST 示例（示意标识）：

```json
{
  "path": "/v1/replies",
  "target": {
    "agentId": "codex",
    "hostId": "host",
    "workspaceId": "workspace",
    "runtimeId": "desktop-runtime"
  },
  "query": {
    "hostId": "host",
    "threadId": "thread",
    "clientMessageId": "original",
    "clientOperationId": "original"
  },
  "body": {
    "threadId": "thread",
    "clientMessageId": "original",
    "text": "继续",
    "attachmentIds": [],
    "mode": "next-turn"
  }
}
```

`query` 恰含以上四项。Phone 回复首次生成一个编号并同时用于两个客户端 ID；`body` 还可选 `model/effort/permissionMode/expectedTurnId` 等 Host 允许的设置。检查版本、grant 和原四项编号；HTTP 200 接受还需 `state:accepted`、`receipt`、`replyInspection.status:accepted`、`error:null`、`retry:false`。202、响应丢失、检查仍在确认、内外回执的非空 `turnId` 或失败结论不一致时，只按原编号查单。`/v1/replies/status` 是客户端内部操作名，不是外部 Phone 路由。

GET 返回 `version/grantId`、原四项编号、`state` 和 `replyInspection`。以核对过机器目标、捕获目标和嵌套回执身份的 v2 投递检查判断结果。只有检查状态为 `accepted` 且含原回执才报告相应投递结果；`confirming`、`unavailable` 等保留待核对状态。不从当前聊天内容猜测提交是否成功，不换号重发。

## Phone 实现

- [网页服务](../../apps/web/src/server.mjs)通过 `config.myHostBridge` 启用，支持服务端配置 `baseUrl/token` 或程序注入 `exchange`。浏览器只调用同源 `/api/devices`、`/api/device-pairings/claim`、`/api/devices/{id}/rename`、`/revoke` 和 `/commands/{id}?threadId=…` 等页面接口。浏览器不能选择任意电脑地址或方法。未启用该模式的旧网页不改变连接协议。
- [网页桥](../../apps/web/src/my-host-bridge.mjs)与[目录适配](../../apps/web/src/my-host.mjs)将本地账号、会话、grant、电脑返回的身份和目标关联。网页服务端加密保存授权，重启后同一会话可恢复；注销、换登录或会话过期清理对应本地凭据。注销不等于远端撤权。旧联调密文缺少目标绑定，需重新配对。配对成功后改名失败不重复消耗配对码。
- [Android 连接页](../../apps/android/src/main/kotlin/com/agenthub/android/MyHostPhoneConnectionPage.kt)使用局域网 HTTPS 地址和已确认码；`/host` 描述符校验证书指纹后，[直连通道](../../apps/android/src/main/kotlin/com/agenthub/android/MyHostGrantChannel.kt)验证目标并换取独立授权。不同电脑分别保存证书和地址。再次连接已知电脑时先核对原证书和目标。首次连接仍需产品级可信身份来源。
- Android 用加密存储恢复授权，用 `grantId` 和机器目标隔离缓存、草稿和回执。改名与移除只在手机本地生效；远端撤权由电脑执行。旧调试配置不能作为直连缺少读取权限时的回退。iOS 本轮未改。

## 仍需 My Host 确认并提供

1. 可信账号主体和客户端会话与电脑 owner 的对应关系，覆盖首次登录、换账号、过期和撤销。不能由客户端自报 owner。
2. 限定在当前授权下的项目、历史、事件读取和桌面新建能力。当前只有 `reply`，拒绝读取时仍允许查原回执。不能挪用普通 Host 路由。桌面首条消息创建、子对话权限按实际能力接入。
3. 电脑主动连接茄子 `codex.qieziai.vip` 的认证 HTTPS/WSS 业务通道，以及 Android 可信局域网发现与首次配对。不能把测试回环当成公网或 LAN。
4. 附件使用独立二进制传输。现有 Host 的原始字节、实际 `Content-Type`、`X-Content-SHA256` 和 20 MiB 单文件限制只是参考；Phone 还需校验授权、目标、消息归属、文件 ID、大小和撤权。现阶段不开放附件，不把内容塞进回复 JSON。

## 复测

从活动仓根目录运行。使用能加载本机 Host TypeScript 的 Node 环境及已配好依赖的 My Host 工作树。设置 `ANDROID_SERIAL` 为专用模拟器；OpenSSL 不在 PATH 时设置 `OPENSSL_BIN`。`--android` 依赖上一条 A1 安装的本次 debug 和测试 APK。

```sh
pnpm check:web
pnpm test:web
pnpm typecheck
pnpm lint
pnpm check:mobile-parity
node scripts/mobile/gradle.mjs :android:testDebugUnitTest :android:assembleDebug :android:assembleDebugAndroidTest
pnpm test:android
node apps/web/tools/my-host-grant-interop.mjs "<My Host checkout>"
node apps/web/tools/my-host-grant-interop.mjs "<My Host checkout>" --android
```

默认仅本机网页服务和授权处理代码；`--android` 另启临时 HTTPS 回环，使用独立证书、临时数据和专用模拟器。两个模式均模拟实际消息执行，不访问个人桌面聊天。

扩展回归：专用模拟器连接虚拟 Wi-Fi，确保 `openssl` 在 PATH，设置 `MOBILE_PHASE=A3` 且不设置 `ANDROID_REAL_HISTORY`，再运行 `pnpm test:android`。A3 包含 A1、共享状态及旧通道的合成历史与发现用例；其读取结果不代表 My Host Phone 已开放目录。
