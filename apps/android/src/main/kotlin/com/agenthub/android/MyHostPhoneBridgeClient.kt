package com.agenthub.android

import com.agenthub.core.TargetScope
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal open class MyHostPhoneHttpError(val status: Int, message: String) : Exception(message)
internal class MyHostPhoneUnavailableError(status: Int) :
    MyHostPhoneHttpError(status, "My Host 手机授权接口尚未上线")

/**
 * Narrow transport seam for the My Host phone bridge.
 *
 * The Android UI and session code can use this seam without knowing whether the
 * bridge is reached through the public service, a LAN relay, or a test server.
 * The transport never receives a Host device token; it only carries the
 * bridge access token supplied by the owning account/session layer.
 */
internal interface MyHostPhoneBridgeTransport {
    suspend fun request(
        method: String,
        path: String,
        query: Map<String, String> = emptyMap(),
        body: JSONObject? = null,
    ): JSONObject
}

internal class MyHostPhoneBridgeClient(
    internal val identity: MyHostPhoneContract.Identity,
    private val transport: MyHostPhoneBridgeTransport,
) {
    suspend fun authorizations(now: Long = System.currentTimeMillis()): List<MyHostPhoneContract.Grant> {
        val result = transport.request(
            "GET",
            "/v1/phone/authorizations",
            query = mapOf("ownerId" to identity.ownerId, "clientId" to identity.clientId),
        )
        require(result.optInt("version", -1) == MyHostPhoneContract.VERSION) { "My Host 授权列表版本不兼容" }
        val rows = result.optJSONArray("bindings") ?: JSONArray()
        return (0 until rows.length()).map { index ->
            MyHostPhoneContract.binding(rows.getJSONObject(index), identity, now)
        }
    }

    suspend fun pair(code: String, name: String): MyHostPhoneContract.Grant {
        val result = transport.request(
            "POST",
            "/v1/phone/pairing/claim",
            body = MyHostPhoneContract.pairingBody(identity, code, name),
        )
        return MyHostPhoneContract.binding(
            result.getJSONObject("binding"),
            identity,
        )
    }

    suspend fun rename(grant: MyHostPhoneContract.Grant, name: String) {
        MyHostPhoneContract.requireActive(grant)
        require(name.trim().isNotEmpty() && name.trim().length <= 80) { "电脑名称无效" }
        transport.request(
            "PATCH",
            "/v1/phone/authorizations/${segment(grant.grantId)}",
            body = JSONObject()
                .put("ownerId", identity.ownerId)
                .put("clientId", identity.clientId)
                .put("name", name.trim()),
        )
    }

    suspend fun revoke(grant: MyHostPhoneContract.Grant) {
        MyHostPhoneContract.requireActive(grant)
        transport.request(
            "DELETE",
            "/v1/phone/authorizations/${segment(grant.grantId)}",
            body = JSONObject()
                .put("ownerId", identity.ownerId)
                .put("clientId", identity.clientId),
        )
    }

    /**
     * Forward one allowlisted Host call while retaining the complete target.
     * Callers must pass the original thread and operation IDs in query/body;
     * this method never invents or retries them.
     */
    suspend fun rpc(
        grant: MyHostPhoneContract.Grant,
        path: String,
        query: JSONObject = JSONObject(),
        body: JSONObject? = null,
    ): JSONObject {
        val rpc = MyHostPhoneContract.rpc(grant, path, query, body)
        val response = transport.request(
            "POST",
            "/v1/phone/grants/${segment(grant.grantId)}/request",
            body = MyHostPhoneContract.rpcBody(rpc),
        )
        return response.optJSONObject("result") ?: response
    }

    suspend fun receipt(
        grant: MyHostPhoneContract.Grant,
        threadId: String,
        operationId: String,
    ): JSONObject {
        val response = rpc(
            grant,
            "/v1/replies/status",
            JSONObject()
                .put("hostId", grant.target.hostId)
                .put("threadId", threadId)
                .put("id", operationId)
                .put("target", targetBody(grant.target)),
        )
        return MyHostPhoneContract.requireReceipt(response, grant, threadId, operationId)
    }

    private fun targetBody(target: TargetScope): JSONObject = JSONObject()
        .put("agentId", target.agentId)
        .put("hostId", target.hostId)
        .put("workspaceId", target.workspaceId)
        .put("runtimeId", target.runtimeId)
        .apply {
            if (target.accountAuthority != null || target.accountSubject != null) {
                put(
                    "account",
                    JSONObject()
                        .put("authority", target.accountAuthority ?: JSONObject.NULL)
                        .put("subject", target.accountSubject ?: JSONObject.NULL),
                )
            }
        }

    private fun segment(value: String): String =
        java.net.URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
}

/**
 * Production Android transport for the bridge contract.
 *
 * HTTPS is mandatory; loopback HTTP is permitted only for local acceptance
 * fixtures. Redirects and automatic retries are disabled so an uncertain write
 * remains uncertain and can be checked with its original operation ID.
 */
internal class OkHttpMyHostPhoneBridgeTransport(
    baseUrl: String,
    private val bridgeToken: String,
    private val client: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(30, TimeUnit.SECONDS)
        .build(),
) : MyHostPhoneBridgeTransport {
    private val origin = normalizeOrigin(baseUrl)

    init {
        require(bridgeToken.isNotBlank() && bridgeToken.none { it == '\r' || it == '\n' }) {
            "缺少 My Host bridge 凭据"
        }
    }

    override suspend fun request(
        method: String,
        path: String,
        query: Map<String, String>,
        body: JSONObject?,
    ): JSONObject = suspendCancellableCoroutine { continuation ->
        require(method in setOf("GET", "POST", "PATCH", "DELETE"))
        require(path.startsWith("/") && path.indexOf('?') < 0 && path.indexOf('#') < 0)
        val url = (origin + path).toHttpUrl().newBuilder().apply {
            query.toSortedMap().forEach { (key, value) ->
                require(key.isNotBlank() && value.length <= 4096)
                addQueryParameter(key, value)
            }
        }.build()
        val requestBuilder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $bridgeToken")
        val requestBody = body?.toString()?.toRequestBody("application/json; charset=utf-8".toMediaType())
        requestBuilder.method(method, requestBody)
        val call = client.newCall(requestBuilder.build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (continuation.isActive) continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    response.use {
                        if (!continuation.isActive) return
                        val responseBody = response.body
                        val wire = responseBody.byteStream().use {
                            NativeWireReader.read(it, MAX_RESPONSE_BYTES) { continuation.isActive }
                        }
                        if (!response.isSuccessful) {
                            if (response.code == 404 || response.code == 501) {
                                throw MyHostPhoneUnavailableError(response.code)
                            }
                            val message = runCatching { JSONObject(wire).optString("error") }
                                .getOrNull()
                                ?.takeIf(String::isNotBlank)
                            throw MyHostPhoneHttpError(
                                response.code,
                                message ?: "My Host bridge 请求失败（${response.code}）",
                            )
                        }
                        val value = if (wire.isBlank()) JSONObject() else JSONObject(wire)
                        if (continuation.isActive) continuation.resume(value)
                    }
                } catch (failure: Throwable) {
                    if (continuation.isActive) continuation.resumeWithException(failure)
                }
            }
        })
    }

    private companion object {
        const val MAX_RESPONSE_BYTES = 4 * 1024 * 1024

        fun normalizeOrigin(value: String): String {
            val url = runCatching { value.toHttpUrl() }.getOrElse {
                throw IllegalArgumentException("My Host bridge 地址无效", it)
            }
            require(
                url.scheme == "https" ||
                    (url.scheme == "http" && url.host in setOf("127.0.0.1", "localhost", "::1")),
            ) { "My Host bridge 必须使用 HTTPS；本机开发才允许回环 HTTP" }
            require(url.username.isEmpty() && url.password.isEmpty() && url.querySize == 0 && url.fragment == null) {
                "My Host bridge 地址不能包含凭据、查询参数或片段"
            }
            require(url.encodedPath == "/" || url.encodedPath.isEmpty()) {
                "My Host bridge 地址不能包含路径"
            }
            return url.newBuilder().encodedPath("/").build().toString().trimEnd('/')
        }
    }
}
