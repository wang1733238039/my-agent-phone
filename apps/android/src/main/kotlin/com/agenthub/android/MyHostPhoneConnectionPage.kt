package com.agenthub.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

/** The local Phone grant is installation-specific. The legacy bridge is for debug builds. */
@Composable
internal fun MyHostPhoneConnectionPage(
    session: MobileSession,
    editing: MobileClient?,
    saved: () -> Unit,
) {
    val current = session.myHostConfig()
    val legacy = !current?.bridgeToken.isNullOrBlank()
    val editingDirect = editing?.mode == "my-host-phone" && !legacy
    var directUrl by remember(editing?.id) { mutableStateOf(if (editingDirect) editing?.endpoint.orEmpty() else "") }
    var directCode by remember { mutableStateOf("") }
    var ownerId by remember(current?.ownerId) { mutableStateOf(current?.ownerId.orEmpty()) }
    var bridgeUrl by remember(current?.bridgeUrl) { mutableStateOf(current?.bridgeUrl.orEmpty()) }
    var bridgeToken by remember { mutableStateOf("") }
    var name by remember(editing?.id) { mutableStateOf(editing?.name ?: "") }
    var pairingCode by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var status by remember { mutableStateOf<String?>(null) }
    var grants by remember { mutableStateOf(session.myHostGrantSnapshot()) }
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val colors = MaterialTheme.colorScheme

    fun run(action: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        status = null
        focus.clearFocus()
        keyboard?.hide()
        scope.launch {
            try {
                action()
            } catch (cancel: kotlinx.coroutines.CancellationException) {
                throw cancel
            } catch (failure: Exception) {
                error = failure.message ?: "My Host 操作失败"
            } finally {
                busy = false
            }
        }
    }

    Column(
        Modifier
            .fillMaxWidth()
            .testTag("my-host-phone-page"),
    ) {
        GroupTitle("局域网配对")
        Text(
            "账号登录和电脑授权分开。请在电脑上为 Android 确认一次性配对码，即使网页已配对，这里也要重新验证。",
            Modifier.padding(horizontal = 32.dp, vertical = 10.dp),
            fontSize = 14.sp,
            color = colors.onSurfaceVariant,
        )
        GroupCard {
            NativeFormField(
                directUrl,
                { if (it != directUrl) directCode = ""; directUrl = it },
                "My Host 局域网 HTTPS 地址",
                "my-host-phone-direct-url",
                !busy,
                KeyboardType.Uri,
            )
            NativeFormField(
                directCode,
                { directCode = it.take(128) },
                "电脑确认后的配对码",
                "my-host-phone-direct-code",
                !busy,
                KeyboardType.Ascii,
            )
            TextButton(
                onClick = {
                    run {
                        session.pairMyHostPhoneDirect(directUrl, directCode)
                        grants = session.myHostGrantSnapshot()
                        directCode = ""
                        status = "这部手机已配对"
                        saved()
                    }
                },
                enabled = !busy && directUrl.isNotBlank() && directCode.isNotBlank(),
                modifier = Modifier.fillMaxWidth().testTag("my-host-phone-direct-pair"),
            ) {
                Text(if (busy) "正在验证…" else "验证配对码")
            }
        }
        Text(
            "目前可测试配对，暂时无法读取电脑上的项目和对话。",
            Modifier.padding(horizontal = 32.dp, vertical = 10.dp),
            fontSize = 12.sp,
            color = colors.onSurfaceVariant,
        )

        if (BuildConfig.DEBUG && (legacy || grants.isEmpty())) {
            var showLegacy by remember { mutableStateOf(legacy) }
            TextButton(onClick = { showLegacy = !showLegacy }, enabled = !busy) {
                Text(if (showLegacy) "收起旧版连接设置" else "旧版连接设置（仅调试）")
            }
            if (showLegacy) {
                GroupTitle("兼容 Bridge 联调")
                Text(
                    "下面的旧 Bridge 表单只用于尚未提供 Phone grant 的服务端；它不会替代上面的电脑确认配对。",
                    Modifier.padding(horizontal = 32.dp, vertical = 4.dp),
                    fontSize = 12.sp,
                    color = colors.onSurfaceVariant,
                )
                GroupCard {
                    NativeFormField(ownerId, { ownerId = it }, "联调 owner ID", "my-host-owner-id", !busy)
                    NativeFormField(bridgeUrl, { bridgeUrl = it }, "联调 Bridge HTTPS 地址", "my-host-bridge-url", !busy, KeyboardType.Uri)
                    NativeFormField(bridgeToken, { bridgeToken = it }, "联调访问凭据（已保存时可留空）", "my-host-bridge-token", !busy, KeyboardType.Password)
                }
                Text(
                    if (current == null) "联调配置会保存在本机加密存储中，不会进入会话历史或 Git。" else "已保存本机联调配置；留空凭据会继续使用已保存值。",
                    Modifier.padding(horizontal = 32.dp, vertical = 10.dp),
                    fontSize = 12.sp,
                    color = colors.onSurfaceVariant,
                )

                GroupTitle("电脑配对")
                GroupCard {
                    if (editing == null) NativeFormField(
                        name,
                        { name = it },
                        "电脑名称",
                        "my-host-computer-name",
                        !busy,
                    )
                    NativeFormField(
                        pairingCode,
                        { pairingCode = it },
                        "电脑配对码",
                        "my-host-pairing-code",
                        !busy,
                        KeyboardType.Ascii,
                    )
                    TextButton(
                        onClick = {
                            val token = bridgeToken.ifBlank { current?.bridgeToken.orEmpty() }
                            run {
                                session.pairMyHostPhone(
                                    ownerId = ownerId,
                                    bridgeUrl = bridgeUrl,
                                    bridgeToken = token,
                                    code = pairingCode,
                                    name = name,
                                )
                                grants = session.myHostGrantSnapshot()
                                pairingCode = ""
                                status = "My Host 服务端已确认本机授权"
                                saved()
                            }
                        },
                        enabled = !busy && ownerId.isNotBlank() && bridgeUrl.isNotBlank() && name.isNotBlank() && pairingCode.isNotBlank() &&
                            (bridgeToken.isNotBlank() || current?.bridgeToken?.isNotBlank() == true),
                        modifier = Modifier.fillMaxWidth().testTag("my-host-pair"),
                    ) {
                        Text(if (busy) "正在验证…" else "联调验证配对码")
                    }
                }
            }
        }

        if (editing != null && editing.mode == "my-host-phone") {
            GroupTitle("当前授权")
            GroupCard {
                NativeFormField(name, { name = it }, "电脑名称", "my-host-computer-name", !busy)
                TextButton(
                    onClick = {
                        run {
                            session.renameMyHostPhone(editing, name)
                            grants = session.myHostGrantSnapshot()
                            status = if (editingDirect) "已更新这部手机上显示的名称" else "电脑名称已更新"
                        }
                    },
                    enabled = !busy && name.isNotBlank(),
                    modifier = Modifier.fillMaxWidth().testTag("my-host-rename"),
                ) { Text("保存电脑名称") }
                TextButton(
                    onClick = {
                        run {
                            session.revokeMyHostPhone(editing)
                            grants = session.myHostGrantSnapshot()
                            status = if (editingDirect) "已从这部手机移除" else "本机授权已撤销"
                            saved()
                        }
                    },
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth().testTag("my-host-revoke"),
                ) { Text(if (editingDirect) "从这部手机移除" else "撤销此电脑授权", color = colors.error) }
                if (editingDirect) Text("如需撤销授权，请在电脑上操作。", Modifier.padding(16.dp), color = colors.onSurfaceVariant)
            }
        }

        GroupTitle("本机已保存的电脑授权")
        GroupCard {
            if (grants.isEmpty()) {
                Text("还没有保存的 My Host 电脑授权。", Modifier.padding(16.dp), fontSize = 14.sp, color = colors.onSurfaceVariant)
            } else {
                grants.forEach { grant ->
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
                        Text(grant.name, fontSize = 16.sp)
                        Text(
                            when {
                                grant.expiresAt <= System.currentTimeMillis() -> "授权已过期，请重新配对"
                                !legacy -> "已配对 · 仅此手机"
                                grant.online -> "在线"
                                else -> "离线"
                            },
                            fontSize = 12.sp,
                            color = colors.onSurfaceVariant,
                        )
                    }
                    HorizontalDivider(Modifier.padding(start = 16.dp), color = colors.onSurface.copy(alpha = .08f))
                }
            }
            if (legacy) TextButton(
                onClick = {
                    run {
                        grants = session.refreshMyHostPhoneAuthorizations()
                        status = "已刷新授权列表"
                    }
                },
                enabled = !busy && session.myHostConfigured(),
                modifier = Modifier.fillMaxWidth().testTag("my-host-refresh"),
            ) { Text(if (busy) "正在刷新…" else "刷新授权列表") }
        }

        status?.let { Text(it, Modifier.padding(horizontal = 24.dp, vertical = 8.dp).testTag("my-host-status"), color = Color(0xFF248A3D)) }
        error?.let { Text(it, Modifier.padding(horizontal = 24.dp, vertical = 8.dp).testTag("my-host-error"), color = colors.error) }
        Spacer(Modifier.height(24.dp))
    }
}
