package com.agenthub.android

import com.agenthub.core.TargetScope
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

    @Test fun persistedConfigKeepsTheInstallationIdentityAndDoesNotChangeOnDecode() {
        val config = MyHostPhoneConfig(
            ownerId = "owner-1",
            bridgeUrl = "https://bridge.example",
            bridgeToken = "token-fixture",
            clientId = "android-install-1",
            publicKey = "public-key",
        )
        val decoded = MyHostPhoneConfig.decode(config.json())
        assertEquals(config, decoded)
        assertEquals(config.ownerId, decoded.identity().ownerId)
        assertEquals(config.clientId, decoded.identity().clientId)
        assertEquals(config.publicKey, decoded.identity().publicKey)
    }

    @Test fun configRejectsAnEmptyBridgeCredentialBeforeCreatingTransport() {
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneConfig("owner-1", "https://bridge.example", "", "android-install-1")
        }
    }

    @Test fun unavailablePhoneContractHasExplicitUserFacingError() {
        val error = MyHostPhoneUnavailableError(404)
        assertEquals(404, error.status)
        assertEquals("My Host 手机授权接口尚未上线", error.message)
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

    @Test fun grantStoreRejectsTwoTargetsForOneComputerInsteadOfOverwritingOne() {
        val first = grant()
        val second = first.copy(
            grantId = "grant-2",
            target = TargetScope(
                first.target.agentId,
                first.target.accountAuthority,
                first.target.accountSubject,
                first.target.hostId,
                first.target.workspaceId,
                "another-runtime",
            ),
        )

        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneGrantStore().replace(listOf(first, second))
        }
        val store = MyHostPhoneGrantStore()
        store.put(first)
        assertThrows(IllegalArgumentException::class.java) { store.put(second) }
        assertEquals(listOf(first), store.snapshot())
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
            .put("observedAt", "2026-12-29T00:00:00.000Z")
            .put("evidence", JSONObject.NULL)
            .put("capturedTarget", target)
            .put("fingerprintVersion", JSONObject.NULL)
            .put("fingerprint", JSONObject.NULL)
            .put(
                "receipt",
                JSONObject()
                    .put("hostId", grant.target.hostId)
                    .put("threadId", "thread-1")
                    .put("clientMessageId", "op-1")
                    .put("state", "queued")
                    .put("turnId", JSONObject.NULL)
                    .put("error", JSONObject.NULL),
            )
        assertEquals("accepted", MyHostPhoneContract.requireReceipt(value, grant, "thread-1", "op-1").getString("status"))
    }

    @Test fun statusLookupRejectsMissingInspectionFieldsOrForeignTarget() {
        val grant = grant()
        val incomplete = JSONObject()
            .put("version", 2)
            .put("hostId", grant.target.hostId)
            .put("threadId", "thread-1")
            .put("clientMessageId", "op-1")
            .put("status", "accepted")
            .put("target", target)
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneContract.requireReceipt(incomplete, grant, "thread-1", "op-1")
        }

        val foreignTarget = JSONObject(target.toString()).put("runtimeId", "other-runtime")
        val foreign = JSONObject()
            .put("version", 2)
            .put("hostId", grant.target.hostId)
            .put("threadId", "thread-1")
            .put("clientMessageId", "op-1")
            .put("status", "accepted")
            .put("target", foreignTarget)
            .put("observedAt", "2026-12-29T00:00:00.000Z")
            .put("evidence", JSONObject.NULL)
            .put("capturedTarget", foreignTarget)
            .put("fingerprintVersion", JSONObject.NULL)
            .put("fingerprint", JSONObject.NULL)
            .put("receipt", JSONObject.NULL)
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneContract.requireReceipt(foreign, grant, "thread-1", "op-1")
        }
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
                    .put("observedAt", "2026-12-29T00:00:00.000Z")
                    .put("evidence", JSONObject.NULL)
                    .put("capturedTarget", target)
                    .put("fingerprintVersion", JSONObject.NULL)
                    .put("fingerprint", JSONObject.NULL)
                    .put(
                        "receipt",
                        JSONObject()
                            .put("hostId", "host-1")
                            .put("threadId", "thread-1")
                            .put("clientMessageId", "op-1")
                            .put("state", "accepted")
                            .put("turnId", JSONObject.NULL)
                            .put("error", JSONObject.NULL),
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

    @Test fun bridgeClientPairsRenamesAndRevokesOnlyThisAndroidGrant() = runBlocking {
        val transport = FakeTransport()
        transport.handler = { call ->
            when (call.path) {
                "/v1/phone/pairing/claim" -> {
                    val body = call.body!!
                    assertEquals(identity.ownerId, body.getString("ownerId"))
                    assertEquals(identity.clientId, body.getString("clientId"))
                    assertEquals("android", body.getString("platform"))
                    assertEquals("PAIR-123", body.getString("code"))
                    assertEquals(identity.publicKey, body.getString("publicKey"))
                    JSONObject().put(
                        "binding",
                        JSONObject()
                            .put("ownerId", identity.ownerId)
                            .put("clientId", identity.clientId)
                            .put("grantId", "grant-1")
                            .put("name", "Pixel")
                            .put("authorized", true)
                            .put("expiresAt", System.currentTimeMillis() + 600_000L)
                            .put("target", target),
                    )
                }
                else -> JSONObject().put("ok", true)
            }
        }
        val bridge = MyHostPhoneBridgeClient(identity, transport)
        val grant = bridge.pair("PAIR-123", "Pixel")
        bridge.rename(grant, "Pixel 2")
        bridge.revoke(grant)

        assertEquals("grant-1", grant.grantId)
        assertEquals(listOf("POST", "PATCH", "DELETE"), transport.calls.map { it.method })
        assertEquals(
            listOf(
                "/v1/phone/pairing/claim",
                "/v1/phone/authorizations/grant-1",
                "/v1/phone/authorizations/grant-1",
            ),
            transport.calls.map { it.path },
        )
        assertEquals("Pixel 2", transport.calls[1].body!!.getString("name"))
        assertEquals(identity.clientId, transport.calls[2].body!!.getString("clientId"))
    }

    @Test fun agentAdapterUsesTheStoredGrantAndKeepsTheOriginalMessageId() = runBlocking {
        val transport = FakeTransport()
        transport.handler = { call ->
            assertEquals("/v1/phone/grants/grant-1/request", call.path)
            val request = call.body!!
            assertEquals("/v1/replies", request.getString("path"))
            assertEquals("host-1", request.getJSONObject("target").getString("hostId"))
            assertEquals("host-1", request.getJSONObject("query").getString("hostId"))
            val body = request.getJSONObject("body")
            assertEquals("op-1", body.getString("clientMessageId"))
            JSONObject()
                .put("result", JSONObject()
                    .put("hostId", "host-1")
                    .put("threadId", "thread-1")
                    .put("clientMessageId", "op-1")
                    .put("state", "accepted")
                    .put("turnId", "turn-1")
                    .put("error", JSONObject.NULL)
                    .put("attachmentIds", org.json.JSONArray()))
        }
        val bridge = MyHostPhoneBridgeClient(identity, transport)
        val stored = MyHostPhoneGrantStore()
        val grant = grant()
        stored.put(grant)
        val adapter = MyHostPhoneAgentClient(bridge, stored)
        val client = MobileClient(
            id = grant.target.hostId,
            name = grant.name,
            scope = grant.target,
            endpoint = "https://bridge.example",
            online = true,
            mode = "my-host-phone",
        )
        val receipt = adapter.send(
            client,
            ReplyIntent("host-1", "thread-1", "op-1", "继续", emptyList(), "next-turn"),
        )
        assertEquals("op-1", receipt.operationId)
        assertEquals("turn-1", receipt.turnId)
    }

    @Test fun agentAdapterRejectsAStoredGrantFromAnotherOwnerOrInstallation() {
        val client = MobileClient(
            id = "host-1",
            name = "我的电脑",
            scope = HostReadCodec.target(target),
            endpoint = "https://bridge.example",
            online = true,
            mode = "my-host-phone",
        )

        listOf(
            grant().copy(ownerId = "another-owner"),
            grant().copy(clientId = "another-installation"),
        ).forEach { staleGrant ->
            val transport = FakeTransport()
            val stored = MyHostPhoneGrantStore().apply { put(staleGrant) }
            val adapter = MyHostPhoneAgentClient(MyHostPhoneBridgeClient(identity, transport), stored)

            assertThrows(HostReadError::class.java) {
                runBlocking { adapter.workspace(client, null, null) }
            }
            assertEquals(0, transport.calls.size)
        }
    }

    private data class Call(val method: String, val path: String, val body: JSONObject?)

    private class FakeTransport : MyHostPhoneBridgeTransport {
        val calls = mutableListOf<Call>()
        val responses = mutableMapOf<String, JSONObject>()
        var handler: ((Call) -> JSONObject)? = null

        override suspend fun request(
            method: String,
            path: String,
            query: Map<String, String>,
            body: JSONObject?,
        ): JSONObject {
            val call = Call(method, path, body)
            calls += call
            return handler?.invoke(call)
                ?: responses[path]?.let { JSONObject(it.toString()) }
                ?: JSONObject()
        }
    }
}
