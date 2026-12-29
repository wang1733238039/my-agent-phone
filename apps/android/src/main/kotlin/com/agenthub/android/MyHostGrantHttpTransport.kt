package com.agenthub.android

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal fun verifyMyHostCertificateFingerprint(actual: String, expected: String) {
    val normalizedActual = actual.lowercase()
    val normalizedExpected = expected.lowercase()
    if (!normalizedActual.matches(Regex("[a-f0-9]{64}")) ||
        !normalizedExpected.matches(Regex("[a-f0-9]{64}")) ||
        !MessageDigest.isEqual(
            normalizedActual.toByteArray(Charsets.US_ASCII),
            normalizedExpected.toByteArray(Charsets.US_ASCII),
        )
    ) {
        throw java.security.cert.CertificateException("My Host 电脑证书已变化")
    }
}

/**
 * Local My Host Phone API transport. Claim carries only the one-time code;
 * subsequent calls carry only this installation's Phone grant secret.
 */
internal class OkHttpMyHostGrantExchange(
    baseUrl: String,
    certificateFingerprint: String,
    client: OkHttpClient? = null,
) : MyHostGrantExchange {
    private val origin = normalizeOrigin(baseUrl)
    private val client = client ?: pinnedClient(origin, certificateFingerprint)

    override suspend fun exchange(
        method: String,
        path: String,
        query: Map<String, String>,
        body: JSONObject?,
        authorization: String?,
    ): JSONObject = suspendCancellableCoroutine { continuation ->
        require(method == "GET" || method == "POST")
        require(path == "/v1/phone/pairing/claim" ||
            path.matches(Regex("/v1/phone/grants/[A-Za-z0-9_-]{1,128}/request")))
        if (method == "GET") require(path.contains("/grants/") && body == null)
        if (path == "/v1/phone/pairing/claim") require(method == "POST" && authorization == null && body != null)
        if (path.contains("/grants/")) require(authorization?.startsWith("Phone ") == true)

        val url = (origin + path).toHttpUrl().newBuilder().apply {
            query.toSortedMap().forEach { (key, value) ->
                require(key.isNotBlank() && value.length <= 4096)
                addQueryParameter(key, value)
            }
        }.build()
        val request = Request.Builder().url(url).header("Accept", "application/json").apply {
            authorization?.let {
                require(it.startsWith("Phone ") && it.length <= 160 && it.none { char -> char == '\r' || char == '\n' })
                header("Authorization", it)
            }
            val requestBody = body?.toString()?.toRequestBody("application/json; charset=utf-8".toMediaType())
            method(method, requestBody)
        }.build()
        val call = client.newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (continuation.isActive) continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    response.use {
                        if (!continuation.isActive) return
                        val wire = response.body?.byteStream()?.use { stream ->
                            NativeWireReader.read(stream, MAX_RESPONSE_BYTES) { continuation.isActive }
                        }.orEmpty()
                        if (!response.isSuccessful) {
                            val code = runCatching { JSONObject(wire).optString("error") }.getOrNull()
                            throw phoneHttpError(response.code, code)
                        }
                        // A pending HTTP result cannot be promoted by a stale or
                        // inconsistent JSON body. The caller keeps the original ID.
                        val claim = path == "/v1/phone/pairing/claim"
                        if (response.code != (if (claim) 201 else 200)) {
                            throw IOException(if (claim) "电脑未确认本次配对" else "尚未确认电脑是否收到，请核对原消息")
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

        fun pinnedClient(origin: String, fingerprint: String): OkHttpClient {
            val expected = fingerprint.lowercase()
            require(expected.matches(Regex("[a-f0-9]{64}"))) { "My Host 电脑证书指纹无效" }
            val expectedHost = URI(origin).host
            val trustManager = object : X509TrustManager {
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    throw java.security.cert.CertificateException("不接受客户端证书")
                }

                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    val leaf = chain?.firstOrNull()
                        ?: throw java.security.cert.CertificateException("My Host 未提供电脑证书")
                    leaf.checkValidity()
                    val actual = MessageDigest.getInstance("SHA-256")
                        .digest(leaf.encoded)
                        .joinToString("") { "%02x".format(it.toInt() and 255) }
                    verifyMyHostCertificateFingerprint(actual, expected)
                }
            }
            val sslContext = SSLContext.getInstance("TLS").apply {
                init(null, arrayOf(trustManager), SecureRandom())
            }
            return OkHttpClient.Builder()
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier(HostnameVerifier { host, _ ->
                    host.removeSurrounding("[", "]")
                        .equals(expectedHost.removeSurrounding("[", "]"), ignoreCase = true)
                })
                .followRedirects(false)
                .followSslRedirects(false)
                .retryOnConnectionFailure(false)
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .callTimeout(30, TimeUnit.SECONDS)
                .build()
        }

        fun normalizeOrigin(value: String): String {
            return CodexEndpoints.local(value)
        }
    }
}
