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

/**
 * My Host uses a separate account/bridge configuration and then requires a
 * fresh pairing-code confirmation for each Android installation.
 *
 * The page deliberately does not claim that account login grants computer
 * access. It only saves the bridge configuration locally and calls the Phone
 * authorization endpoints when the Host implements them.
 */
@Composable
internal fun MyHostPhoneConnectionPage(
    session: MobileSession,
    editing: MobileClient?,
    saved: () -> Unit,
) {
    val current = session.myHostConfig()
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
        GroupTitle("My Host")
        Text(
            "My Host 个人登录接口、Android 局域网直连和茄子公网业务桥尚未上线。下面是 Phone 侧接口联调入口，不是正式账号登录或可用配对流程；账号登录也不会自动获得电脑权限。",
            Modifier.padding(horizontal = 32.dp, vertical = 10.dp),
            fontSize = 14.sp,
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
            NativeFormField(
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
        Text(
            "每个 Android 安装使用独立 clientId；已配对的电脑仍可在网页和 App 中分别再次验证。",
            Modifier.padding(horizontal = 32.dp, vertical = 10.dp),
            fontSize = 12.sp,
            color = colors.onSurfaceVariant,
        )

        if (editing != null && editing.mode == "my-host-phone") {
            GroupTitle("当前授权")
            GroupCard {
                TextButton(
                    onClick = {
                        run {
                            session.renameMyHostPhone(editing, name)
                            grants = session.myHostGrantSnapshot()
                            status = "电脑名称已更新"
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
                            status = "本机授权已撤销"
                            saved()
                        }
                    },
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth().testTag("my-host-revoke"),
                ) { Text("撤销此电脑授权", color = colors.error) }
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
                            "${grant.target.hostId} · ${if (grant.online) "在线" else "离线"}",
                            fontSize = 12.sp,
                            color = colors.onSurfaceVariant,
                        )
                    }
                    HorizontalDivider(Modifier.padding(start = 16.dp), color = colors.onSurface.copy(alpha = .08f))
                }
            }
            TextButton(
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
