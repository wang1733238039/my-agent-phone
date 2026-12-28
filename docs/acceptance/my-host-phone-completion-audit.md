# My Agent Phone × My Host 目标审计

更新日期：2026-12-28

这份审计按当前目标逐项核对，不把源码、合成 transport 或模拟器结果写成真实手机、生产 Host 或公网验收。

## 当前基线

| 项目 | 当前证据 | 结论 |
| --- | --- | --- |
| 活动仓 | `my-agent-phone`，提交 `724774c`，远程 `my-agent-phone/main` 已同步 | 通过 |
| 网页与 Android 代码 | `apps/web`、`apps/android` 均在活动仓，旧项目只作历史和参考 | 通过 |
| Host 事实来源 | Host 主线核对记录 `E:\CodexProjects\ChatGPT\host项目\evidence\MAP-HOST-01\phone-contract-followup-20261229.md`；源码工作区读取到 `415459f` | 已核对，不能代表已部署 |

## 目标逐项核对

| 目标要求 | 已证明的证据 | 当前状态 |
| --- | --- | --- |
| 网页和 Android 使用相同电脑目标模型 | `RuntimeTarget` 四元组校验；网页和 Android 都拒绝目标不一致 | 已完成客户端边界 |
| 登录不自动获得电脑权限 | 网页逐浏览器授权；Android 按安装 `clientId` 保存 grant；账号、客户端和 grant 分开校验 | 已完成客户端边界 |
| 每端都要再次配对/授权 | 网页与 Android 的配对入口各自携带客户端身份；同账号不复用另一端 grant | 已完成客户端边界 |
| 配对、改名、撤权 | 网页 bridge 和 Android bridge client 已实现调用与本地持久化；loopback HTTP fixture 覆盖三项 | 仅隔离验证 |
| 同一电脑、同一对话跨端显示 | 适配器隔离联验覆盖同一 `hostId/threadId/turnId`；没有真实 Host 联验 | 仅合成验证 |
| 发送只执行一次 | 客户端保留 `clientMessageId/clientOperationId`，未知结果只查原回执；网页和 Android 均有测试 | 已完成客户端边界 |
| 回执必须绑定原目标和原操作号 | `replyInspection v2` 严格校验完整目标、观察字段、捕获目标、指纹字段和嵌套 receipt | 已完成客户端边界 |
| 附件传输不越过授权边界 | 契约记录原始字节、`Content-Type`、`X-Content-SHA256`、20 MiB 限制；Phone 附件继续拒绝 | 契约完成，功能未开放 |
| Android 局域网 Phone 入口 | Host 现有 `/host`、`/connection/claim` 仍是设备票路径，不能替代 Phone grant；当前 claim 用 X25519 设备公钥，而 Android Phone 原型保存 EC 公钥；当前 `HEAD 415459f` 的 Host Key 检查也不能作为 Phone 安全契约，专用 LAN Phone 入口未实现 | 未完成 |
| 网页电脑主动出站业务桥 | 未发现 `codex.qieziai.vip` HTTPS/WSS 业务桥实现 | 未完成 |
| Phone 专用授权接口 | Host 尚未实现 `GET /v1/phone/authorizations`、`POST /v1/phone/pairing/claim`、改名/撤权和 grant RPC | 未完成 |
| 真实账号、电脑、Android 真机和公网域名端到端 | 当前只有本地契约、loopback fixture、API 35 模拟器和合成 transport | 未验收 |

## 当前验证结果

- `pnpm --filter codex-phone test`：122/122。
- `pnpm check:mobile-parity`：76 项通过。
- `pnpm typecheck`：全仓通过。
- `pnpm lint`：通过。
- Android JVM：28 项通过。
- Android API 35 模拟器 A1：6/6 通过。
- 受影响的 JavaScript、JSON 和 Markdown 文件格式检查通过；全仓格式检查仍报告未改动的旧文件 `scripts/mobile/android-acceptance.mjs`。

## 不能关闭的验收门槛

只有以下证据全部出现，才能把 Phone 报告为可用：

1. Host 提供正式版本/提交号的 Phone 账号会话和每端客户端身份。
2. 电脑一次性配对码能在电脑侧确认后签发完整 RuntimeTarget grant，并支持到期、改名和撤权。
3. 网页公网 bridge 和 Android LAN Phone 路径均使用正式鉴权，且不把 Host 主令牌或网页 bridge token 交给客户端。
4. Android 真机和真实电脑 Host 完成配对、发送、进度、回执恢复、撤权拒绝。
5. 网页和 Android 在同一真实 Host/thread 上完成双向接力。
6. `codex.qieziai.vip` 公网路径和覆盖升级路径实际验收。

在这些证据出现前，Phone 侧保持当前契约适配和明确的“手机授权接口尚未上线”错误，不宣称生产可用。

## 2026-12-29 续核

- 本轮开始核查时 Phone 活动仓基线为 `89935ec471557593ff67f4e9b17b7c04412395f9`；Android 授权冲突保护和本续核记录已随 `42ebcd29d94fb5bf24a2c8a3e57ca7d68b12394d` 提交并推送。
- My Host 规范源码 HEAD 仍为 `415459f818636b2f86b9f1f7dc0572ed878444f3`。主开发窗口已在该仓工作树中开始 Phone 授权实现，但变更尚未提交；不能把这些中间修改当成稳定契约、可联调版本或已部署服务。
- 对 My Host 当前未提交草稿的只读审查发现，Host HTTP 外层只接受 `Bearer` Host/device 凭据，Phone grant 处理器的 RPC 却要求 `Authorization: Phone <grantSecret>`；请求会先被外层认证拒绝。其授权列表、claim 和改名字段也与当前 Phone 客户端 wire schema 不同。该问题已发回 Host 主开发窗口，待其修正并通过真实 HTTP middleware 测试。
- 对 `https://codex.qieziai.vip/v1/phone/authorizations` 和一个随机不存在的 `/v1` 路径做匿名 GET，两者都返回相同的 `401 {"error":"请先登录"}`。这只能证明请求到达登录保护层，不能据此判定 Phone 路由存在或不存在。当前没有登录态和正式客户端凭据，未进行授权请求。
- 本机 `127.0.0.1:8788/host` 连接被拒绝；当前没有本机运行中的 Host 可供真实联调。
- 网页测试 `122/122` 通过，`pnpm typecheck` 通过。Android 新增“同一 hostId 的不同 RuntimeTarget 不得静默覆盖授权”回归用例；在 `M:` 短路径下重新执行完整 `:android:testDebugUnitTest`，`29/29` 通过。常规长路径下测试发现器无法执行部分类，因此不把该次结果计为测试失败，也不使用它作为验收证据。

下一步等 My Host 主窗口冻结并提交接口后，以其提交中的路由和 schema 作为实现依据，更新网页与 Android 适配并对同一真实 Host 做回环联测。公网部署、Android 局域网路径和实体手机验收仍保持未通过。
