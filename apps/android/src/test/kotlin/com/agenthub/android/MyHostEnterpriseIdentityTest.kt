package com.agenthub.android

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MyHostEnterpriseIdentityTest {
    private val signer = object : MyHostEnterpriseIdentity.Signer {
        override val publicKeyPem = "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----"
        override val transportId = "a".repeat(64)
        override fun signIdentity(message: ByteArray): ByteArray = message
        override fun signTransport(message: ByteArray): ByteArray = message.reversedArray()
    }

    @Test
    fun canonicalEnrollmentMatchesHostArrayShapeAndKeepsIndependentProofs() {
        val enrollment = MyHostEnterpriseIdentity.enrollment(signer, "Phone")
        assertEquals(signer.publicKeyPem, enrollment.getString("publicKey"))
        assertEquals(signer.transportId, enrollment.getString("transportId"))
        assertFalse(enrollment.has("subject"))

        val binding = String(
            MyHostEnterpriseIdentity.bindingMessage(
                "Phone",
                signer.publicKeyPem,
                signer.transportId,
                null,
            ),
            Charsets.UTF_8,
        )
        assertEquals(
            """["myhost.enroll.v1","Phone","${signer.publicKeyPem.replace("\n", "\\n")}","${signer.transportId}",null]""",
            binding,
        )
        assertTrue(enrollment.getString("proof").isNotBlank())
        assertTrue(enrollment.getString("transportProof").isNotBlank())
        assertTrue(enrollment.getString("proof") != enrollment.getString("transportProof"))
    }

    @Test
    fun canonicalRequestMessageUsesTokenAndBodyDigests() {
        val message = String(
            MyHostEnterpriseIdentity.requestMessage(
                token = "token",
                method = "post",
                path = "/v1/identity/me",
                bodyBytes = "{}".toByteArray(),
                time = "1700000000000",
                nonce = "n".repeat(32),
            ),
            Charsets.UTF_8,
        )
        assertEquals(
            """["myhost.request.v1","3c469e9d6c5875d37a43f353d4f88e61fcf812c66eee3457465a40b0da4153e0","POST","/v1/identity/me","44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","1700000000000","${"n".repeat(32)}"]""",
            message,
        )
    }

    @Test
    fun clientStoresSessionSignsBusinessCallsAndKeepsEnterpriseGrantSeparate() = runBlocking {
        val transport = FakeTransport()
        transport.handler = { call ->
            when (call.path) {
                "/v1/auth/trial" -> JSONObject()
                    .put("token", "session-token")
                    .put("expiresAt", "2026-12-30T00:00:00.000Z")
                    .put("userId", "user-1")
                    .put("deviceId", "device-1")
                "/v1/identity/me" -> JSONObject().put("userId", "user-1").put("deviceId", "device-1")
                "/v1/identity/accept" -> JSONObject()
                    .put("grantId", "grant-1")
                    .put("orgId", "org-1")
                    .put("peerDeviceId", "peer-1")
                    .put("projectId", "project-1")
                    .put("threadId", "thread-1")
                else -> JSONObject()
            }
        }
        val client = MyHostEnterpriseIdentity.Client(
            signer = signer,
            transport = transport,
            clockMillis = { 1700000000000L },
            nonce = { "n".repeat(32) },
        )

        val session = client.loginTrial("user", "password", "Phone")
        assertEquals("user-1", session.userId)
        assertEquals("user", transport.calls.first().body!!.getString("username"))
        assertEquals(signer.publicKeyPem, transport.calls.first().body!!.getString("publicKey"))

        val me = client.me()
        assertEquals("user-1", me.getString("userId"))
        val call = transport.calls.last()
        assertEquals("Bearer session-token", call.headers["Authorization"])
        assertEquals("1700000000000", call.headers["x-myhost-time"])
        assertEquals("n".repeat(32), call.headers["x-myhost-nonce"])
        assertEquals(
            MyHostEnterpriseIdentity.base64Url(
                signer.signIdentity(
                    MyHostEnterpriseIdentity.requestMessage(
                        "session-token",
                        "POST",
                        "/v1/identity/me",
                        "{}".toByteArray(),
                        "1700000000000",
                        "n".repeat(32),
                    ),
                ),
            ),
            call.headers["x-myhost-signature"],
        )

        val grant = client.accept("pair-code")
        assertEquals("project-1", grant.projectId)
        val rejected = runCatching { grant.rejectPhoneProjection() }.exceptionOrNull()
        assertTrue(rejected is IllegalStateException)
    }

    private data class Call(
        val method: String,
        val path: String,
        val body: JSONObject?,
        val headers: Map<String, String>,
    )

    private class FakeTransport : MyHostEnterpriseIdentity.Transport {
        val calls = mutableListOf<Call>()
        var handler: ((Call) -> JSONObject)? = null

        override suspend fun request(
            method: String,
            path: String,
            body: JSONObject?,
            headers: Map<String, String>,
        ): JSONObject {
            val call = Call(method, path, body?.let { JSONObject(it.toString()) }, headers)
            calls += call
            return handler?.invoke(call) ?: JSONObject()
        }
    }
}
