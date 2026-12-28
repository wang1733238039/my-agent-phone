package com.agenthub.android

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class MyHostPhoneContractTest {
    private val identity = MyHostPhoneContract.Identity("owner-1", "client-android-1", "public-key")
    private val target = JSONObject()
        .put("agentId", "codex")
        .put("hostId", "host-1")
        .put("workspaceId", "workspace-1")
        .put("runtimeId", "desktop-runtime")

    private fun grant(now: Long = System.currentTimeMillis()) = MyHostPhoneContract.binding(
        JSONObject()
            .put("ownerId", identity.ownerId)
            .put("clientId", identity.clientId)
            .put("grantId", "grant-1")
            .put("name", "我的电脑")
            .put("authorized", true)
            .put("expiresAt", now + 600_000L)
            .put("online", true)
            .put("canControl", true)
            .put("target", target)
            .put("capabilities", org.json.JSONArray(listOf("reply", "events"))),
        identity,
        now,
    )

    @Test fun pairingIsAndroidScopedAndNeverDropsTheClientIdentity() {
        val body = MyHostPhoneContract.pairingBody(identity, " PAIR-123 ", " 我的电脑 ")
        assertEquals(1, body.getInt("version"))
        assertEquals("android", body.getString("platform"))
        assertEquals(identity.ownerId, body.getString("ownerId"))
        assertEquals(identity.clientId, body.getString("clientId"))
        assertEquals(identity.publicKey, body.getString("publicKey"))
        assertEquals("PAIR-123", body.getString("code"))
        assertEquals("我的电脑", body.getString("name"))
    }

    @Test fun bindingAndRpcRetainTheFullTarget() {
        val grant = grant()
        val rpc = MyHostPhoneContract.rpc(
            grant,
            "/v1/replies",
            JSONObject().put("threadId", "thread-1"),
            JSONObject().put("hostId", "host-1").put("threadId", "thread-1").put("clientMessageId", "op-1"),
        )
        val wire = MyHostPhoneContract.rpcBody(rpc)
        assertEquals("host-1", wire.getJSONObject("target").getString("hostId"))
        assertEquals("thread-1", wire.getJSONObject("query").getString("threadId"))
        assertEquals("op-1", wire.getJSONObject("body").getString("clientMessageId"))
    }

    @Test fun arbitraryRoutesAndForeignReceiptsAreRejected() {
        val grant = grant()
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneContract.rpc(grant, "/v1/arbitrary")
        }
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneContract.rpc(grant, "/v1/replies?hostId=other")
        }
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneContract.requireReceipt(
                JSONObject()
                    .put("hostId", "other")
                    .put("threadId", "thread-1")
                    .put("clientMessageId", "op-1")
                    .put("state", "accepted"),
                grant,
                "thread-1",
                "op-1",
            )
        }
    }

    @Test fun expiredBindingsAndIncompleteTargetsAreRejected() {
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneContract.rpc(grant().copy(expiresAt = System.currentTimeMillis() - 1L), "/v1/workspace")
        }
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneContract.binding(
                JSONObject()
                    .put("ownerId", identity.ownerId)
                    .put("clientId", identity.clientId)
                    .put("grantId", "grant-1")
                    .put("name", "电脑")
                    .put("authorized", true)
                    .put("expiresAt", System.currentTimeMillis() + 600_000L)
                    .put("target", JSONObject(target.toString()).apply { remove("workspaceId") }),
                identity,
                System.currentTimeMillis(),
            )
        }
    }

    @Test fun statusLookupAcceptsTheHostV2EnvelopeAndChecksNestedReceipt() {
        val grant = grant()
        val value = JSONObject()
            .put("version", 2)
            .put("hostId", grant.target.hostId)
            .put("threadId", "thread-1")
            .put("clientMessageId", "op-1")
            .put("status", "accepted")
            .put("target", target)
            .put(
                "receipt",
                JSONObject()
                    .put("hostId", grant.target.hostId)
                    .put("threadId", "thread-1")
                    .put("clientMessageId", "op-1")
                    .put("state", "queued"),
            )
        assertEquals("accepted", MyHostPhoneContract.requireReceipt(value, grant, "thread-1", "op-1").getString("status"))
    }

    @Test fun bridgeClientKeepsGrantIdentityAndOriginalOperationNumbers() = runBlocking {
        val transport = FakeTransport()
        transport.responses["/v1/phone/authorizations"] = JSONObject()
            .put("version", 1)
            .put(
                "bindings",
                org.json.JSONArray().put(
                    JSONObject()
                        .put("ownerId", identity.ownerId)
                        .put("clientId", identity.clientId)
                        .put("grantId", "grant-1")
                        .put("name", "我的电脑")
                        .put("authorized", true)
                        .put("expiresAt", System.currentTimeMillis() + 600_000L)
                        .put("target", target),
                ),
            )
        transport.responses["/v1/phone/grants/grant-1/request"] = JSONObject()
            .put(
                "result",
                JSONObject()
                    .put("version", 2)
                    .put("hostId", "host-1")
                    .put("threadId", "thread-1")
                    .put("clientMessageId", "op-1")
                    .put("status", "accepted")
                    .put("target", target)
                    .put(
                        "receipt",
                        JSONObject()
                            .put("hostId", "host-1")
                            .put("threadId", "thread-1")
                            .put("clientMessageId", "op-1")
                            .put("state", "accepted"),
                    ),
            )
        val client = MyHostPhoneBridgeClient(identity, transport)
        val grant = client.authorizations().single()
        val receipt = client.receipt(grant, "thread-1", "op-1")
        assertEquals("op-1", receipt.getString("clientMessageId"))
        val call = transport.calls.single { it.path.endsWith("/request") }
        assertEquals("POST", call.method)
        assertEquals("/v1/replies/status", call.body!!.getString("path"))
        assertEquals("host-1", call.body.getJSONObject("target").getString("hostId"))
        assertEquals("op-1", call.body.getJSONObject("query").getString("id"))
    }

    private data class Call(val method: String, val path: String, val body: JSONObject?)

    private class FakeTransport : MyHostPhoneBridgeTransport {
        val calls = mutableListOf<Call>()
        val responses = mutableMapOf<String, JSONObject>()

        override suspend fun request(
            method: String,
            path: String,
            query: Map<String, String>,
            body: JSONObject?,
        ): JSONObject {
            calls += Call(method, path, body)
            return responses[path]?.let { JSONObject(it.toString()) } ?: JSONObject()
        }
    }
}
