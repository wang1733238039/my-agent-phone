# My Agent Phone Android

开发包为 `com.codexmobile.personal.debug`，独立验收包为 `com.codexmobile.personal.acceptance`，应用显示名为“My Agent Phone”。包含连续语音入口，见[使用与验收状态](../../docs/personal-voice-call.md)。下文上游旧包名和历史验收记录属于上游。

## 当前 Android 构建

My Agent Phone `0.2.1-dev` debug APK 已在本机成功构建，并在 API 35 Android
模拟器安装、启动。APK 输出到忽略的 `.build/native/android/outputs/versioned/`。该包使用
与旧 Agent Hub DEV 一致的本机 debug 签名和 `com.codexmobile.personal.debug` 身份，
仅作为开发安装包，不是商店签名版。

兼容旧 Agent Hub 身份的更新包为 `com.easyai.agenthub.android.debug`、`0.1.5-dev`
（versionCode 1005）。统一仓库内的版本用于让旧安装从 My Agent Phone 更新源继续升级；
它保留旧包名和签名，并修复更新器按 Release 返回顺序过早停止扫描的问题。

Gradle 入口支持在忽略的 `.local/mobile-toolchain.json` 中指定 `gradleUserHome`；
SDK、Gradle 缓存和签名均留在仓库外。当前 Android 启动图标使用 `my_agent_phone.xml`，
对应网页 `icon.svg`；保留原包名和签名配置。My Host 直连页面采用「添加电脑 → 输入局域网
HTTPS 地址及电脑确认后的配对码 → 验证配对码」。旧 Bridge 表单仅在调试版中提供。
当前测试结果与限制见[专项验收](../../docs/acceptance/my-host-phone-completion-audit.md)。

## 上游工程说明

### 原 Agent Hub DEV 的兼容更新

个人仓库可显式启用 `-PagentHubLegacyUpdate=true`，为已有
`com.easyai.agenthub.android.debug` 安装制作覆盖更新，版本为 `0.1.5-dev`
（versionCode 1005）。使用本机原有 debug 签名；不同签名无法覆盖，不要卸载或清除数据。
个人默认包名、版本和 release 签名配置保持原设置。

```sh
pnpm exec node scripts/mobile/gradle.mjs :android:testDebugUnitTest :android:assembleDebug -PagentHubLegacyUpdate=true
```

兼容输出位于 `.build/native/android-agenthub-legacy/outputs/apk/debug/`，不覆盖
个人包或原来源目录。该配置禁止混用 acceptance，且不生成 release 变体。
兼容包的 GitHub Release 正文必须声明
`codex-mobile-application-id: com.easyai.agenthub.android.debug`；每个 Release
只附该身份的 APK。更新器拒绝身份不匹配的声明，兼容包也拒绝没有身份声明的旧个人发布。
Android 系统安装器最终校验包名与签名；此配置不迁移其他 App 的数据。

原生 Kotlin / Jetpack Compose 工程，Android 8.0 / API 26 起，compile / target API 37。A1–A4 及 UM01–UM05 已有实现与历史适用验收；EasyWork A5 整体尚未封存，后续 iOS 优化尚未全部同步，系统能力与 Android 通知的完整门槛未关闭。当前以 [2026-10-22 后续计划](../../docs/plans/android-alignment-20261022.md)及逐项矩阵为准；Task Hub 业务项目/任务暂缓，A6 保持暂停。更换后的真机仅完成开发环境核验，未执行产品功能验收。

开发包为 `com.easyai.agenthub.android.debug`，发布包为 `com.easyai.agenthub.android`。两者安装身份分离；发布签名尚未配置。品牌图标直接复用现有 iOS PNG；后续产品图标采用语义相同的自有矢量，平台系统控件差异单列。

安卓版本号统一维护在 `version.properties`。每次交付新安装包时递增 `versionName` 的补丁号，例如 `0.1.1` 到 `0.1.2`；`versionCode` 会按 `MAJOR * 1,000,000 + MINOR * 1,000 + PATCH` 自动生成。`pnpm build:android` 会构建开发包，并额外生成带版本名和内部编号的 APK，位于 `.build/native/android/outputs/versioned/`。同一台电脑生成的 debug 包可覆盖更新此前同包名、同签名的 debug 包，Android 会保留应用数据；发布包与 debug 包身份不同，发布签名仍需单独配置。

开发验收使用 `-PagentHubAcceptance=true` 构建，debug 源码保持相同，安装身份为 `com.easyai.agenthub.android.acceptance`，测试包自动追加 `.test`。该包与 DEV/正式版的数据目录、UID 及 Keystore 隔离，不复制真实连接或凭据。脚本必须核对 APK 的实际 application ID 和 runner，旧脚本硬编码的 `.debug` 不能直接用于此包。

```sh
pnpm exec node scripts/mobile/gradle.mjs :android:assembleDebug :android:assembleDebugAndroidTest -PagentHubAcceptance=true
```

阶段进度及门槛见[分步台账](../../docs/plans/android-alignment-20261022/progress.md)。

使用 JDK 17、Android SDK 和根 Gradle Wrapper，Node 工作空间仍只使用 pnpm。

```sh
pnpm build:android
ANDROID_SERIAL=<dedicated-emulator> MOBILE_PHASE=A1 pnpm test:android
```

在 API 35 专用 SDK 模拟器运行 A1，覆盖 My Host 一次性配对页、地址切换清码与授权边界提示。随后在仓库根目录设置相同的 `ANDROID_SERIAL`，运行 `node apps/web/tools/my-host-grant-interop.mjs <My-Host-源码目录> --android` 可单独检查配对、加密存储恢复、发送和原号查单。需要本机 OpenSSL（可设置 `OPENSSL_BIN`）及专用模拟器。验收范围、结果与原始报告见[专项验收](../../docs/acceptance/my-host-phone-completion-audit.md)。

同日 Android Phone grant 多电脑回归通过：每台电脑的授权独立保存并恢复各自 Host 地址和证书凭据；新增授权不会因最后配对电脑的 owner/client 筛选而隐藏此前授权。失败的授权轮换会保留旧 grant。此项由 JVM 测试验证，尚未在真实 Host 或手机上验收。

## 应用内升级

正式包可以在“设置 → 关于 → 检查更新”中读取本仓库的 GitHub Releases。发现
新版本后，应用会先下载到私有缓存，再交给 Android 系统安装器确认；Android
不允许普通应用静默覆盖自身，因此首次安装未知来源权限仍需由用户确认。

更新包必须保持同一个 `applicationId` 和签名，并递增 `versionCode`。当前个人预览
包仍是开发签名，不能把不同机器生成的 debug APK 互相覆盖安装。准备长期分发前，
应在本机私有目录生成固定 release keystore，通过未提交的 Gradle signing
properties 构建并上传 APK 到 GitHub Release；私钥、密码和本机路径不能提交到
仓库。Release 正文可选写入
`codex-mobile-version-code: <number>`，用于同一语义版本的补丁更新。

测试入口要求明确的 `emulator-` 序列号，仅对该模拟器安装 APK 和仪器测试 APK。不会向其他已连接手机安装。日志、原生截图、API／ABI／APK 摘要保存在忽略的 `.local/mobile-acceptance`。

`scripts/mobile/gradle.mjs` 支持 `JAVA_HOME`、`ANDROID_HOME` / `ANDROID_SDK_ROOT`、`KOTLIN_NATIVE_HOME`，也可读取忽略的 `.local/mobile-toolchain.json`，其中仅保存本机工具路径。依赖缓存在独立工作树的 `.local/gradle-home`。不要提交 SDK 路径、签名秘密或其他本机配置。
