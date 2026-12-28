package com.agenthub.android

import org.json.JSONArray
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * My Host enterprise identity transport.
 *
 * This is deliberately separate from MyHostPhoneBridgeClient. Enterprise
 * identity authenticates an Android installation and scopes device-to-device
 * collaboration; its grants are not Codex RuntimeTarget grants and must never
 * be projected into the Phone authorized() list.
 */
internal object MyHostEnterpriseIdentity {
    const val REQUEST_VERSION = "myhost.request.v1"
    const val ENROLLMENT_VERSION = "myhost.enroll.v1"

    data class Session(
        val token: String,
        val expiresAt: String,
        val userId: String,
        val deviceId: String,
    ) {
        init {
            require(token.isNotBlank() && expiresAt.isNotBlank())
            require(userId.isNotBlank() && deviceId.isNotBlank())
        }

        companion object {
            fun decode(value: JSONObject): Session = Session(
                token = value.getString("token"),
                expiresAt = value.getString("expiresAt"),
                userId = value.getString("userId"),
                deviceId = value.getString("deviceId"),
            )
        }
    }

    data class EnterpriseGrant(
        val grantId: String,
        val orgId: String,
        val peerDeviceId: String,
        val projectId: String,
        val threadId: String,
        val taskId: String?,
    ) {
        init {
            require(grantId.isNotBlank() && orgId.isNotBlank() && peerDeviceId.isNotBlank())
            require(projectId.isNotBlank() && threadId.isNotBlank())
        }

        /**
         * Enterprise collaboration scope is intentionally not a Phone grant.
         */
        fun rejectPhoneProjection(): Nothing =
            error("My Host 企业 grant 不能直接转换为 Phone RuntimeTarget 授权")

        companion object {
            fun decode(value: JSONObject): EnterpriseGrant = EnterpriseGrant(
                grantId = value.getString("grantId"),
                orgId = value.getString("orgId"),
                peerDeviceId = value.getString("peerDeviceId"),
                projectId = value.getString("projectId"),
                threadId = value.getString("threadId"),
                taskId = value.optString("taskId").takeIf(String::isNotBlank),
            )
        }
    }

    interface Signer {
        val publicKeyPem: String
        val transportId: String
        fun signIdentity(message: ByteArray): ByteArray
        fun signTransport(message: ByteArray): ByteArray
    }

    interface Transport {
        suspend fun request(
            method: String,
            path: String,
            body: JSONObject?,
            headers: Map<String, String>,
        ): JSONObject
    }

    fun enrollment(signer: Signer, name: String, subject: String? = null): JSONObject {
        require(name.isNotBlank() && name.length <= 80)
        require(signer.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----"))
        require(Regex("^[a-f0-9]{64}$").matches(signer.transportId))
        val message = bindingMessage(name, signer.publicKeyPem, signer.transportId, subject)
        return JSONObject()
            .put("name", name)
            .put("publicKey", signer.publicKeyPem)
            .put("transportId", signer.transportId)
            .put("proof", base64Url(signer.signIdentity(message)))
            .put("transportProof", base64Url(signer.signTransport(message)))
            .apply { if (subject != null) put("subject", subject) }
    }

    fun bindingMessage(name: String, publicKeyPem: String, transportId: String, subject: String?): ByteArray =
        JSONArray()
            .put(ENROLLMENT_VERSION)
            .put(name)
            .put(publicKeyPem)
            .put(transportId)
            .put(subject ?: JSONObject.NULL)
            .toString()
            .toByteArray(StandardCharsets.UTF_8)

    fun requestMessage(
        token: String,
        method: String,
        path: String,
        bodyBytes: ByteArray = ByteArray(0),
        time: String,
        nonce: String,
    ): ByteArray = JSONArray()
        .put(REQUEST_VERSION)
        .put(sha256Hex(token.toByteArray(StandardCharsets.UTF_8)))
        .put(method.uppercase())
        .put(path)
        .put(sha256Hex(bodyBytes))
        .put(time)
        .put(nonce)
        .toString()
        .toByteArray(StandardCharsets.UTF_8)

    fun base64Url(bytes: ByteArray): String =
        java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }

    class Client(
        private val signer: Signer,
        private val transport: Transport,
        private val clockMillis: () -> Long = { System.currentTimeMillis() },
        private val nonce: () -> String = {
            ByteArray(24).also { SecureRandom().nextBytes(it) }.let(::base64Url)
        },
    ) {
        @Volatile
        var session: Session? = null
            private set

        suspend fun loginTrial(username: String, password: String, name: String): Session =
            login("/v1/auth/trial", JSONObject()
                .put("username", username)
                .put("password", password)
                .also { merge(it, enrollment(signer, name)) })

        suspend fun loginDevelopment(subject: String, name: String): Session =
            login("/v1/auth/dev", enrollment(signer, name, subject).put("subject", subject))

        suspend fun exchange(pollToken: String, code: String): Session =
            login("/v1/auth/exchange", JSONObject().put("pollToken", pollToken).put("code", code))

        suspend fun me(): JSONObject = authenticated("/v1/identity/me", JSONObject())

        suspend fun createOrganization(name: String): JSONObject =
            authenticated("/v1/identity/create", JSONObject().put("name", name))

        suspend fun invite(orgId: String): JSONObject =
            authenticated("/v1/identity/invite", JSONObject().put("orgId", orgId))

        suspend fun join(code: String): JSONObject =
            authenticated("/v1/identity/join", JSONObject().put("code", code))

        suspend fun pair(orgId: String, projectId: String, threadId: String, taskId: String? = null): JSONObject =
            authenticated("/v1/identity/pair", JSONObject()
                .put("orgId", orgId)
                .put("projectId", projectId)
                .put("threadId", threadId)
                .apply { if (taskId != null) put("taskId", taskId) })

        suspend fun accept(code: String): EnterpriseGrant =
            EnterpriseGrant.decode(authenticated("/v1/identity/accept", JSONObject().put("code", code)))

        suspend fun peers(orgId: String): JSONObject =
            authenticated("/v1/identity/peers", JSONObject().put("orgId", orgId))

        suspend fun unpair(orgId: String, grantId: String): JSONObject =
            authenticated("/v1/identity/unpair", JSONObject().put("orgId", orgId).put("grantId", grantId))

        suspend fun revokeDevice(orgId: String, deviceId: String): JSONObject =
            authenticated("/v1/identity/revoke-device", JSONObject().put("orgId", orgId).put("deviceId", deviceId))

        suspend fun revokeMember(orgId: String, userId: String): JSONObject =
            authenticated("/v1/identity/revoke-member", JSONObject().put("orgId", orgId).put("userId", userId))

        suspend fun logout(): JSONObject {
            val result = authenticated("/v1/identity/logout", JSONObject())
            session = null
            return result
        }

        private suspend fun login(path: String, body: JSONObject): Session {
            val result = transport.request("POST", path, body, emptyMap())
            val next = Session.decode(result)
            session = next
            return next
        }

        private suspend fun authenticated(path: String, body: JSONObject): JSONObject {
            val current = checkNotNull(session) { "My Host 企业会话不存在" }
            val wire = body.toString().toByteArray(StandardCharsets.UTF_8)
            val time = clockMillis().toString()
            val requestNonce = nonce()
            require(Regex("^[A-Za-z0-9_-]{32}$").matches(requestNonce))
            val signature = base64Url(
                signer.signIdentity(requestMessage(current.token, "POST", path, wire, time, requestNonce)),
            )
            return transport.request(
                "POST",
                path,
                body,
                mapOf(
                    "Authorization" to "Bearer ${current.token}",
                    "x-myhost-time" to time,
                    "x-myhost-nonce" to requestNonce,
                    "x-myhost-signature" to signature,
                ),
            )
        }

        private fun merge(target: JSONObject, source: JSONObject) {
            source.keys().forEach { key -> target.put(key, source.get(key)) }
        }
    }
}
