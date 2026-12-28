# My Host 手机网页与 Android 对接进度（2026-12-28）

按目标逐项核对的审计表见 [`my-host-phone-completion-audit.md`](my-host-phone-completion-audit.md)。

## 目标与已确认规则

- 手机网页与 Android 是本轮最高优先级；iOS 保留现状。
- 个人空间和团队空间通过同一 My Host 登录/API 接入。注册或登录只确认账号，不自动授权任何电脑。
- Android 安装与网页浏览器设备各自对目标电脑完成明确授权。账号相同或另一端已授权，不能替代本端授权。
- 两端获授权后，以同一完整 Host/thread 身份读取同一电脑的对话、消息和进度。
- Android 在局域网内可直连；网页走茄子 HTTPS 服务，并由电脑出站连接接入。浏览器不直接跨域请求 Host。
- 创建、发送、断线恢复沿用稳定操作号；未知状态只查询原回执，不换号重放。创建对话可选首条消息，需使用 Host staged creation/submit 回执，并仅在 `confirmed` 后报告成功。

## 当前代码事实

| 范围     | 已核对实现                                                                                                                                                                                                                      | 尚未证明                                                                                                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 手机网页 | `apps/web/src/my-host.mjs` 适配完整 Host 目标、workspace/history/replies/status/desktop creation 和原号查单；新增 `apps/web/src/my-host-bridge.mjs`，支持 `config.myHostBridge`、逐浏览器配对码、改名、撤权及 Host 路由白名单。 | 真实 My Host 还没有个人账号、浏览器会话、grant/expiry/revoke 只读接口，也没有茄子服务器的电脑出站业务桥；当前 bridge 只完成契约适配，未接生产账号或凭据。                                                                                                         |
| Android  | `MainActivity` 已装配 My Host provider；新增安装级 `clientId`/必需 Keystore 公钥、加密配置与 grant 持久化、配对码/授权列表/改名/撤权页面及 `AgentReads/AgentCommands` 适配，并保留完整目标和稳定回执校验。                      | 当前表单是临时 owner/Bridge/凭据联调入口，不是真实账号登录。它仍使用未上线的中心 `/v1/phone/*` 草拟接口；Android 局域网直连及 My Host 正式客户端会话都未实现，不能当作生产手机流程。                                                                              |
| My Host  | 现有 `/host`、`/v1/workspace`、history/events/replies/status/desktop creation 路由和 Android 设备凭据可用。企业 identity 源码已有账号/设备会话与设备间配对。                                                                    | 企业 identity 的 grant 只绑定组织、两个设备、项目、会话和可选任务，不含完整 RuntimeTarget，也不是 Phone 通用代理授权。个人 Phone 设备绑定、浏览器 session、Phone grant/到期/改名和电脑主动连茄子网页的业务桥仍未接入。现有 Relay 只有通知中继，不能代替聊天隧道。 |

## Host 子对话核对结果

- 已有 `POST /connection/claim` 以及 `/v1/workspace`、`/v1/history`、`/v1/events`、`/v1/replies`、`/v1/replies/status`、`/v1/receipts`、`/v1/desktop/*` 等本地路由；使用 Bearer 设备凭据，带浏览器 `Origin` 的请求返回 403。当前 Host `HEAD 415459f` 没有可供 Phone 依赖的 Host Key 检查；工作树未提交修改才补了桌面模式检查，不能当作已部署契约。
- 现有设备领票返回的是 `target/publicKey/token/revoked` 绑定，不是 Phone 需要的 `ownerId/clientId/grantId/expiresAt` 独立授权；Phone 不依赖当前未冻结的 Host Key 行为来补足这层授权。
- Host 企业 identity 源码已有 `/v1/auth/dev|trial|start|exchange|activate` 与 `/v1/identity/me|create|invite|join|pair|accept|peers|unpair|revoke-*`，并要求 Bearer 会话加 `x-myhost-time`、`x-myhost-nonce`、`x-myhost-signature` 的 Ed25519 请求签名；本轮已运行 Host 官方本地 HTTP identity 测试，但没有连接部署中的真实服务。
- 企业 grant 只绑定组织、两个设备、项目、会话和可选任务，不含完整 `agentId/hostId/workspaceId/runtimeId`，也不能作为 Phone 的电脑列表或通用 `/v1/*` 代理授权。
- `/v1/phone/authorizations`、`/v1/phone/pairing/claim`、`/v1/phone/authorizations/{grantId}`、`/v1/phone/grants/{grantId}/request` 和电脑主动连接茄子业务桥均未实现，当前不能直接进行真实 Phone bridge 联调。
- Android 局域网直连需要 My Host 明确的本机发现/授权边界；当前 Phone 原型只有中心 HTTPS Bridge URL，没有实现该 LAN 路径。网页服务端专用 bridge token 不能作为 Android 登录凭据。
- 2026-12-29 的补充核对已写入 `E:\CodexProjects\ChatGPT\host项目\evidence\MAP-HOST-01\phone-contract-followup-20261229.md`。当前核对基线为 `415459f818636b2f86b9f1f7dc0572ed878444f3`：企业 identity 源码存在，但尚未接入 Phone grant/RuntimeTarget bridge；现有 `/host`、`/connection/claim` 和设备票据只能作为已配对的局域网 Host 能力，不能替代本轮账号+每端再次授权的契约。

## 本轮验证

- 网页 `pnpm --filter codex-phone test`：122 项通过，包含 enterprise identity enrollment、canonical request 签名、企业 grant 不投影为 Phone 授权、loopback HTTP bridge 以及严格 `replyInspection v2` 校验。
- Host 官方 `scripts/enterprise/identity/identity.test.mjs`：7/7 通过，覆盖本地 HTTP 登录、session、nonce 防重放、pair/accept/unpair、撤权和 OIDC 回调；Phone 网页模块与 Host 官方 client 共用同一组密钥时，enrollment 与 `requestMessage` 字节一致，Phone 签名通过 Host 公钥验证。
- Microsoft Edge 浏览器回归：21 个断言通过，覆盖 320–1440 像素布局、创建并发送一次、创建回执刷新恢复、首条消息未知回执刷新后不重发、空对话不发消息、首条消息回执无法持久保存时阻止创建；无页面异常，没有真实模型调用。
- `node --check public/inbox.js`、`node --check tools/browser-inbox-check.mjs` 和 `git diff --check` 通过。
- Android JVM 测试套件 28 项（含 My Host 契约/bridge/adapter 与 enterprise identity 签名测试）已在当前工作区通过。新增覆盖旧账号或旧安装 grant 在发出网络请求前被拒绝，以及企业 grant 不直接转换为 Phone RuntimeTarget。`node scripts/mobile/gradle.mjs :android:testDebugUnitTest` 当前通过；本次已使用 `ANDROID_SERIAL=emulator-5586` 运行 `pnpm test:android`，APK、androidTest APK 和 API 35 模拟器 A1 均通过 6/6，报告见 `.local/mobile-acceptance/A1/android-emulator-5586-1798483454990/report.json`。该结果只证明模拟器页面，不等于实体手机或 Host 联验。
- Android 配对流程已补上本地回滚边界：新账号、Bridge 地址或配对码失败时，原有配置、安装身份、授权列表和现有电脑客户端都保留，不把一次失败配对变成半切换状态；这只经过源码编译与契约测试，尚未用真实 Host 触发失败回滚。
- Phone bridge 对 Host 缺少 `/v1/phone/*` 路由的 404/501 返回已补充明确错误“`My Host 手机授权接口尚未上线`”；网页与 Android 不再把该情况显示成泛化网络失败。该行为已用网页测试和 Android JVM 契约测试验证。
- Android 原操作检查现在按 `replyInspection` v2 严格校验版本、完整目标、观察字段、捕获目标、指纹字段和嵌套回执；网页同样拒绝缺少这些字段或目标不一致的检查结果。新增真实 loopback HTTP bridge fixture，覆盖授权列表、配对、RPC、改名、撤权、Bearer token 和敏感 Host 凭据不外传。
- Phone 附件边界已写入接入契约：原始字节、`Content-Type`、`X-Content-SHA256` 和 20 MiB 上限来自 Host 现有接口；在 Host 冻结 Phone grant 绑定与二进制路由前，Phone 继续明确拒绝附件上传/下载，不伪造可用。
- API 35 模拟器 A1 本次 6/6 通过，报告和 APK 摘要在 `.local/mobile-acceptance/A1/android-emulator-5586-1798481173288/report.json`。其中包含 My Host 设置入口及未上线登录/配对边界的 Compose 检查。此结果只证明模拟器页面，不等于真机或 Host 联验。
- Android debug 与 androidTest APK 均构建成功并安装在指定模拟器。`MainActivity` 已接入 provider、加密配置/grant 保存和管理页，但当前页仍是接口联调配置，不是真实账号登录或生产配对。
- `pnpm check:mobile-parity`：76 项功能定义及源码摘要校验通过；此检查本身不代表产品验收。
- 本次复核另通过 `pnpm --filter codex-phone test`（122/122）、`pnpm check:mobile-parity`（76 项）、`pnpm typecheck`、`pnpm check:web`、`git diff --check`；Android debug/androidTest 构建和 A1 模拟器 6/6 也已复核通过。
- 隔离联验 `apps/web/tools/my-host-interop.mjs` 通过：Android 先发 `android-first`，Edge 读到同一 Host/thread/turn；第二个浏览器没有授权；Edge 的 `web-next` 故意丢失响应后只用原消息号恢复；Android 再读到同一轮；撤权后网页返回 403。运行使用本地合成模型和两枚临时设备票，没有真实账号、真实桌面模型或公网桥。
- 上述隔离联验不是 My Host 生产联调、Android 局域网验收、茄子域名验收、Android 真机验收或正式发布验收。

## 验收状态

| 验收层                                        | 状态                                                                                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网页现有代码与浏览器流程                      | 通过；122 项单测；历史记录中的 21 项 Edge 回归仍仅代表此前浏览器取证                                                                                                  |
| 适配器隔离联验                                | 通过；同一 Host/thread、一次提交、原号恢复、撤权拒绝                                                                                                                  |
| Phone 侧 bridge 契约与网页授权入口            | 网页源码测试通过；Android 契约、bridge client、adapter、配置和 enterprise identity transport（28 项）在合成 transport 回归通过；Android 联调 UI 已接入，未接真实 Host |
| My Host 账号、每端电脑授权与撤权              | 未完成；缺真实个人接口                                                                                                                                                |
| Android 构建与模拟器探针                      | 通过；不等于实体手机                                                                                                                                                  |
| Android 实体设备、茄子 HTTPS 出站桥、生产域名 | 未验收                                                                                                                                                                |
| 正式域名、生产服务和端到端使用                | 未切换、未验收                                                                                                                                                        |

## 后续执行顺序

1. My Host 先确认统一个人/团队账号 API、Android 安装会话签发、Android LAN 发现/授权与直接路由，以及网页专用公网 Bridge 的边界；不能让 Android 复用网页服务端 secret。
2. My Host 增加浏览器/Android 分别绑定的授权记录，包含 owner/account、client public key/session、完整 RuntimeTarget、grantId、expiry 和 revoke；再实现网页侧 `/v1/phone/*` Bridge 路由与电脑主动连接茄子 HTTPS/WSS 业务桥。
3. Phone 侧按 Host 确认的接口分别接入 Android LAN 和网页 HTTPS；完成真实账号登录、两端各自配对、同机共享 Host/thread、稳定原号回执恢复和撤权拒绝。
4. 用真实测试账号、真实电脑 Host、Android 实体机和 `codex.qieziai.vip` 完成双向接力、断线恢复、撤权及覆盖升级验收；在此之前不报告可用。
