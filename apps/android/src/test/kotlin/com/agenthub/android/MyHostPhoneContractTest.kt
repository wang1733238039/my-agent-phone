package com.agenthub.android

import com.agenthub.core.TargetScope
import kotlinx.coroutines.runBlocking
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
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

    @Test fun configAllowsTokenlessDirectPhoneGrantButStillRequiresAnOrigin() {
        val config = MyHostPhoneConfig(
            ownerId = "owner-1",
            bridgeUrl = "https://my-host.example",
            bridgeToken = "",
            clientId = "android-install-1",
        )
        assertEquals("", config.bridgeToken)
        assertThrows(IllegalArgumentException::class.java) {
            MyHostPhoneConfig("owner-1", "", "", "android-install-1")
        }
    }

    @Test fun unavailablePhoneContractHasExplicitUserFacingError() {
        val error = phoneHttpError(404, "Not found")
        assertEquals(404, error.status)
        assertEquals("My Host 手机授权接口尚未上线", error.message)
        assertEquals("配对码无效，请在电脑上重新获取", phoneHttpError(404, "PHONE_PAIRING_NOT_FOUND").message)
        assertEquals("此电脑的授权已撤销，请重新配对", phoneHttpError(410, "PHONE_GRANT_REVOKED").message)
        assertEquals("My Host bridge 请求失败（500）", phoneHttpError(500, "private upstream detail").message)
        assertEquals("My Host 尚不支持此手机授权操作", phoneHttpError(404, "PHONE_ROUTE_NOT_FOUND").message)
    }

    @Test fun incompatibleDirectoryCannotWipeTheLastKnownGrant() {
        val transport = FakeTransport()
        transport.handler = { JSONObject().put("version", 1).put("authorizations", org.json.JSONArray()) }
        val store = MyHostPhoneGrantStore()
        val previous = grant()
        store.put(previous)
        val agent = MyHostPhoneAgentClient(MyHostPhoneBridgeClient(identity, transport), store)
        assertThrows(IllegalArgumentException::class.java) { runBlocking { agent.refresh() } }
        assertEquals(listOf(previous), store.snapshot())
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

    @Test fun renewedPhoneGrantHasSeparateDraftsAndReceiptsOnTheSameMachine() {
        val target = grant().target
        val previous = MobileClient(target.hostId, "电脑", target, mode = "my-host-phone", readerId = "grant-1")
        val desktop = previous.copy(mode = "desktop-runtime")
        val renewed = previous.copy(readerId = "grant-2", storageIdentity = MobileStorageIdentity(target,
            listOf(desktop.cacheKey("thread"), previous.cacheKey("thread"))))
        assertNotEquals(previous.cacheKey(null), renewed.cacheKey(null))
        assertNotEquals(previous.cacheKey("thread"), renewed.cacheKey("thread"))
        assertNotEquals(desktop.cacheKey("thread"), renewed.cacheKey("thread"))
        assertEquals(listOf(renewed.cacheKey("thread")), renewed.operationTargets("thread"))
        assertEquals(renewed.cacheKey("thread"), renewed.copy(endpoint = "https://192.168.1.21").cacheKey("thread"))
    }

    @Test fun knownComputerChecksPinnedIdentityBeforeReplacingGrant() {
        val value = grant()
        val t = value.target
        val store = MyHostPhoneGrantStore()
        store.putCredential(value, "https://192.168.1.20", "a".repeat(64), "g".repeat(43))
        val loginChanged = TargetScope(t.agentId, "provider", "user", t.hostId, t.workspaceId, t.runtimeId)
        store.checkKnownComputer(loginChanged, "a".repeat(64))
        assertThrows(IllegalArgumentException::class.java) { store.checkKnownComputer(t, "b".repeat(64)) }
        assertThrows(IllegalArgumentException::class.java) {
            store.checkKnownComputer(TargetScope(t.agentId, null, null, t.hostId, "other", t.runtimeId), "a".repeat(64))
        }
        assertEquals(value, store.get(t.hostId))
    }

    @Test fun directGrantCredentialIsBoundToTheGrantAndCanBeRenamedOrForgottenLocally() {
        val store = MyHostPhoneGrantStore()
        val value = grant()
        val fingerprint = "a".repeat(64)
        store.putCredential(value, "https://192.168.1.20", fingerprint, "g".repeat(43))
        assertEquals("https://192.168.1.20", store.credential(value.target.hostId)?.origin)
        assertEquals(fingerprint, store.credential(value.target.hostId)?.certificateFingerprint)
        assertEquals("g".repeat(43), store.credentialByGrantId(value.grantId)?.secret)
        store.rename(value.target.hostId, "新电脑名")
        assertEquals("新电脑名", store.get(value.target.hostId)?.name)
        store.remove(value.target.hostId)
        assertEquals(null, store.credentialByGrantId(value.grantId))
        assertEquals(emptyList<MyHostPhoneContract.Grant>(), store.snapshot())
    }

    @Test fun restoringThePreviousGrantAfterFailedPairingDropsNewCredentialAndKeepsOldOne() {
        val store = MyHostPhoneGrantStore()
        val previous = grant().copy(grantId = "grant-before-pair")
        store.putCredential(previous, "https://192.168.1.20", "a".repeat(64), "a".repeat(43))
        val claimed = previous.copy(grantId = "grant-from-failed-pair", name = "暂存新授权")
        store.putCredential(claimed, "https://192.168.1.20", "b".repeat(64), "b".repeat(43))

        store.replace(listOf(previous))

        assertEquals(listOf(previous), store.snapshot())
        assertEquals("a".repeat(43), store.credentialByGrantId(previous.grantId)?.secret)
        assertEquals(null, store.credentialByGrantId(claimed.grantId))
    }

    @Test fun successfulGrantReplacementPrunesThePreviousCredential() {
        val store = MyHostPhoneGrantStore()
        val previous = grant().copy(grantId = "grant-before-pair")
        val next = previous.copy(grantId = "grant-after-pair", name = "已更新电脑授权")
        store.putCredential(previous, "https://192.168.1.20", "a".repeat(64), "a".repeat(43))
        store.putCredential(next, "https://192.168.1.20", "b".repeat(64), "b".repeat(43))

        assertEquals("a".repeat(43), store.credentialByGrantId(previous.grantId)?.secret)
        store.pruneCredentials()
        assertEquals(null, store.credentialByGrantId(previous.grantId))
        assertEquals("b".repeat(43), store.credentialByGrantId(next.grantId)?.secret)
    }

    @Test fun directGrantTransportRejectsAMismatchedHostCertificateFingerprint() {
        val expected = "a".repeat(64)
        verifyMyHostCertificateFingerprint(expected, expected)
        assertThrows(java.security.cert.CertificateException::class.java) {
            verifyMyHostCertificateFingerprint("b".repeat(64), expected)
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

    @Test fun hostGrantChannelClaimsWithComputerCodeAndReconcilesByOriginalIds() = runBlocking {
        val target = grant().target
        val calls = mutableListOf<Triple<String, Map<String, String>, String?>>()
        var submits = 0
        val exchange = MyHostGrantExchange { method, path, query, body, authorization ->
            calls += Triple(path, query, authorization)
            if (path == "/v1/phone/pairing/claim") {
                val claim = requireNotNull(body)
                assertEquals("PAIR-1", claim.getString("code"))
                return@MyHostGrantExchange JSONObject()
                    .put("version", 1)
                    .put("grant", JSONObject()
                        .put("ownerId", identity.ownerId)
                        .put("clientId", identity.clientId)
                        .put("grantId", "grant-1")
                        .put("platform", "android")
                        .put("name", "Pixel")
                        .put("target", CodexCommandCodec.target(target))
                        .put("expiresAt", java.time.Instant.ofEpochMilli(System.currentTimeMillis() + 600_000).toString())
                        .put("revokedAt", JSONObject.NULL)
                        .put("state", "active"))
                    .put("grantSecret", "g".repeat(43))
            }
            val result = JSONObject().put("version", 1).put("grantId", "grant-1").put("hostId", target.hostId)
                .put("clientOperationId", "client-op-1").put("clientMessageId", "client-op-1")
                .put("threadId", "thread-1").put("state", "accepted")
                    .put("replyInspection", JSONObject()
                    .put("version", 2).put("hostId", target.hostId).put("threadId", "thread-1")
                    .put("clientMessageId", "client-op-1").put("status", "accepted")
                    .put("target", CodexCommandCodec.target(target)).put("observedAt", "2026-12-29T00:00:00Z")
                    .put("evidence", JSONObject.NULL).put("capturedTarget", CodexCommandCodec.target(target))
                    .put("fingerprintVersion", JSONObject.NULL).put("fingerprint", JSONObject.NULL)
                    .put("receipt", JSONObject().put("hostId", target.hostId).put("threadId", "thread-1")
                        .put("clientMessageId", "client-op-1").put("state", "accepted")
                        .put("turnId", "turn-1").put("error", JSONObject.NULL)))
            assertEquals("Phone " + "g".repeat(43), authorization)
            if (method == "POST") {
                submits++
                assertEquals("client-op-1", body!!.getJSONObject("query").getString("clientOperationId"))
                result.put("retry", false).put("error", JSONObject.NULL)
                    .put("receipt", result.getJSONObject("replyInspection").getJSONObject("receipt"))
            } else {
                assertEquals("GET", method)
                assertEquals("client-op-1", query["clientOperationId"])
            }
            result
        }
        val channel = MyHostGrantChannel.claim(exchange, target, "PAIR-1")
        val intent = JSONObject().put("hostId", target.hostId).put("threadId", "thread-1")
            .put("clientMessageId", "client-op-1").put("text", "继续")
            .put("attachmentIds", org.json.JSONArray()).put("mode", "next-turn")
        val request = JSONObject().put("path", "/v1/replies").put("target", CodexCommandCodec.target(target)).put("body", intent)
        assertEquals("turn-1", channel.request("POST", "/v1/phone/grants/grant-1/request", emptyMap(), request).getString("turnId"))
        val lookup = JSONObject().put("path", "/v1/replies/status").put("target", CodexCommandCodec.target(target))
            .put("query", JSONObject().put("hostId", target.hostId).put("threadId", "thread-1").put("id", "client-op-1"))
        assertEquals("accepted", channel.request("POST", "/v1/phone/grants/grant-1/request", emptyMap(), lookup)
            .getString("status"))
        assertEquals(1, submits)
        assertEquals(emptyMap<String, String>(), calls[1].second)
        assertEquals("client-op-1", calls[2].second["clientOperationId"])
    }

    @Test fun directGrantCannotConfirmAForeignComputerOrAnUnknownWrite() = runBlocking {
        val value = grant()
        var submissions = 0
        var responseHost = "other"
        val channel = MyHostGrantChannel.restored(value, "s".repeat(43)) { _, _, _, _, _ ->
            submissions++
            JSONObject().put("version", 1).put("grantId", value.grantId).put("hostId", responseHost)
                .put("threadId", "thread-1").put("clientMessageId", "op-1").put("clientOperationId", "op-1")
                .put("state", "unknown").put("retry", false)
        }
        val envelope = MyHostPhoneContract.rpcBody(MyHostPhoneContract.rpc(value, "/v1/replies",
            body = ReplyIntent("host-1", "thread-1", "op-1", "继续", emptyList(), "next-turn").body()))
        fun submit() = runBlocking { channel.request("POST", "/v1/phone/grants/grant-1/request", emptyMap(), envelope) }
        assertThrows(IllegalArgumentException::class.java) { submit() }
        responseHost = value.target.hostId
        assertThrows(java.io.IOException::class.java) { submit() }
        assertEquals(2, submissions)
    }

    @Test fun conflictingDeliveryEvidenceRequiresLookupInsteadOfAcknowledgingTheWrite() {
        val value = grant()
        val target = CodexCommandCodec.target(value.target)
        var submissions = 0
        for (status in listOf("confirming", "accepted")) {
            val id = "op-$status"
            val receipt = JSONObject().put("hostId", value.target.hostId).put("threadId", "thread-1")
                .put("clientMessageId", id).put("state", "accepted").put("turnId", "turn-1").put("error", JSONObject.NULL)
            val inspection = JSONObject().put("version", 2).put("hostId", value.target.hostId)
                .put("threadId", "thread-1").put("clientMessageId", id).put("status", status)
                .put("target", target).put("observedAt", "2026-12-29T00:00:00Z")
                .put("evidence", JSONObject.NULL).put("capturedTarget", target)
                .put("fingerprintVersion", JSONObject.NULL).put("fingerprint", JSONObject.NULL)
                .put("receipt", if (status == "confirming") JSONObject.NULL else JSONObject(receipt.toString()).put("turnId", "turn-2"))
            val channel = MyHostGrantChannel.restored(value, "s".repeat(43)) { _, _, _, _, _ ->
                submissions++
                JSONObject().put("version", 1).put("grantId", value.grantId).put("hostId", value.target.hostId)
                    .put("threadId", "thread-1").put("clientMessageId", id).put("clientOperationId", id)
                    .put("state", "accepted").put("retry", false).put("error", JSONObject.NULL)
                    .put("receipt", receipt).put("replyInspection", inspection)
            }
            val envelope = MyHostPhoneContract.rpcBody(MyHostPhoneContract.rpc(value, "/v1/replies",
                body = ReplyIntent(value.target.hostId, "thread-1", id, "继续", emptyList(), "next-turn").body()))
            assertThrows(java.io.IOException::class.java) {
                runBlocking { channel.request("POST", "/v1/phone/grants/grant-1/request", emptyMap(), envelope) }
            }
        }
        assertEquals(2, submissions)
    }

    @Test fun localGrantHttpTransportSendsOnlyTheScopedPhoneCredentialAfterClaim() = runBlocking {
        val requests = mutableListOf<okhttp3.Request>()
        val client = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requests += request
            okhttp3.Response.Builder()
                .request(request)
                .protocol(okhttp3.Protocol.HTTP_1_1)
                .code(if (request.url.encodedPath.endsWith("/claim")) 201 else 200)
                .message("OK")
                .body("""{"version":1}""".toResponseBody("application/json".toMediaType()))
                .build()
        }.build()
        val exchange = OkHttpMyHostGrantExchange("https://192.168.1.20", "a".repeat(64), client)
        assertEquals(
            1,
            exchange.exchange(
                "POST",
                "/v1/phone/pairing/claim",
                emptyMap(),
                JSONObject().put("code", "PAIR-1"),
                null,
            ).getInt("version"),
        )
        assertEquals(
            1,
            exchange.exchange(
                "GET",
                "/v1/phone/grants/grant-1/request",
                mapOf("hostId" to "host-1", "threadId" to "thread-1", "clientMessageId" to "op-1",
                    "clientOperationId" to "op-1"),
                null,
                "Phone " + "g".repeat(43),
            ).getInt("version"),
        )
        assertEquals(null, requests[0].header("Authorization"))
        assertEquals("PAIR-1", JSONObject(requests[0].body!!.let {
            okio.Buffer().also(it::writeTo).readUtf8()
        }).getString("code"))
        assertEquals("Phone " + "g".repeat(43), requests[1].header("Authorization"))
        assertEquals(null, requests[1].header("X-Host-Token"))
        assertEquals("op-1", requests[1].url.queryParameter("clientOperationId"))
        assertThrows(IllegalArgumentException::class.java) {
            runBlocking { OkHttpMyHostGrantExchange("http://my-host.local", "a".repeat(64)) }
        }
        Unit
    }

    @Test fun pendingHttpStatusCannotConfirmPairingOrDeliveryEvenWithAcceptedBody() {
        val requests = mutableListOf<String>()
        val client = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requests += request.method
            okhttp3.Response.Builder().request(request).protocol(okhttp3.Protocol.HTTP_1_1)
                .code(202).message("Accepted")
                .body("""{"version":1,"state":"accepted"}""".toResponseBody("application/json".toMediaType()))
                .build()
        }.build()
        val exchange = OkHttpMyHostGrantExchange("https://192.168.1.20", "a".repeat(64), client)
        val route = "/v1/phone/grants/grant-1/request"
        val auth = "Phone " + "g".repeat(43)
        assertThrows(java.io.IOException::class.java) {
            runBlocking { exchange.exchange("POST", "/v1/phone/pairing/claim", emptyMap(), JSONObject().put("code", "PAIR"), null) }
        }
        assertThrows(java.io.IOException::class.java) {
            runBlocking { exchange.exchange("POST", route, emptyMap(), JSONObject(), auth) }
        }
        assertThrows(java.io.IOException::class.java) {
            runBlocking { exchange.exchange("GET", route, mapOf("clientOperationId" to "op-1"), null, auth) }
        }
        assertEquals(listOf("POST", "POST", "GET"), requests)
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

    @Test fun directPhoneGrantRejectsUnavailableReadsBeforeCallingAnyBridge() = runBlocking {
        val directGrant = grant().copy(capabilities = listOf("reply"))
        val store = MyHostPhoneGrantStore().apply {
            putCredential(directGrant, "https://192.168.1.20", "a".repeat(64), "g".repeat(43))
        }
        val transport = FakeTransport()
        val agent = MyHostPhoneAgentClient(MyHostPhoneBridgeClient(identity, transport), store)
        val client = MobileClient(
            id = directGrant.target.hostId,
            name = directGrant.name,
            scope = directGrant.target,
            endpoint = "https://192.168.1.20",
            online = true,
            mode = "my-host-phone",
        )

        val workspaceError = assertThrows(HostReadError::class.java) {
            runBlocking { agent.workspace(client, null, null) }
        }
        assertTrue(workspaceError.message!!.contains("workspace.read"))
        val historyError = assertThrows(HostReadError::class.java) {
            runBlocking { agent.history(client, "thread-1", null) }
        }
        assertTrue(historyError.message!!.contains("history.read"))
        val eventsError = assertThrows(HostReadError::class.java) {
            runBlocking { agent.events(client, "thread-1", "epoch-1", 0L) }
        }
        assertTrue(eventsError.message!!.contains("events.read"))
        assertEquals(0, transport.calls.size)
    }

    @Test fun directGrantsFromDifferentHostsKeepTheirOwnOwnerClientAndOrigin() = runBlocking {
        val first = grant().copy(ownerId = "host:one", clientId = "phone:one")
        val secondTarget = JSONObject(target.toString())
            .put("hostId", "host-2")
            .put("workspaceId", "workspace-2")
        val secondIdentity = MyHostPhoneContract.Identity("host:two", "phone:two")
        val second = MyHostPhoneContract.binding(
            JSONObject()
                .put("ownerId", secondIdentity.ownerId)
                .put("clientId", secondIdentity.clientId)
                .put("grantId", "grant-2")
                .put("name", "另一台电脑")
                .put("authorized", true)
                .put("expiresAt", System.currentTimeMillis() + 600_000L)
                .put("online", true)
                .put("canControl", true)
                .put("target", secondTarget)
                .put("capabilities", org.json.JSONArray(listOf("reply"))),
            secondIdentity,
        )
        val store = MyHostPhoneGrantStore().apply {
            putCredential(first, "https://192.168.1.20", "a".repeat(64), "g".repeat(43))
            putCredential(second, "https://192.168.1.21:9443", "b".repeat(64), "h".repeat(43))
        }
        val transport = FakeTransport()
        transport.handler = { call ->
            assertEquals("/v1/phone/grants/${first.grantId}/request", call.path)
            assertEquals(first.target.hostId, call.body!!.getJSONObject("target").getString("hostId"))
            JSONObject()
                .put("result", JSONObject()
                    .put("hostId", first.target.hostId)
                    .put("threadId", "thread-1")
                    .put("clientMessageId", "op-1")
                    .put("state", "accepted")
                    .put("turnId", "turn-1")
                    .put("error", JSONObject.NULL)
                    .put("attachmentIds", org.json.JSONArray()))
        }
        val agent = MyHostPhoneAgentClient(
            MyHostPhoneBridgeClient(secondIdentity, transport),
            store,
        )
        val client = MobileClient(
            id = first.target.hostId,
            name = first.name,
            scope = first.target,
            endpoint = "https://192.168.1.20",
            online = true,
            mode = "my-host-phone",
        )

        val receipt = agent.send(
            client,
            ReplyIntent(first.target.hostId, "thread-1", "op-1", "继续", emptyList(), "next-turn"),
        )

        assertEquals("op-1", receipt.operationId)
        assertEquals(2, store.snapshot().size)
        assertEquals("https://192.168.1.20", store.credential(first.target.hostId)?.origin)
        assertEquals("https://192.168.1.21:9443", store.credential(second.target.hostId)?.origin)
    }

    @Test fun directPhoneGrantReceiptUsesTheOriginalReplyOperationLookup() = runBlocking {
        val directGrant = grant().copy(capabilities = listOf("reply"))
        val transport = FakeTransport()
        transport.handler = { call ->
            assertEquals("/v1/phone/grants/grant-1/request", call.path)
            val request = call.body!!
            assertEquals("/v1/replies/status", request.getString("path"))
            assertEquals("thread-1", request.getJSONObject("query").getString("threadId"))
            assertEquals("op-1", request.getJSONObject("query").getString("id"))
            JSONObject().put(
                "result",
                JSONObject()
                    .put("version", 1)
                    .put("grantId", directGrant.grantId)
                    .put("clientOperationId", "op-1")
                    .put("clientMessageId", "op-1")
                    .put("threadId", "thread-1")
                    .put("state", "accepted")
                    .put(
                        "replyInspection",
                        JSONObject()
                            .put("version", 2)
                            .put("hostId", directGrant.target.hostId)
                            .put("threadId", "thread-1")
                            .put("clientMessageId", "op-1")
                            .put("status", "accepted")
                            .put("target", CodexCommandCodec.target(directGrant.target))
                            .put("observedAt", "2026-12-29T00:00:00Z")
                            .put("evidence", JSONObject.NULL)
                            .put("capturedTarget", CodexCommandCodec.target(directGrant.target))
                            .put("fingerprintVersion", JSONObject.NULL)
                            .put("fingerprint", JSONObject.NULL)
                            .put(
                                "receipt",
                                JSONObject()
                                    .put("hostId", directGrant.target.hostId)
                                    .put("threadId", "thread-1")
                                    .put("clientMessageId", "op-1")
                                    .put("state", "accepted")
                                    .put("turnId", "turn-1")
                                    .put("error", JSONObject.NULL)
                                    .put("attachmentIds", org.json.JSONArray()),
                            ),
                    ),
            )
        }
        val store = MyHostPhoneGrantStore().apply {
            putCredential(directGrant, "https://192.168.1.20", "a".repeat(64), "g".repeat(43))
        }
        val agent = MyHostPhoneAgentClient(MyHostPhoneBridgeClient(identity, transport), store)
        val client = MobileClient(
            id = directGrant.target.hostId,
            name = directGrant.name,
            scope = directGrant.target,
            endpoint = "https://192.168.1.20",
            online = true,
            mode = "my-host-phone",
        )

        val receipt = agent.receipt(client, "thread-1", "op-1")
        assertEquals("op-1", receipt.operationId)
        assertEquals("turn-1", receipt.turnId)
        val inspection = agent.replyDeliveryStatus(client, "thread-1", "op-1")
        assertEquals("accepted", inspection.getString("status"))
        assertEquals(2, transport.calls.size)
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

        val readOnly = MyHostPhoneGrantStore().apply { put(grant().copy(canControl = false)) }
        val channel = FakeTransport()
        val viewer = MyHostPhoneAgentClient(MyHostPhoneBridgeClient(identity, channel), readOnly)
        assertThrows(CodexCommandError::class.java) {
            runBlocking { viewer.send(client, ReplyIntent("host-1", "thread-1", "op-1", "继续", emptyList(), "next-turn")) }
        }
        assertEquals(0, channel.calls.size)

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
