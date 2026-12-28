# My Host 手机网页与 Android 对接进度（2026-12-28）

## 目标与已确认规则

- 手机网页与 Android 是本轮最高优先级；iOS 保留现状。
- 个人空间和团队空间通过同一 My Host 登录/API 接入。注册或登录只确认账号，不自动授权任何电脑。
- Android 安装与网页浏览器设备各自对目标电脑完成明确授权。账号相同或另一端已授权，不能替代本端授权。
- 两端获授权后，以同一完整 Host/thread 身份读取同一电脑的对话、消息和进度。
- Android 在局域网内可直连；网页走茄子 HTTPS 服务，并由电脑出站连接接入。浏览器不直接跨域请求 Host。
- 创建、发送、断线恢复沿用稳定操作号；未知状态只查询原回执，不换号重放。创建对话可选首条消息，需使用 Host staged creation/submit 回执，并仅在 `confirmed` 后报告成功。

## 当前代码事实

| 范围 | 已核对实现 | 尚未证明 |
| --- | --- | --- |
| 手机网页 | `apps/web/src/my-host.mjs` 适配完整 Host 目标、workspace/history/replies/status/desktop creation 和原号查单；新增 `apps/web/src/my-host-bridge.mjs`，支持 `config.myHostBridge`、逐浏览器配对码、改名、撤权及 Host 路由白名单。 | 真实 My Host 还没有个人账号、浏览器会话、grant/expiry/revoke 只读接口，也没有茄子服务器的电脑出站业务桥；当前 bridge 只完成契约适配，未接生产账号或凭据。 |
| Android | 保留原生 Host 的精确目标和稳定回执流程；新增 `MyHostInteropTest`，可在隔离验收包中核对 workspace/history、按原消息号查单和 events。 | 这仍是 Android 到已配对 Host 的适配探针，不是账号登录、配对 UI 或实体手机验收。 |
| My Host | 现有 `/host`、`/v1/workspace`、history/events/replies/status/desktop creation 路由和 Android 设备凭据可用。 | 分支咨询已确认：个人设备绑定没有 owner/account、browser session、grantId、expiry 字段；个人 Host 没有电脑主动连茄子网页的业务桥。现有 Relay 只有通知中继，不能代替聊天隧道。 |

## 本轮验证

- 网页 `npm test`：117 项通过。
- Microsoft Edge 浏览器回归：21 个断言通过，覆盖 320–1440 像素布局、创建并发送一次、创建回执刷新恢复、首条消息未知回执刷新后不重发、空对话不发消息、首条消息回执无法持久保存时阻止创建；无页面异常，没有真实模型调用。
- `node --check public/inbox.js`、`node --check tools/browser-inbox-check.mjs` 和 `git diff --check` 通过。
- `pnpm check:mobile-parity` 通过；Android acceptance/debug 与 androidTest APK 构建成功并安装到 API 35 模拟器。
- 隔离联验 `apps/web/tools/my-host-interop.mjs` 通过：Android 先发 `android-first`，Edge 读到同一 Host/thread/turn；第二个浏览器没有授权；Edge 的 `web-next` 故意丢失响应后只用原消息号恢复；Android 再读到同一轮；撤权后网页返回 403。运行使用本地合成模型和两枚临时设备票，没有真实账号、真实桌面模型或公网桥。
- 上述联验不是 My Host 生产联调、茄子域名验收、Android 真机验收或正式发布验收。

## 验收状态

| 验收层 | 状态 |
| --- | --- |
| 网页现有代码与浏览器流程 | 通过；117 项单测和 21 项 Edge 回归 |
| 适配器隔离联验 | 通过；同一 Host/thread、一次提交、原号恢复、撤权拒绝 |
| Phone 侧 bridge 契约与网页授权入口 | 通过源码测试；配对/改名/撤权及白名单拒绝均有自动化覆盖，未接真实 Host |
| My Host 账号、每端电脑授权与撤权 | 未完成；缺真实个人接口 |
| Android 构建与模拟器探针 | 通过；不等于实体手机 |
| Android 实体设备、茄子 HTTPS 出站桥、生产域名 | 未验收 |
| 正式域名、生产服务和端到端使用 | 未切换、未验收 |

## 后续执行顺序

1. My Host 增加个人账号 + 浏览器/Android 客户端授权记录，至少包含 owner/account、client public key/session、完整 RuntimeTarget、grantId、expiry 和 revoke，并按 `docs/integrations/my-host-phone-bridge-v1.md` 提供 `/v1/phone/*` 路由。
2. My Host 实现电脑主动连接茄子 HTTPS 的业务桥，按授权绑定转发 workspace/history/events/replies/status/desktop creation，并保留原操作号。
3. 在部署配置中填入 `myHostBridge`，接入真实账号、逐端配对和撤权；联验通过前继续保留旧网页连接入口。
4. 用真实测试账号、真实电脑 Host、Android 实体机和 `codex.qieziai.vip` 做同一 Host/thread 的双向接力、断线恢复、撤权和覆盖升级验收。
