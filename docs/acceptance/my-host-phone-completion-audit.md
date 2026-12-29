# My Agent Phone × My Host 验收记录

2026-12-29 · MAP-PHONE-HOST-01。**客户端隔离联调通过；真实用户端到端未通过验收，未发布、未切换茄子服务。**

## 本次实际验证

活动仓基线为 `918eea3`。只在 `projects/my-agent-phone` 开发。My Host「My Agent Phone 整合咨询（My Host 分支，只讨论）」已答复；复核 My Host `main` 从 `415459f` 到 `f7133a2` 的两次更新，均未交付手机接口，`phone-grants.ts`、`docs/phone-grants.md` 仍是未提交文件。未改动 My Host 主仓。实际调用的授权处理文件 SHA-256 为 `ca3bc44d64b8ab2a8a482855d5272c68bcd9e582470adabc9434b3fabed4634c`。

| 检查 | 结果 | 覆盖边界 |
| --- | --- | --- |
| `pnpm test:web` | 130/130，无跳过 | 网页原有功能、账号、授权、身份错配、回执和兼容路径 |
| `pnpm check:web`、`pnpm typecheck`、`pnpm lint` | 通过 | JS 语法、工作区类型任务、静态检查 |
| `pnpm check:mobile-parity` | 通过，76 项定义 | 变更摘要、源码、页面、场景和生成表对应关系，非 76 项产品实测 |
| Android JVM、APK | 44/44，无跳过，debug 和 AndroidTest 构建通过 | Phone 29 项、企业身份 3 项、EasyWork 4 项、更新身份 8 项 |
| Android A1 | API 35 模拟器 6/6 | 首页“添加电脑”默认打开 My Host，手动切换旧 Codex 后能返回；配对页输入联动、切换地址清码、隐藏旧凭据 |
| Android A3 | API 35 模拟器 47/47，含 A1 | 共享回执、连接选择、合成历史、手势和局域网发现；旧协议读取不代表 Phone 授权能读项目 |
| 网页表单 | 本地 DOM 场景通过 | 加载实际 HTML/JS，模拟接口；错误提示、关闭清码、重复点击、配对后不可读取及禁用新建。本次未连上 Edge，未做本版视觉或触屏验收 |
| 网页表单接本机 HTTP | 1/1，模拟 DOM | `a5629fe` 的网页与 My Host `runtime-server` 各启一个真实本机服务。实际 HTML/JS 登录、双击、改名、解绑与退出；电脑未确认 403，确认后单次领取 201，同账号另一次登录不可见、重用同码 409。无项目请求或消息提交 |
| 仅网页联调 | 通过，执行器收到 1 条 | 两个独立 HTTP 登录会话、配对与改名、SQLite 重启恢复、回执查询、撤权、退出 |
| 网页与 Android 联调 | 原生专项 1/1，执行器共收到 2 条 | 同一合成电脑和会话，两端各提交一次。真实 My Host 源码处理授权和查单，执行器为模拟程序 |
| My Host 授权与本机 HTTP 测试 | 11/11，无跳过 | 在 `5773600` 工作树（含 Phone 草稿）将 Host Agent 隔离编译。生成的 16 个 JS 文件分别与实际测试所用文件一致；测试前后核对源码、测试和产物摘要。模拟桌面执行，不代表主线已发布 |
| 网页服务 → My Host `runtime-server` | 1/1，模拟桌面收到 1 次提交 | 两个真实本机 HTTP 服务，临时数据库和模拟桌面。回复丢失返回 202，网页服务重启后用原编号 GET 200 查回原 `turnId`，撤权后 GET 410。仍由网页服务端适配器指定合成会话 |
| 本地全仓 `pnpm check` | Windows 未跑完 | Windows 拒绝 `scripts/file-transfers-smoke.mjs:98` 创建符号链接（`EPERM`），后续串行步骤未执行。未改系统权限或跳过该断言。日志 `.local/phone-check-full.log` |

## 联调证据如何解释

1. 电脑未确认时领取失败。确认后网页先领取，另一登录会话不能复用该码、读取电脑列表中的该设备、查回执或撤权。Android 使用另一枚一次性码，得到独立授权。
2. 网页通过真实本地 HTTP 账号和设备接口配对。缺少授权目录读取时 `/threads` 被拒绝。测试向服务端适配器直接提供合成 `threadId` 验证回复，**没有从网页聊天框发出**。模拟执行器收到后故意丢失响应；Host 返回未知。重建网页服务与 Host 授权存储后，原浏览器会话只用 GET 查回原 `turnId`，没有重复提交。
3. Android 通过专用模拟器和临时 HTTPS 回环读取 `/host`、核对证书、领取授权，重建运行对象和 `MobileSession` 后从本机加密存储恢复电脑列表。检查“已配对 · 暂不可读取”。Android 使用原生适配器提交一次；网页撤权后，其原请求被拒绝，Android 仍可按自己的原编号查回同一 `turnId`。再次领取已用配对码被拒，原授权保留。
4. 安装包清单核对：`My Agent Phone`、`com.codexmobile.personal.debug`、`0.2.1-dev`（2001）、`res/drawable/my_agent_phone.xml`。仅为本次调试包；未验证真实用户覆盖升级、签名发布或实体手机网络。
5. 双端自动测试覆盖 HTTP 202 与正文矛盾、投递检查仍在确认、内外回执 `turnId` 冲突。都不会直接报告成功或自动重复提交。网页及 Android 领取配对码时均不发送电脑管理凭据。
6. A3 初跑发现脚本仍按 44 项计数，实际运行 47 项、通过 36 项。补齐回执和语言字段、滚动到可见控件并接通模拟器虚拟 Wi-Fi 后为 46/47。下拉历史测试改为确认滑动起点和原首条消息位置，重跑完整 47 项通过。未跳过测试，未使用真实桌面历史。兼容旧连接的真机、重启、扫码脚本只更新入口选择，未做实体机验收。

## 本地原始报告

以下路径相对活动仓，均在忽略目录，未提交个人数据。复测命令见[接入说明](../integrations/my-host-phone-bridge-v1.md)。更换输入或安装包后需重新验收。

- A1：`.local/mobile-acceptance/A1/android-emulator-5586-1798532081010/report.json`；源码摘要 `58bb3d38c747e965cebdd7912e424babe2cbd1e22ff7cf15b0e65e570b6b4808`。
- A3：`.local/mobile-acceptance/A3/android-emulator-5586-1798532172093/report.json`，与 A1 的源码、调试包和测试包摘要均一致。合成读取 53 次、发现 20 次，均未发送写入请求。
- debug APK SHA-256：`84164ed31a3a9aacf552b44d9902d676b17b6cfda7c73cff39bc387207b83014`；测试 APK SHA-256：`ff2380c580243181a02fd70828b57dd00ae91b5b812cce15d0f81d8c2da5bb12`。
- 网页：`.local/mobile-acceptance/phone-grant/1798530602617.json`；网页与 Android：`.local/mobile-acceptance/phone-grant/1798532280749.json`。后者已从模拟器读取两个已安装 APK 的摘要，与上述构建文件一致。
- Android 单元测试 XML：`.build/native/android/test-results/testDebugUnitTest/`。网页测试：`.local/map-web-receipts.log`。本地 DOM 辅助验证：`.local/phone-dom/check.mjs`。
- 追加验证：`.local/mobile-acceptance/host-phone-5773600.json`、`.local/mobile-acceptance/web-host-http-b61c6c4.json`。本地 HTTP 补测使用 My Host 原生测试的隔离运行环境和网页联调脚本的浏览器会话断言，将 `exchange` 注入替换为实际回环地址。没有访问个人桌面或茄子服务器。
- 表单记录 `.local/mobile-acceptance/web-form-http-a5629fe.json`：Cookie、对话框与 DOM 环境由测试提供，页面脚本和两个服务执行实际逻辑。

历史参考：[12 月 28 日隔离测试](my-host-phone-integration-20261228.md)使用旧合成通道，不计为本次正式链路验收。

## 剩余验收条件

| 项目 | 缺口与通过标准 |
| --- | --- |
| 账号与授权 | My Host 提供稳定接口、版本及可验证的账号主体绑定。使用真实账号登录网页和 Android，每端分别配对；另一账号、未配对客户端、过期和撤权都要被拒绝 |
| 同一电脑的内容 | My Host 开放授权范围内的项目、历史、事件及创建能力。两端从界面进入同一真实项目和对话，对照桌面核对消息和进度；验证首条消息创建、子对话边界及附件归属 |
| 真实通信 | 电脑主动连接茄子 HTTPS/WSS 业务通道；Android 真机走受信局域网发现与配对。核对断线、恢复和证书变化；不能用管理员凭据或旧设备票代替 |
| 真实执行与更新 | 网页和 Android 轮流发送，在真实桌面核对每条只执行一次，断线查回原回执，撤销一端不影响另一端；再完成公网部署验证、原安装覆盖升级和回滚检查 |

My Host 暂无冻结版本及上述接口交付日期。网页登录只验证本地账号，Android 尚无统一账号登录。不能据当前隔离结果宣布新系统已可日常使用。

GitHub 全仓检查在 `d6cbbf1` 和 `0f125e7` 分别停在 `DesktopSuggestionReadAheadSmoke.swift` 的离开页面取消、调用方取消两个场景。改为等待请求启动和取消回调，保留不重复读取的断言。`b61c6c4` 的 [macOS 检查](https://github.com/wang1733238039/my-agent-phone/actions/runs/52483112605/job/162362378813)已通过该组测试和文件传输测试，之后在附件用例新建的模拟器首次启动时超时。系统数据迁移已耗时超过原 120 秒等待窗口，现仅将新建模拟器启动上限调到 300 秒。iOS 应用保持原状，全仓结果以相应提交的 CI 为准。

`a5629fe` 的 [macOS 复测](https://github.com/wang1733238039/my-agent-phone/actions/runs/52485617284/job/162370726092)已通过模拟器启动，之后在共享模块 `linkDebugFrameworkIosSimulatorArm64` 构建时被 180 秒限制中断，未执行附件断言。脚本改为先构建再启动模拟器，首次构建最多等待 600 秒；原生用例执行时间和断言未改。

`1d1c2ce` 的 [macOS 检查](https://github.com/wang1733238039/my-agent-phone/actions/runs/52490943787/job/162388637064)已执行并通过上述预读、文件传输和原生附件测试。随后旧桌面长对话测试误把上游 100 条批次当成手机的 15 条显示窗口。现保留真实的 15 条分页，沿游标核对两个读取者前后取得的全部 300 条消息 ID 和正文。Windows 测试为临时模拟端点提供专属安装信息，该项已通过（`.local/phone-large-fixed.log`）。另跑 `desktop-ipc-smoke.mjs` 时系统临时目录曾拒绝替换文件，换用独立测试目录后运行至第 2683 行创建符号链接被拒（`EPERM`），未跳过校验。上述历史读取均为合成数据，不属于 My Host Phone 授权读取。

`71697be` 的 [macOS 检查](https://github.com/wang1733238039/my-agent-phone/actions/runs/52495077287/job/162402601779)已通过前述长对话和桌面通信场景。后续 `shared-runtime-smoke.mjs` 在校验项目范围前发现模拟运行时未连接（503，而非预期的 403）。该测试在 Windows 通过，原脚本创建的临时认证文件在 POSIX 下依赖系统默认权限，未明确满足传输要求。现按 `0600` 创建并显式检查连接就绪，保留原有 403 校验；未修改任何生产授权逻辑。独立 iOS 构建因 GitHub 无可用机器而取消。
