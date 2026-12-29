package com.agenthub.android

import com.agenthub.core.TargetScope
import org.json.JSONArray
import org.json.JSONObject
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore

/**
 * Adapts the My Host phone bridge to the existing Android session contracts.
 *
 * The adapter is intentionally selected by the caller for clients whose
 * `mode` is `my-host-phone`; it does not replace the direct Host provider.
 * Grants are kept outside MobileSession so the future account/login layer can
 * own persistence and refresh without handing a Host token to the UI.
 */
internal class MyHostPhoneGrantStore(
    private val storage: NativeSessionStorage? = null,
) {
    internal data class Credential(
        val grantId: String,
        val origin: String,
        val certificateFingerprint: String,
        val secret: String,
    )

    private val grants = mutableMapOf<String, MyHostPhoneContract.Grant>()
    private val credentials = mutableMapOf<String, Credential>()

    init {
        storage?.read(STORAGE_KEY)?.let { raw ->
            runCatching {
                val rows = JSONArray(raw)
                (0 until rows.length()).map { index ->
                    val row = rows.getJSONObject(index)
                    val target = requireNotNull(HostReadCodec.target(row.getJSONObject("target"))) { "My Host 本地授权目标缺失" }
                    MyHostPhoneContract.Grant(
                        ownerId = row.getString("ownerId"),
                        clientId = row.getString("clientId"),
                        grantId = row.getString("grantId"),
                        name = row.getString("name"),
                        expiresAt = row.getLong("expiresAt"),
                        online = row.optBoolean("online", false),
                        canControl = row.optBoolean("canControl", false),
                        target = target,
                        capabilities = row.optJSONArray("capabilities")?.let { values ->
                            (0 until values.length()).mapNotNull { values.optString(it).takeIf(String::isNotBlank) }
                        } ?: emptyList(),
                    )
                }.also { restored ->
                    require(restored.distinctBy { it.target.hostId }.size == restored.size)
                    require(restored.distinctBy { it.grantId }.size == restored.size)
                    restored.forEach { grants[it.target.hostId] = it }
                }
            }
        }
        storage?.read(CREDENTIALS_KEY)?.let { raw ->
            runCatching {
                val rows = JSONArray(raw)
                (0 until rows.length()).forEach { index ->
                    val row = rows.getJSONObject(index)
                    val grantId = row.getString("grantId")
                    val origin = row.getString("origin")
                    val certificateFingerprint = row.getString("certificateFingerprint")
                    val secret = row.getString("secret")
                    if (grants.values.any { it.grantId == grantId } && origin.isNotBlank() &&
                        certificateFingerprint.matches(Regex("[a-f0-9]{64}")) &&
                        secret.matches(Regex("[A-Za-z0-9_-]{32,128}"))
                    ) {
                        credentials[grantId] = Credential(grantId, origin, certificateFingerprint, secret)
                    }
                }
            }
        }
    }

    private fun persistCredentials() {
        storage?.write(
            CREDENTIALS_KEY,
            JSONArray(credentials.values.map { value ->
                JSONObject()
                    .put("grantId", value.grantId)
                    .put("origin", value.origin)
                    .put("certificateFingerprint", value.certificateFingerprint)
                    .put("secret", value.secret)
            }).toString(),
        )
    }

    private fun persist() {
        storage?.write(STORAGE_KEY, JSONArray(grants.values.map(::encode)).toString())
        persistCredentials()
    }

    private fun encode(grant: MyHostPhoneContract.Grant) = JSONObject()
        .put("ownerId", grant.ownerId)
        .put("clientId", grant.clientId)
        .put("grantId", grant.grantId)
        .put("name", grant.name)
        .put("expiresAt", grant.expiresAt)
        .put("online", grant.online)
        .put("canControl", grant.canControl)
        .put("target", CodexCommandCodec.target(grant.target))
        .put("capabilities", JSONArray(grant.capabilities))

    @Synchronized
    fun replace(values: List<MyHostPhoneContract.Grant>) {
        require(values.distinctBy { it.target.hostId }.size == values.size &&
            values.distinctBy { it.grantId }.size == values.size) {
            "同一电脑返回了多条 My Host 授权，当前客户端无法安全区分完整运行目标"
        }
        val ids = values.mapTo(mutableSetOf()) { it.grantId }
        grants.clear()
        values.forEach { grants[it.target.hostId] = it }
        credentials.keys.removeIf { it !in ids }
        persist()
    }

    @Synchronized
    fun put(value: MyHostPhoneContract.Grant) {
        val current = grants[value.target.hostId]
        require((current == null || MyHostPhoneContract.sameTarget(current.target, value.target)) &&
            grants.values.none { it.grantId == value.grantId && it.target.hostId != value.target.hostId }) {
            "同一电脑的 My Host 运行目标已变化，请先刷新授权"
        }
        grants[value.target.hostId] = value
        persist()
    }

    @Synchronized
    fun rename(hostId: String, name: String) {
        require(name.trim().isNotEmpty() && name.trim().length <= 80) { "电脑名称无效" }
        val current = requireNotNull(grants[hostId]) { "找不到这台电脑的授权" }
        grants[hostId] = current.copy(name = name.trim())
        persist()
    }

    @Synchronized
    fun remove(hostId: String) {
        grants.remove(hostId)?.let { credentials.remove(it.grantId) }
        persist()
    }

    @Synchronized
    fun get(hostId: String): MyHostPhoneContract.Grant? = grants[hostId]

    @Synchronized
    fun snapshot(): List<MyHostPhoneContract.Grant> = grants.values.toList()

    @Synchronized
    fun putCredential(
        grant: MyHostPhoneContract.Grant,
        origin: String,
        certificateFingerprint: String,
        secret: String,
    ) {
        require(origin.isNotBlank() && certificateFingerprint.matches(Regex("[a-f0-9]{64}")) &&
            secret.matches(Regex("[A-Za-z0-9_-]{32,128}"))) {
            "My Host 授权凭据无效"
        }
        // Persist the new secret alongside the old one before publishing the
        // new grant. Reopening between writes still resolves the active grant.
        require(grants.values.none { it.grantId == grant.grantId }) { "电脑返回了重复的授权编号" }
        val current = grants[grant.target.hostId]
        require(current == null || MyHostPhoneContract.sameTarget(current.target, grant.target)) {
            "同一电脑的 My Host 运行目标已变化，请先刷新授权"
        }
        credentials[grant.grantId] = Credential(
            grant.grantId,
            origin.trimEnd('/'),
            certificateFingerprint,
            secret,
        )
        try {
            persistCredentials()
            grants[grant.target.hostId] = grant
            storage?.write(STORAGE_KEY, JSONArray(grants.values.map(::encode)).toString())
        } catch (failure: Throwable) {
            credentials.remove(grant.grantId)
            if (current == null) grants.remove(grant.target.hostId) else grants[grant.target.hostId] = current
            throw failure
        }
    }

    @Synchronized
    fun pruneCredentials() {
        val activeGrantIds = grants.values.mapTo(mutableSetOf()) { it.grantId }
        if (credentials.keys.retainAll(activeGrantIds)) persistCredentials()
    }

    @Synchronized
    fun credential(hostId: String): Credential? =
        grants[hostId]?.let { credentials[it.grantId] }

    @Synchronized
    fun credentialByGrantId(grantId: String): Credential? = credentials[grantId]

    @Synchronized
    fun checkKnownComputer(target: TargetScope, fingerprint: String) {
        val current = grants[target.hostId] ?: return
        require(MyHostPhoneContract.sameTarget(current.target, target)) {
            "电脑运行目标已变化，原授权已保留"
        }
        val saved = credentials[current.grantId] ?: return
        require(saved.certificateFingerprint == fingerprint) {
            "电脑证书已变化。请先在电脑上核实，原授权已保留。"
        }
    }

    private companion object {
        const val STORAGE_KEY = "my-host-phone-grants-v1"
        const val CREDENTIALS_KEY = "my-host-phone-grant-credentials-v1"
    }
}

internal data class MyHostPhoneConfig(
    val ownerId: String,
    val bridgeUrl: String,
    val bridgeToken: String,
    val clientId: String,
    val publicKey: String? = null,
) {
    init {
        require(ownerId.isNotBlank() && ownerId.length <= 256)
        require(bridgeUrl.isNotBlank())
        require(clientId.isNotBlank() && clientId.length <= 256)
    }

    fun identity() = MyHostPhoneContract.Identity(ownerId, clientId, publicKey)

    fun json() = JSONObject()
        .put("ownerId", ownerId)
        .put("bridgeUrl", bridgeUrl)
        .put("bridgeToken", bridgeToken)
        .put("clientId", clientId)
        .put("publicKey", publicKey ?: JSONObject.NULL)

    companion object {
        fun decode(value: JSONObject): MyHostPhoneConfig = MyHostPhoneConfig(
            ownerId = value.getString("ownerId"),
            bridgeUrl = value.getString("bridgeUrl"),
            bridgeToken = value.getString("bridgeToken"),
            clientId = value.getString("clientId"),
            publicKey = value.optString("publicKey").takeIf(String::isNotBlank),
        )
    }
}

internal class MyHostPhoneConfigStore(private val storage: NativeSessionStorage) {
    fun read(): MyHostPhoneConfig? = storage.read(KEY)?.let { raw ->
        runCatching { MyHostPhoneConfig.decode(JSONObject(raw)) }.getOrNull()
    }

    fun save(config: MyHostPhoneConfig) = storage.write(KEY, config.json().toString())

    fun clear() = storage.remove(KEY)

    private companion object {
        const val KEY = "my-host-phone-config-v1"
    }
}

/**
 * Routes the two stable Phone grant operations through the local grant secret.
 * The older server-side bridge is retained only when no local Phone grant
 * credential exists; a direct Phone grant never silently falls back for reads.
 */
private class MyHostPhoneGrantAwareTransport(
    private val fallback: MyHostPhoneBridgeTransport?,
    private val grants: MyHostPhoneGrantStore,
) : MyHostPhoneBridgeTransport {
    override suspend fun request(
        method: String,
        path: String,
        query: Map<String, String>,
        body: JSONObject?,
    ): JSONObject {
        val match = Regex("^/v1/phone/grants/([A-Za-z0-9_-]{1,128})/request$").matchEntire(path)
        val grantId = match?.groupValues?.getOrNull(1)
        val operationPath = body?.optString("path").orEmpty()
        if (grantId != null && operationPath in setOf("/v1/replies", "/v1/replies/status")) {
            val credential = grants.credentialByGrantId(grantId)
            val grant = grants.snapshot().firstOrNull { it.grantId == grantId }
            if (credential != null && grant != null) {
                val channel = MyHostGrantChannel.restored(
                    grant,
                    credential.secret,
                    OkHttpMyHostGrantExchange(credential.origin, credential.certificateFingerprint),
                )
                return channel.request(method, path, query, body)
            }
        }
        return fallback?.request(method, path, query, body)
            ?: throw MyHostPhoneUnavailableError(501)
    }
}

/**
 * Account and bridge bootstrap owned by the Android installation.
 *
 * It persists only the installation identity, bridge configuration and grants in
 * the encrypted local storage. Host tokens are never copied into MobileSession
 * metadata or exposed to Compose.
 */
internal class MyHostPhoneRuntime(
    private val storage: NativeSessionStorage,
) {
    private val configStore = MyHostPhoneConfigStore(storage)
    val grants = MyHostPhoneGrantStore(storage)
    private var config: MyHostPhoneConfig? = configStore.read()

    fun configured(): Boolean = config != null

    fun currentConfig(): MyHostPhoneConfig? = config

    fun configure(ownerId: String, bridgeUrl: String, bridgeToken: String): MyHostPhoneConfig {
        require(grants.snapshot().none { grants.credentialByGrantId(it.grantId) != null }) {
            "已添加局域网电脑，不能切换到旧连接方式"
        }
        val previous = config
        val normalizedOwnerId = ownerId.trim()
        val normalizedBridgeUrl = bridgeUrl.trim().trimEnd('/')
        val next = MyHostPhoneConfig(
            ownerId = normalizedOwnerId,
            bridgeUrl = normalizedBridgeUrl,
            bridgeToken = bridgeToken,
            clientId = previous?.clientId ?: "android-" + java.util.UUID.randomUUID().toString(),
            publicKey = previous?.publicKey ?: installationPublicKey(),
        )
        if (previous == null ||
            previous.ownerId != next.ownerId ||
            previous.bridgeUrl.trimEnd('/') != next.bridgeUrl
        ) {
            grants.replace(emptyList())
        }
        configStore.save(next)
        config = next
        return next
    }

    fun clear() {
        configStore.clear()
        config = null
        grants.replace(emptyList())
    }

    /**
     * Restore the last known local state after a failed pairing attempt.
     *
     * Pairing is a remote write. A timeout or a rejected code must not leave a
     * previously usable account/bridge configuration half-replaced on disk.
     */
    internal fun restore(previous: MyHostPhoneConfig?, previousGrants: List<MyHostPhoneContract.Grant>) {
        if (previous == null) {
            clear()
            return
        }
        configStore.save(previous)
        config = previous
        grants.replace(previousGrants)
    }

    fun agent(): MyHostPhoneAgentClient? {
        val current = config ?: return null
        val fallback = current.bridgeToken.takeIf(String::isNotBlank)?.let {
            OkHttpMyHostPhoneBridgeTransport(current.bridgeUrl, it)
        }
        val transport = MyHostPhoneGrantAwareTransport(fallback, grants)
        return MyHostPhoneAgentClient(MyHostPhoneBridgeClient(current.identity(), transport), grants)
    }

    suspend fun pair(code: String, name: String): MyHostPhoneContract.Grant =
        checkNotNull(agent()) { "请先配置 My Host 账号和连接地址" }.pair(code, name)

    suspend fun refresh(): List<MyHostPhoneContract.Grant> =
        checkNotNull(agent()) { "请先配置 My Host 账号和连接地址" }.refresh()

    /**
     * Claim the current Host's confirmed one-time code. The Host returns the
     * owner/client identity and target; none of those values come from the UI.
     */
    suspend fun claimDirect(
        bridgeUrl: String,
        code: String,
        checkComputer: (String) -> Unit = {},
    ): MyHostPhoneContract.Grant {
        require(config?.bridgeToken.isNullOrBlank() || grants.snapshot().isEmpty()) {
            "请先移除旧连接，再添加局域网电脑"
        }
        val origin = CodexEndpoints.local(bridgeUrl)
        val descriptor = CodexDiscoveryAPI.discoverForConnection(origin)
        checkComputer(descriptor.target.hostId)
        grants.checkKnownComputer(descriptor.target, descriptor.fingerprint)
        val channel = MyHostGrantChannel.claim(
            OkHttpMyHostGrantExchange(origin, descriptor.fingerprint),
            expected = descriptor.target,
            code = code,
        )
        val next = MyHostPhoneConfig(
            ownerId = channel.grant.ownerId,
            bridgeUrl = origin,
            bridgeToken = "",
            clientId = channel.grant.clientId,
        )
        configStore.save(next)
        config = next
        grants.putCredential(
            channel.grant,
            origin,
            descriptor.fingerprint,
            channel.secretForPersistence(),
        )
        grants.pruneCredentials()
        return channel.grant
    }

    companion object {
        fun from(storage: NativeSessionStorage): MyHostPhoneRuntime = MyHostPhoneRuntime(storage)
    }

    private fun installationPublicKey(): String = runCatching {
        val alias = "my-host-phone-install-v1"
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!keyStore.containsAlias(alias)) {
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                initialize(
                    KeyGenParameterSpec.Builder(
                        alias,
                        KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
                    )
                        .setDigests(KeyProperties.DIGEST_SHA256)
                        .build(),
                )
            }.generateKeyPair()
        }
        val publicKey = requireNotNull(keyStore.getCertificate(alias)?.publicKey) { "Android 安装公钥不可用" }
        Base64.encodeToString(publicKey.encoded, Base64.NO_WRAP)
    }.getOrElse { throw IllegalStateException("无法创建 Android 安装级授权密钥", it) }
}

class MyHostPhoneAgentClient internal constructor(
    private val bridge: MyHostPhoneBridgeClient,
    private val grants: MyHostPhoneGrantStore,
) : AgentReads, AgentCommands {
    private val directGrantRoutes = setOf("/v1/replies", "/v1/replies/status")

    private fun requireDirectGrantRoute(grant: MyHostPhoneContract.Grant, path: String) {
        if (grants.credentialByGrantId(grant.grantId) == null || path in directGrantRoutes) return
        val requiredCapability = when (path) {
            "/v1/workspace" -> "workspace.read"
            "/v1/history", "/v1/threads/search-history" -> "history.read"
            "/v1/events" -> "events.read"
            else -> null
        }
        if (requiredCapability != null && requiredCapability !in grant.capabilities) {
            throw HostReadError(
                "当前 My Host 手机授权缺少 $requiredCapability 权限，无法读取对应数据",
                transient = false,
            )
        }
        throw HostReadError(
            "My Host 当前 Phone grant 尚未提供此操作接口",
            transient = false,
        )
    }

    private fun scope(client: MobileClient): TargetScope =
        client.scope ?: throw HostReadError("My Host 电脑目标尚未就绪")

    private fun targetQuery(client: MobileClient, extra: JSONObject = JSONObject()): JSONObject {
        val target = scope(client)
        require(target.hostId == client.id) { "My Host 电脑身份不匹配" }
        return JSONObject(extra.toString())
            .put("hostId", client.id)
            .put("target", CodexCommandCodec.target(target).toString())
    }

    private suspend fun readGrant(client: MobileClient): MyHostPhoneContract.Grant {
        if (client.mode != "my-host-phone") throw HostReadError("当前连接不是 My Host 手机授权")
        val target = scope(client)
        val grant = grants.get(target.hostId) ?: throw HostReadError("这台电脑尚未完成本机授权", transient = false)
        val hasLocalGrantCredential = grants.credential(target.hostId)?.grantId == grant.grantId
        if (client.readerId != null && client.readerId != grant.grantId) {
            throw HostReadError("此电脑授权已更新，请重新选择电脑", transient = false)
        }
        if (!hasLocalGrantCredential &&
            (grant.ownerId != bridge.identity.ownerId || grant.clientId != bridge.identity.clientId)
        ) {
            throw HostReadError("My Host 账号或 Android 安装身份已变化，请重新验证电脑授权", transient = false)
        }
        if (!MyHostPhoneContract.sameTarget(grant.target, target)) throw HostReadError("My Host 电脑运行目标已变化，请重新配对")
        return grant
    }

    private suspend fun commandGrant(client: MobileClient): MyHostPhoneContract.Grant =
        try {
            readGrant(client)
        } catch (error: HostReadError) {
            throw CodexCommandError(error.message ?: "My Host 手机授权无效", 403, error, appOwnedCopy = true)
        }

    private suspend fun rpc(
        client: MobileClient,
        path: String,
        query: JSONObject = JSONObject(),
        body: JSONObject? = null,
    ): JSONObject {
        val grant = readGrant(client)
        requireDirectGrantRoute(grant, path)
        if (body != null && !grant.canControl) {
            throw CodexCommandError("当前电脑仅可查看", 403, appOwnedCopy = true)
        }
        return bridge.rpc(grant, path, targetQuery(client, query), body)
    }

    private suspend fun command(
        client: MobileClient,
        path: String,
        query: JSONObject = JSONObject(),
        body: JSONObject,
        definition: String,
    ) {
        val value = CodexCommandCodec.validate(rpc(client, path, query, body), definition)
        require(value.optBoolean("ok", false)) { "电脑没有完成此操作" }
    }

    override suspend fun workspace(
        client: MobileClient,
        projectCursor: String?,
        threadCursor: String?,
    ): MobileWorkspace {
        val query = JSONObject()
        projectCursor?.let { query.put("projectCursor", it) }
        threadCursor?.let { query.put("threadCursor", it) }
        val result = HostReadCodec.workspace(rpc(client, "/v1/workspace", query).toString())
        require(result.hostId == client.id && result.scope?.let { MyHostPhoneContract.sameTarget(it, scope(client)) } == true) {
            "My Host 工作区身份不匹配"
        }
        return result
    }

    override suspend fun history(client: MobileClient, threadId: String, cursor: String?): MobileHistory {
        val query = JSONObject().put("threadId", threadId).put("window", "latest-v1")
        cursor?.let { query.put("cursor", it) }
        val result = HostReadCodec.history(rpc(client, "/v1/history", query).toString())
        require(result.hostId == client.id && result.threadId == threadId &&
            result.scope?.let { MyHostPhoneContract.sameTarget(it, scope(client)) } == true) {
            "My Host 历史身份不匹配"
        }
        return result
    }

    override suspend fun searchHistory(client: MobileClient, threadId: String, cursor: String?): MobileHistory {
        val query = JSONObject().put("threadId", threadId)
        cursor?.let { query.put("cursor", it) }
        val result = HostReadCodec.history(rpc(client, "/v1/threads/search-history", query).toString())
        require(result.hostId == client.id && result.threadId == threadId &&
            result.scope?.let { MyHostPhoneContract.sameTarget(it, scope(client)) } == true) { "My Host 搜索历史身份不匹配" }
        return result
    }

    override suspend fun models(client: MobileClient): List<CodexModel> =
        CodexCommandCodec.models(rpc(client, "/v1/models"))

    override suspend fun events(client: MobileClient, threadId: String, epoch: String, cursor: Long): EventBatch {
        require(cursor >= 0L) { "事件游标无效" }
        return CodexCommandCodec.events(
            rpc(
                client,
                "/v1/events",
                JSONObject()
                    .put("threadId", threadId)
                    .put("window", "latest-v1")
                    .put("epoch", epoch)
                    .put("after", cursor),
            ),
        ).also { batch ->
            require(batch.hostId == client.id && batch.snapshots.all { it.threadId == threadId }) {
                "My Host 事件身份不匹配"
            }
        }
    }

    override suspend fun send(client: MobileClient, intent: ReplyIntent): DeliveryReceipt {
        require(intent.hostId == client.id) { "消息目标电脑不匹配" }
        return CodexCommandCodec.receipt(rpc(client, "/v1/replies", body = intent.body())).also {
            require(it.hostId == client.id && it.threadId == intent.threadId && it.operationId == intent.operationId) {
                "My Host 消息回执目标不匹配"
            }
        }
    }

    override suspend fun receipt(client: MobileClient, threadId: String, operationId: String): DeliveryReceipt {
        val grant = readGrant(client)
        val value = if (grants.credentialByGrantId(grant.grantId) != null) {
            val inspection = bridge.receipt(grant, threadId, operationId)
            if (inspection.getString("status") != "accepted")
                throw HostReadError("My Host 尚未确认原操作回执，请继续查询原操作号", transient = true)
            inspection.optJSONObject("receipt")
                ?: throw HostReadError("My Host 尚未确认原操作回执，请继续查询原操作号", transient = true)
        } else {
            rpc(client, "/v1/receipts", JSONObject().put("threadId", threadId).put("id", operationId))
        }
        return CodexCommandCodec.receipt(value).also {
            require(it.hostId == client.id && it.threadId == threadId && it.operationId == operationId) {
                "My Host 原操作号回执不匹配"
            }
        }
    }

    override suspend fun replyDeliveryStatus(client: MobileClient, threadId: String, operationId: String): JSONObject {
        require(threadId.isNotBlank() && operationId.isNotBlank()) { "原操作号检查参数无效" }
        val grant = commandGrant(client)
        val response = bridge.rpc(
            grant,
            "/v1/replies/status",
            targetQuery(client, JSONObject().put("threadId", threadId).put("id", operationId)),
        )
        val inspection = response.optJSONObject("replyInspection") ?: response
        return MyHostPhoneContract.requireReceipt(inspection, grant, threadId, operationId)
    }

    override suspend fun createThread(client: MobileClient, projectId: String?, operationId: String): MobileThread {
        val body = JSONObject()
            .put("hostId", client.id)
            .put("clientOperationId", operationId)
            .put("projectId", projectId ?: JSONObject.NULL)
        val thread = HostReadCodec.thread(CodexCommandCodec.validate(rpc(client, "/v1/threads", body = body), "thread"))
        require(thread.hostId == client.id && thread.projectId == projectId) { "My Host 新建对话归属不匹配" }
        return thread
    }

    override suspend fun prepareCreation(client: MobileClient, intent: CreationIntent): DesktopCreation {
        require(intent.hostId == client.id) { "新建意图目标电脑不匹配" }
        return CodexCommandCodec.creation(
            rpc(client, "/v1/desktop/creations", body = intent.body()),
        ).also {
            require(it.hostId == client.id && it.operationId == intent.operationId && it.projectId == intent.projectId &&
                it.uploaded.all { id -> intent.files.any { file -> file.id == id } }) {
                "My Host 新建回执与原意图不匹配"
            }
        }
    }

    override suspend fun creation(client: MobileClient, operationId: String, inspectOnly: Boolean): DesktopCreation =
        CodexCommandCodec.creation(
            rpc(client, if (inspectOnly) "/v1/desktop/creation-receipts" else "/v1/desktop/creations",
                JSONObject().put("id", operationId)),
        ).also { require(it.hostId == client.id && it.operationId == operationId) { "My Host 新建查单回执不匹配" } }

    override suspend fun submitCreation(client: MobileClient, operationId: String): DesktopCreation =
        CodexCommandCodec.creation(
            rpc(
                client,
                "/v1/desktop/creations/submit",
                body = JSONObject().put("hostId", client.id).put("clientOperationId", operationId),
            ),
        ).also { require(it.hostId == client.id && it.operationId == operationId) { "My Host 新建提交回执不匹配" } }

    override suspend fun detachCreation(client: MobileClient, operationId: String): DesktopCreation =
        CodexCommandCodec.creation(
            rpc(
                client,
                "/v1/desktop/creations/detach",
                body = JSONObject()
                    .put("hostId", client.id)
                    .put("clientOperationId", operationId)
                    .put("acknowledgeUncertain", true),
            ),
        ).also { require(it.hostId == client.id && it.operationId == operationId) { "My Host 新建解绑回执不匹配" } }

    override suspend fun open(
        client: MobileClient,
        threadId: String,
        operationId: String,
        queryOnly: Boolean,
    ): DesktopOpen {
        val result = CodexCommandCodec.open(
            rpc(
                client,
                if (queryOnly) "/v1/desktop/open-status" else "/v1/desktop/open",
                if (queryOnly) JSONObject().put("threadId", threadId).put("id", operationId) else JSONObject(),
                if (queryOnly) null else JSONObject()
                    .put("hostId", client.id)
                    .put("threadId", threadId)
                    .put("clientOperationId", operationId),
            ),
        )
        require(result.hostId == client.id && result.threadId == threadId && result.operationId == operationId) {
            "My Host 打开回执不匹配"
        }
        return result
    }

    override suspend fun stop(client: MobileClient, threadId: String, turnId: String) {
        command(
            client,
            "/v1/stop",
            body = JSONObject().put("hostId", client.id).put("threadId", threadId).put("turnId", turnId),
            definition = "stopRequest",
        )
    }

    override suspend fun executeQueue(client: MobileClient, threadId: String, operationId: String, expectedTurnId: String?) {
        val body = JSONObject().put("hostId", client.id).put("threadId", threadId).put("clientMessageId", operationId)
        expectedTurnId?.let { body.put("expectedTurnId", it) }
        command(client, "/v1/queue/execute", body = body, definition = "executeQueueRequest")
    }

    override suspend fun cancelQueue(client: MobileClient, threadId: String, operationId: String) {
        command(
            client,
            "/v1/queue/cancel",
            body = JSONObject().put("hostId", client.id).put("threadId", threadId).put("clientMessageId", operationId),
            definition = "cancelQueueRequest",
        )
    }

    override suspend fun answer(
        client: MobileClient,
        threadId: String,
        turnId: String,
        approvalId: String,
        decision: String,
        answers: Map<String, List<String>>,
    ) {
        command(
            client,
            "/v1/approvals",
            body = JSONObject()
                .put("hostId", client.id)
                .put("threadId", threadId)
                .put("turnId", turnId)
                .put("approvalId", approvalId)
                .put("decision", decision)
                .put("answers", JSONObject(answers.mapValues { JSONArray(it.value) })),
            definition = "approvalRequest",
        )
    }

    override suspend fun uploadCreation(client: MobileClient, operationId: String, file: CreationFile, bytes: ByteArray) {
        // The Phone bridge currently has only a JSON RPC contract. Refusing here
        // prevents a caller from silently base64-encoding or replaying a binary
        // upload under an uncertain operation.
        throw CodexCommandError(
            "My Host 尚未冻结新建附件的二进制上传契约",
            501,
            appOwnedCopy = true,
        )
    }

    override suspend fun upload(client: MobileClient, threadId: String, file: CreationFile, bytes: ByteArray): MobileFile =
        throw CodexCommandError("My Host 尚未冻结消息附件的二进制上传契约", 501, appOwnedCopy = true)

    override suspend fun resolveMessageFile(
        client: MobileClient,
        threadId: String,
        messageId: String,
        reference: String,
    ): MobileFile = throw CodexCommandError("My Host 附件读取契约尚未接入", 501, appOwnedCopy = true)

    override suspend fun downloadResource(client: MobileClient, file: MobileFile, cache: java.io.File): java.io.File =
        throw CodexCommandError("My Host 附件下载契约尚未接入", 501, appOwnedCopy = true)

    internal suspend fun refresh(grantsForClient: Boolean = true): List<MyHostPhoneContract.Grant> {
        val values = if (grantsForClient) bridge.authorizations() else emptyList()
        grants.replace(values)
        return values
    }

    internal suspend fun pair(code: String, name: String): MyHostPhoneContract.Grant =
        bridge.pair(code, name).also(grants::put)

    suspend fun rename(client: MobileClient, name: String) {
        val grant = readGrant(client)
        bridge.rename(grant, name)
        grants.put(grant.copy(name = name.trim()))
    }

    suspend fun revoke(client: MobileClient) {
        val grant = readGrant(client)
        bridge.revoke(grant)
        grants.remove(grant.target.hostId)
    }
}
