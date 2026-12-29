package com.agenthub.android

import com.agenthub.core.TargetScope
import org.json.JSONObject
import java.io.IOException

/** Bound by the caller to one verified Host. No Host admin or web bearer. */
internal fun interface MyHostGrantExchange {
    suspend fun exchange(method: String, path: String, query: Map<String, String>, body: JSONObject?, authorization: String?): JSONObject
}

/** Local Phone v1 only provides replies and reconciliation, not a directory. */
internal class MyHostGrantChannel private constructor(
    val grant: MyHostPhoneContract.Grant,
    private val secret: String,
    private val transport: MyHostGrantExchange,
) : MyHostPhoneBridgeTransport {
    private val route = "/v1/phone/grants/${grant.grantId}/request"

    companion object {
        suspend fun claim(
            transport: MyHostGrantExchange,
            expected: TargetScope? = null,
            code: String,
        ): MyHostGrantChannel {
            require(code.isNotBlank() && code.trim().length <= 128) { "电脑配对码无效" }
            val result = transport.exchange("POST", "/v1/phone/pairing/claim", emptyMap(),
                JSONObject().put("code", code.trim()), null)
            val row = result.getJSONObject("grant")
            require(result.opt("version") == 1 && row.opt("platform") == "android" &&
                row.opt("state") == "active" && row.has("revokedAt") && row.isNull("revokedAt")) {
                "请使用电脑上为 Android 确认的有效配对码"
            }
            val identity = MyHostPhoneContract.Identity(row.getString("ownerId"), row.getString("clientId"))
            val secret = result.getString("grantSecret")
            require(identity.ownerId.isNotBlank() && identity.clientId.isNotBlank() &&
                secret.matches(Regex("[A-Za-z0-9_-]{32,128}"))) { "My Host 授权凭据无效" }
            val metadata = JSONObject(row.toString()).put("authorized", true)
                .put("online", false).put("canControl", true).put("capabilities", org.json.JSONArray(listOf("reply")))
            if (metadata.isNull("name")) metadata.put("name", "我的电脑")
            val grant = MyHostPhoneContract.binding(metadata, identity)
            require(grant.grantId.matches(Regex("[A-Za-z0-9_-]{1,128}")) &&
                (expected == null || MyHostPhoneContract.sameTarget(grant.target, expected))) {
                "配对的电脑与所选目标不一致"
            }
            return MyHostGrantChannel(grant, secret, transport)
        }

        internal fun restored(
            grant: MyHostPhoneContract.Grant,
            secret: String,
            transport: MyHostGrantExchange,
        ): MyHostGrantChannel {
            require(secret.matches(Regex("[A-Za-z0-9_-]{32,128}"))) { "My Host 授权凭据无效" }
            MyHostPhoneContract.requireActive(grant)
            return MyHostGrantChannel(grant, secret, transport)
        }
    }

    internal fun secretForPersistence(): String = secret

    override suspend fun request(method: String, path: String, query: Map<String, String>, body: JSONObject?): JSONObject {
        MyHostPhoneContract.requireActive(grant)
        require(method == "POST" && path == route && query.isEmpty() && body != null)
        val scope = requireNotNull(HostReadCodec.target(body.getJSONObject("target")))
        require(MyHostPhoneContract.sameTarget(scope, grant.target)) { "电脑运行目标已变化，请重新配对" }
        val rpc = body.getString("path")
        val lookup = rpc == "/v1/replies/status"
        require(lookup || rpc == "/v1/replies") { "此电脑授权暂不支持该操作" }
        val input = body.getJSONObject(if (lookup) "query" else "body")
        val thread = input.getString("threadId")
        val id = input.getString(if (lookup) "id" else "clientMessageId")
        require(input.getString("hostId") == scope.hostId && thread.isNotBlank() && id.isNotBlank())
        val ids = mapOf("hostId" to scope.hostId, "threadId" to thread, "clientMessageId" to id, "clientOperationId" to id)
        val result = if (lookup) {
            transport.exchange("GET", route, ids, null, "Phone $secret")
        } else {
            val payload = JSONObject(input.toString())
            payload.remove("hostId")
            payload.put("threadId", thread).put("clientMessageId", id)
            val envelope = JSONObject().put("path", rpc).put("target", body.getJSONObject("target"))
                .put("query", JSONObject(ids)).put("body", payload)
            transport.exchange("POST", route, emptyMap(), envelope, "Phone $secret")
        }
        require(result.opt("version") == 1 && result.opt("grantId") == grant.grantId &&
            ids.all { (key, value) -> result.opt(key) == value }) { "My Host 回执目标或操作号不匹配" }
        if (!lookup && (result.opt("state") != "accepted" || result.opt("retry") != false ||
                !result.has("error") || !result.isNull("error")))
            throw IOException("尚未确认电脑是否收到，请核对原消息")
        val inspection = MyHostPhoneContract.requireReceipt(result.getJSONObject("replyInspection"), grant, thread, id)
        if (lookup) return inspection
        val receipt = result.getJSONObject("receipt")
        val delivery = CodexCommandCodec.receipt(receipt)
        require(delivery.hostId == scope.hostId && delivery.threadId == thread && delivery.operationId == id) {
            "My Host 回执目标或操作号不匹配"
        }
        val inspected = inspection.optJSONObject("receipt")
        if (inspection.opt("status") != "accepted" ||
            (inspected != null && !inspected.isNull("turnId") && delivery.turnId != null &&
                inspected.getString("turnId") != delivery.turnId) ||
            (inspected != null && (inspected.opt("state") == "failed") != (receipt.opt("state") == "failed"))
        ) throw IOException("尚未确认电脑是否收到，请核对原消息")
        return receipt
    }
}
