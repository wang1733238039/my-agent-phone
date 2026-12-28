package com.agenthub.android

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/** Explicit, isolated loopback run only. The harness supplies a one-run device binding via run-as. */
class MyHostInteropTest {
    @Test fun exchangeWithWeb() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val input = File(context.cacheDir, "my-host-interop.json")
        assumeTrue(context.packageName == "com.codexmobile.personal.acceptance" && input.isFile)
        val config = try { JSONObject(input.readText()) } finally { input.delete() }
        val scope = requireNotNull(HostReadCodec.target(config.getJSONObject("target")))
        val port = config.getInt("port")
        check(port in 1024..65535)
        val client = MobileClient(scope.hostId, "Fixture", scope, "http://127.0.0.1:$port",
            online = true, mode = "managed-runtime", requiresReadTarget = true)
        val thread = config.getString("threadId")
        val reads = NativeHostReads { config.getString("token") }
        val commands = NativeCodexCommands { config.getString("token") }
        runBlocking {
            val workspace = reads.workspace(client)
            check(workspace.threads.any { it.id == thread && it.hostId == client.id })
            val history = reads.history(client, thread)
            check(history.threadId == thread)
            when (config.getString("step")) {
                "send" -> {
                    val id = config.getString("messageId")
                    val receipt = commands.send(client,
                        ReplyIntent(client.id, thread, id, "android-first", emptyList(), "next-turn"))
                    check(!receipt.turnId.isNullOrBlank())
                    val status = commands.replyDeliveryStatus(client, thread, id)
                    check(status.getString("status") == "accepted")
                    check(status.getJSONObject("receipt").getString("turnId") == receipt.turnId)
                }
                "observe" -> {
                    check(history.turnId == config.getString("turnId"))
                    check(history.messages.any { it.role == "user" && it.text == "web-next" })
                    val events = commands.events(client, thread, "", 0)
                    check(events.snapshots.any { it.threadId == thread && it.turnId == history.turnId })
                }
                else -> error("Invalid test phase")
            }
        }
    }
}
