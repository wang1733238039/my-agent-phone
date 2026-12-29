package com.agenthub.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

/** Only the isolated loopback runner can provide this synthetic, short-lived fixture. */
@RunWith(AndroidJUnit4::class)
class MyHostGrantInteropTest {
    @Test fun claimRestoreReplyAndInspect() = runBlocking {
        val arguments = InstrumentationRegistry.getArguments()
        val origin = arguments.getString("phoneOrigin").orEmpty()
        assumeTrue(origin.matches(Regex("https://127\\.0\\.0\\.1:[0-9]{1,5}")))
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        fun reopen() = MyHostPhoneRuntime.from(NativeSessionStorage(context, "phone-interop", "phone-interop"))
        val runtime = reopen()
        runtime.clear()
        try {
            val code = requireNotNull(arguments.getString("phoneCode"))
            val thread = requireNotNull(arguments.getString("phoneThread"))
            val grant = runtime.claimDirect(origin, code)
            val restored = reopen()
            val stored = restored.grants.get(grant.target.hostId)!!
            assertEquals(grant.grantId, stored.grantId)
            assertEquals(origin, restored.grants.credential(grant.target.hostId)?.origin)
            val client = withContext(Dispatchers.Main) {
                MobileSession().apply {
                    configureMyHostPhone(restored)
                    restoreMyHostGrantClients()
                }.clients.single { it.mode == "my-host-phone" }
            }
            assertEquals(grant.grantId, client.readerId)
            assertFalse(client.isConnecting)
            assertEquals("已配对 · 暂不可读取", client.connectionLabel)
            val agent = checkNotNull(restored.agent())
            val id = UUID.randomUUID().toString()
            val sent = agent.send(client, ReplyIntent(client.id, thread, id, "Android loopback", emptyList(), "next-turn"))
            val receipt = checkNotNull(reopen().agent()).receipt(client, thread, id)
            assertEquals(id, receipt.operationId)
            assertNotNull(sent.turnId)
            assertEquals(sent.turnId, receipt.turnId)
            val duplicate = runCatching { restored.claimDirect(origin, code) }.exceptionOrNull()
            assertTrue(duplicate is MyHostPhoneHttpError && duplicate.message?.contains("已使用") == true)
            assertEquals(grant.grantId, reopen().grants.get(client.id)?.grantId)
        } finally {
            reopen().clear()
        }
    }
}
