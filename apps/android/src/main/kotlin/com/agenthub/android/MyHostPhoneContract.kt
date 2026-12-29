package com.agenthub.android

import com.agenthub.core.CodexHttpContract
import com.agenthub.core.RuntimeIdentity
import com.agenthub.core.TargetScope
import org.json.JSONArray
import org.json.JSONObject

/**
 * My Host phone bridge boundary.
 *
 * This is deliberately transport-neutral: it validates the client/grant/target
 * tuple and the stable operation identity before an HTTP adapter is allowed to
 * send anything. It does not create a login session or invent a Host endpoint.
 */
internal object MyHostPhoneContract {
    const val VERSION = 1

    private val deliveryStates = setOf("started", "submitted", "queued", "steered", "accepted", "completed", "failed")
    private val lookupStates = setOf("accepted", "confirming", "not-accepted", "unavailable")

    private val allowedPaths = setOf(
        "/v1/workspace",
        "/v1/history",
        "/v1/threads/search-history",
        "/v1/threads/next-turn-suggestion",
        "/v1/events",
        "/v1/models",
        "/v1/usage",
        "/v1/replies",
        "/v1/replies/status",
        "/v1/receipts",
        "/v1/stop",
        "/v1/queue/execute",
        "/v1/queue/cancel",
        "/v1/approvals",
        "/v1/threads",
        "/v1/threads/read",
        "/v1/threads/actions",
        "/v1/threads/fork-options",
        "/v1/threads/fork",
        "/v1/workspace-management",
        "/v1/desktop/creation-status",
        "/v1/desktop/creations",
        "/v1/desktop/creation-attachments",
        "/v1/desktop/creations/submit",
        "/v1/desktop/creations/detach",
        "/v1/desktop/creation-receipts",
        "/v1/desktop/open",
        "/v1/desktop/open-status",
        "/v1/connection-routes",
        "/v1/voice/readiness",
        "/v1/voice/transcriptions",
        "/v1/voice/transcriptions/audio",
        "/v1/attachments",
        "/v1/attachments/resolve",
        "/v1/attachments/resolve-link",
        "/v1/file-transfers",
        "/v1/file-transfers/content",
    )

    data class Identity(val ownerId: String, val clientId: String, val publicKey: String? = null)

    data class Grant(
        val ownerId: String,
        val clientId: String,
        val grantId: String,
        val name: String,
        val expiresAt: Long,
        val online: Boolean,
        val canControl: Boolean,
        val target: TargetScope,
        val capabilities: List<String>,
    )

    data class Rpc(
        val path: String,
        val query: JSONObject,
        val body: JSONObject?,
        val target: TargetScope,
    )

    fun pairingBody(identity: Identity, code: String, name: String): JSONObject {
        require(identity.ownerId.isNotBlank() && identity.clientId.isNotBlank()) { "My Host 客户端身份无效" }
        val normalizedCode = code.trim()
        val normalizedName = name.trim()
        require(normalizedCode.isNotEmpty() && normalizedCode.length <= 256) { "电脑配对码无效" }
        require(normalizedName.isNotEmpty() && normalizedName.length <= 80) { "电脑名称无效" }
        return JSONObject()
            .put("version", VERSION)
            .put("ownerId", identity.ownerId)
            .put("clientId", identity.clientId)
            .put("platform", "android")
            .put("code", normalizedCode)
            .put("name", normalizedName)
            .apply { identity.publicKey?.takeIf { it.isNotBlank() }?.let { put("publicKey", it) } }
    }

    fun binding(value: JSONObject, identity: Identity, now: Long = System.currentTimeMillis()): Grant {
        require(value.optString("ownerId") == identity.ownerId) { "My Host 授权账号不匹配" }
        require(value.optString("clientId") == identity.clientId) { "My Host 客户端身份不匹配" }
        require(value.optBoolean("authorized", false)) { "My Host 授权已失效" }
        val grantId = value.optString("grantId")
        val name = value.optString("name").trim()
        val expiresAt = expiry(value)
        require(grantId.isNotBlank() && name.isNotBlank() && expiresAt > now) { "My Host 授权无效或已过期" }
        val target = target(value.optJSONObject("target"))
        require(target.agentId == "codex") { "My Host 只允许 Codex 电脑目标" }
        val capabilities = value.optJSONArray("capabilities")?.let { array ->
            (0 until array.length()).mapNotNull { index -> array.optString(index).takeIf { it.isNotBlank() } }.take(64)
        } ?: emptyList()
        return Grant(
            identity.ownerId,
            identity.clientId,
            grantId,
            name.take(80),
            expiresAt,
            value.optBoolean("online", false),
            value.optBoolean("canControl", false),
            target,
            capabilities,
        )
    }

    fun expiry(value: JSONObject): Long = when (val raw = value.opt("expiresAt")) {
        is Long -> raw
        is Int -> raw.toLong()
        is String -> if (raw.endsWith('Z')) runCatching {
            java.time.Instant.parse(raw).toEpochMilli()
        }.getOrDefault(0L) else 0L
        else -> 0L
    }

    fun rpc(grant: Grant, path: String, query: JSONObject = JSONObject(), body: JSONObject? = null): Rpc {
        requireActive(grant)
        require(path == path.substringBefore('?') && path in allowedPaths) { "My Host 不支持此操作" }
        require(query.length() <= 32) { "My Host 查询参数过多" }
        return Rpc(path.substringBefore('?'), query, body, grant.target)
    }

    fun requireActive(grant: Grant, now: Long = System.currentTimeMillis()) {
        require(grant.expiresAt > now) { "My Host 授权已过期" }
    }

    fun rpcBody(rpc: Rpc): JSONObject = JSONObject()
        .put("path", rpc.path)
        .put("query", rpc.query)
        .put("body", rpc.body ?: JSONObject.NULL)
        .put("target", targetBody(rpc.target))

    fun requireReceipt(value: JSONObject, grant: Grant, threadId: String, operationId: String): JSONObject {
        requireActive(grant)
        require(CodexHttpContract.validate(value.toString(), "replyInspection") == null) {
            "My Host 原操作检查回执格式无效"
        }
        require(value.optString("hostId") == grant.target.hostId) { "My Host 回执电脑身份不匹配" }
        require(value.optString("threadId") == threadId) { "My Host 回执会话身份不匹配" }
        require(value.optString("clientMessageId") == operationId) { "My Host 回执操作号不匹配" }
        require(sameTarget(target(value.getJSONObject("target")), grant.target)) {
            "My Host 回执目标身份不匹配"
        }
        require(value.optString("status") in lookupStates) { "My Host 查单状态无效" }
        value.optJSONObject("capturedTarget")?.let {
            require(sameTarget(target(it), grant.target)) { "My Host 捕获目标身份不匹配" }
        }
        value.optJSONObject("receipt")?.let { receipt ->
            require(receipt.optString("hostId") == grant.target.hostId) { "My Host 回执电脑身份不匹配" }
            require(receipt.optString("threadId") == threadId) { "My Host 回执会话身份不匹配" }
            require(receipt.optString("clientMessageId") == operationId) { "My Host 回执操作号不匹配" }
            require(receipt.optString("state") in deliveryStates) { "My Host 回执状态无效" }
        }
        return value
    }

    fun sameTarget(a: TargetScope, b: TargetScope): Boolean = RuntimeIdentity.matches(a, b)

    private fun target(value: JSONObject?): TargetScope {
        require(value != null) { "My Host 电脑目标缺失" }
        val account = value.optJSONObject("account")
        fun required(key: String): String {
            val result = value.optString(key).trim()
            require(result.isNotEmpty() && result.length <= 256) { "My Host 电脑目标不完整" }
            return result
        }
        return TargetScope(
            required("agentId"),
            account?.optString("authority")?.takeIf { it.isNotBlank() },
            account?.optString("subject")?.takeIf { it.isNotBlank() },
            required("hostId"),
            required("workspaceId"),
            required("runtimeId"),
        )
    }

    private fun targetBody(value: TargetScope): JSONObject = JSONObject()
        .put("agentId", value.agentId)
        .put("hostId", value.hostId)
        .put("workspaceId", value.workspaceId)
        .put("runtimeId", value.runtimeId)
        .apply {
            if (value.accountAuthority != null || value.accountSubject != null) {
                put("account", JSONObject()
                    .put("authority", value.accountAuthority ?: JSONObject.NULL)
                    .put("subject", value.accountSubject ?: JSONObject.NULL))
            }
        }
}
