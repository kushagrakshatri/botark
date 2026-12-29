package com.qybaihe.botark.service

import com.qybaihe.botark.tr
import android.os.Build
import com.qybaihe.botark.model.BotDeleteResponse
import com.qybaihe.botark.model.CreateRoomApiResponse
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.DecideDecisionApiResponse
import com.qybaihe.botark.model.DecideDecisionRequest
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.DotGoalResponse
import com.qybaihe.botark.model.ExecuteIdeaCardResponse
import com.qybaihe.botark.model.GrokScheduleToggleResponse
import com.qybaihe.botark.model.HarkCardActionResponse
import com.qybaihe.botark.model.HarkPanelAppResponse
import com.qybaihe.botark.model.HarkStyleSheetResponse
import com.qybaihe.botark.model.MOBILE_CLIENT_CAPABILITIES
import com.qybaihe.botark.model.MobileOutboundAttachment
import com.qybaihe.botark.model.MobileWsEnvelope
import com.qybaihe.botark.model.MuseFeedActionResponse
import com.qybaihe.botark.model.PairApiResponse
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.PairingPayload
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.PromptTemplatesApiResponse
import com.qybaihe.botark.model.RoomDeleteResponse
import com.qybaihe.botark.model.RoomPinResponse
import com.qybaihe.botark.model.RoomRenameResponse
import com.qybaihe.botark.model.SnapshotFetchResult
import com.qybaihe.botark.model.StopLiveRunApiResponse
import com.qybaihe.botark.model.SyncedFilePreviewResponse
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.model.SyncedSurfacesResponse
import com.qybaihe.botark.model.TranscriptExportApiResponse
import com.qybaihe.botark.model.WorkspaceSnapshot
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

class DesktopBridgeException(
    message: String,
    val unauthorized: Boolean = false,
    val code: String? = null
) : Exception(message)

@Serializable
private data class PairRequestBody(
    val pairToken: String,
    val deviceName: String,
    val deviceModel: String
)

@Serializable
private data class SendMessageBody(
    val text: String,
    val clientMessageId: String,
    val attachments: List<MobileOutboundAttachment>? = null,
    val routingMode: String? = null
)

@Serializable
private data class ResolveRoomApprovalBody(
    val approvalId: String,
    val approved: Boolean,
    val option: String? = null,
    val note: String? = null
)

@Serializable
private data class ApprovalDecisionBody(
    val platformId: String,
    val decision: String
)

@Serializable
private data class SnapshotApiResponse(
    val ok: Boolean = false,
    val snapshot: WorkspaceSnapshot? = null,
    val capabilities: List<String>? = null,
    val snapshotRevision: Long? = null,
    val snapshotEpoch: String? = null
)

@Serializable
private data class SendConclusionBody(val messageId: String)

@Serializable
private data class RoomPinBody(val pinned: Boolean? = null)

@Serializable
private data class RoomRenameBody(val title: String)

@Serializable
private data class ExecuteIdeaCardBody(
    val accountId: String,
    val ideaCardId: String
)

@Serializable
private data class HarkCardActionBody(
    val accountId: String,
    val botId: String? = null,
    val cardId: String,
    val kind: String,
    val prompt: String? = null
)

@Serializable
private data class HarkPanelAppBody(
    val accountId: String,
    val cardId: String,
    val action: String? = null,
    val input: JsonElement? = null
)

@Serializable
private data class MuseFeedActionBody(
    val accountId: String,
    val kind: String,
    val unitId: String? = null,
    val reaction: String? = null,
    val prompt: String? = null,
    val ideaId: String? = null,
    val feedback: String? = null
)

@Serializable
private data class GrokScheduleToggleBody(
    val accountId: String,
    val agentId: String,
    val automationId: String,
    val isEnabled: Boolean,
    val isRoutine: Boolean? = null
)

@Serializable
private data class DotGoalBody(
    val accountId: String,
    val goal: String
)

@Serializable
private data class WsHelloFrame(val type: String, val capabilities: List<String>)

@Serializable
private data class DesktopCommandResponse(val messageId: String? = null, val message: String? = null)

class DesktopBridgeClient internal constructor(private val client: OkHttpClient) {
    constructor() : this(
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    )

    companion object {
        /**
         * Advertised to the desktop (HTTP `caps` query and WS `hello`):
         * - `orca-platform-v1`: decodes Orca bots/accounts/room members.
         * - `room-create-v1`: creates collaboration rooms when echoed back.
         * - `decisions-v1` + `secret-input-v1`: unified Decision Inbox quick replies
         *   and masked DS Bot secret input.
         * - `extended-platforms-v1`: decodes Qwen/Doubao/Gemini/Today platforms.
         * - `room-memory-v1`: decodes room `memory` / `promptBudget` / `branchOrigin` / `references`.
         * - `snapshot-patch-v1`: applies `snapshot_patch` deltas with epoch/revision checks.
         * - `live-runs-v1`: decodes `activeRuns` and stops live runs via `/live-runs/:runId/stop`.
         */
        val CLIENT_CAPABILITIES: List<String> = MOBILE_CLIENT_CAPABILITIES
        const val CAPS_QUERY = "caps=orca-platform-v1,room-create-v1,decisions-v1,secret-input-v1,extended-platforms-v1,room-memory-v1,snapshot-patch-v1,live-runs-v1"
        const val WS_PING_INTERVAL_SECONDS = 15L

        /** Surface-safe close summary: never includes URLs, tokens, or LAN IPs from exception messages. */
        internal fun describeWebSocketDisconnect(
            closeCode: Int,
            closeReason: String? = null,
            error: Throwable? = null,
            httpStatus: Int? = null
        ): String {
            val label = when (closeCode) {
                1000 -> " (normal)"
                1001 -> " (going away)"
                1002 -> " (protocol error)"
                1006 -> " (abnormal)"
                1007 -> " (invalid payload)"
                1008 -> " (policy violation)"
                1009 -> " (message too big)"
                1011 -> " (server error)"
                4001 -> " (revoked)"
                else -> ""
            }
            val parts = mutableListOf("close=$closeCode$label")
            if (httpStatus != null) parts.add("HTTP $httpStatus")
            if (error != null) parts.add(error.javaClass.simpleName)
            if (closeReason == "Revoked" || closeReason == "client_disconnect") parts.add(closeReason)
            return parts.joinToString(" · ")
        }
    }

    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private val probeClient = OkHttpClient.Builder()
        .connectTimeout(2500, TimeUnit.MILLISECONDS)
        .readTimeout(2500, TimeUnit.MILLISECONDS)
        .build()

    // Dedicated WS client: HTTP readTimeout(30s) must never kill an idle live socket,
    // and 15s protocol pings align with the desktop heartbeat (#210).
    internal val wsClient: OkHttpClient = client.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(WS_PING_INTERVAL_SECONDS, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var activeSocket: WebSocket? = null

    /**
     * Probes all LAN / Hotspot / Tailscale IPs in parallel and returns the first healthy host.
     */
    suspend fun probeBestHost(hosts: List<String>, port: Int): String? = coroutineScope {
        val candidates = hosts.distinct()
        val deferred = candidates.map { host ->
            async(Dispatchers.IO) {
                val req = Request.Builder()
                    .url("http://$host:$port/api/mobile/v1/ping")
                    .get()
                    .build()
                runCatching {
                    probeClient.newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) return@use null
                        val body = resp.body?.string().orEmpty()
                        val obj = json.decodeFromString<JsonObject>(body)
                        if (obj["ok"]?.jsonPrimitive?.booleanOrNull == true) host else null
                    }
                }.getOrNull()
            }
        }
        deferred.awaitAll().firstOrNull { it != null }
    }

    // NOTE: the bridge scheme is intentionally always plain http/ws here.
    // Guessing TLS from the port number was removed at maintainer request;
    // an explicit scheme from pairing will land in a dedicated PR.

    internal fun pairUrl(host: String, port: Int): String =
        "http://$host:$port/api/mobile/v1/pair?$CAPS_QUERY"

    internal fun snapshotUrl(desktop: PairedDesktopInfo): String =
        "http://${desktop.activeHost}:${desktop.port}/api/mobile/v1/snapshot?$CAPS_QUERY"

    internal fun webSocketUrl(desktop: PairedDesktopInfo): String =
        "ws://${desktop.activeHost}:${desktop.port}/api/mobile/v1/ws?token=${desktop.deviceToken}&$CAPS_QUERY"

    // `?caps=` is required on POST /rooms too: the desktop filters the 201 room echo
    // (extended-platform member platformIds, memory, promptBudget) by advertised caps.
    internal fun createRoomUrl(desktop: PairedDesktopInfo): String =
        "http://${desktop.activeHost}:${desktop.port}/api/mobile/v1/rooms?$CAPS_QUERY"

    internal fun helloFrame(): String =
        json.encodeToString(WsHelloFrame(type = "hello", capabilities = CLIENT_CAPABILITIES))

    internal fun decisionUrl(desktop: PairedDesktopInfo, decisionId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/decisions")
            .addPathSegment(decisionId)
            .addPathSegment("decide")
            .build()
            .toString()

    internal fun stopLiveRunUrl(desktop: PairedDesktopInfo, runId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/live-runs")
            .addPathSegment(runId)
            .addPathSegment("stop")
            .build()
            .toString()

    internal fun promptTemplatesUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/prompt-templates")
            .build()
            .toString()

    // `?caps=` is required on /export: the desktop derives `allowedPlatforms` from the
    // per-request caps (or X-Botark-Capabilities) and 404s Orca / Qwen / Doubao /
    // Today / Gemini bots when the client does not advertise those platforms.
    internal fun exportBotUrl(desktop: PairedDesktopInfo, botId: String, format: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/bots")
            .addPathSegment(botId)
            .addPathSegment("export")
            .addQueryParameter("format", format)
            .addQueryParameter("caps", CLIENT_CAPABILITIES.joinToString(","))
            .build()
            .toString()

    internal fun exportRoomUrl(desktop: PairedDesktopInfo, roomId: String, format: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("export")
            .addQueryParameter("format", format)
            .addQueryParameter("caps", CLIENT_CAPABILITIES.joinToString(","))
            .build()
            .toString()

    internal fun goalDoneUrl(desktop: PairedDesktopInfo, roomId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("goal-done")
            .build()
            .toString()

    internal fun goalContinueUrl(desktop: PairedDesktopInfo, roomId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("goal-continue")
            .build()
            .toString()

    internal fun roomPeerRetryUrl(desktop: PairedDesktopInfo, roomId: String, botId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("peers")
            .addPathSegment(botId)
            .addPathSegment("retry")
            .build()
            .toString()

    internal fun roomPeerSkipUrl(desktop: PairedDesktopInfo, roomId: String, botId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("peers")
            .addPathSegment(botId)
            .addPathSegment("skip")
            .build()
            .toString()

    internal fun roomApprovalUrl(desktop: PairedDesktopInfo, roomId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("approval")
            .build()
            .toString()

    internal fun roomPinUrl(desktop: PairedDesktopInfo, roomId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("pin")
            .build()
            .toString()

    internal fun roomRenameUrl(desktop: PairedDesktopInfo, roomId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .addPathSegment("rename")
            .build()
            .toString()

    internal fun roomDeleteUrl(desktop: PairedDesktopInfo, roomId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/rooms")
            .addPathSegment(roomId)
            .build()
            .toString()

    internal fun botDeleteUrl(desktop: PairedDesktopInfo, botId: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/bots")
            .addPathSegment(botId)
            .build()
            .toString()

    internal fun surfacesUrl(desktop: PairedDesktopInfo, section: String = "all"): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces")
            .addQueryParameter("section", section)
            .build()
            .toString()

    internal fun executeIdeaCardUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/idea-cards/execute")
            .build()
            .toString()

    internal fun filePreviewUrl(
        desktop: PairedDesktopInfo,
        provider: String,
        accountId: String? = null,
        path: String? = null,
        artifactId: String? = null,
        name: String? = null,
        mimeType: String? = null,
        agentId: String? = null
    ): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/file-preview")
            .addQueryParameter("provider", provider)
            .apply {
                accountId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("accountId", it) }
                agentId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("agentId", it) }
                path?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("path", it) }
                artifactId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("artifactId", it) }
                name?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("name", it) }
                mimeType?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("mimeType", it) }
            }
            .build()
            .toString()

    internal fun harkCardActionUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/hark-card-action")
            .build()
            .toString()

    internal fun harkPanelAppUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/hark-panel-app")
            .build()
            .toString()

    internal fun harkStyleSheetUrl(desktop: PairedDesktopInfo, url: String): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/hark-stylesheet")
            .addQueryParameter("url", url.trim())
            .build()
            .toString()

    internal fun museFeedActionUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/muse-feed-action")
            .build()
            .toString()

    internal fun grokScheduleToggleUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/grok-schedule-toggle")
            .build()
            .toString()

    internal fun dotGoalUrl(desktop: PairedDesktopInfo): String =
        HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1/surfaces/dot-goal")
            .build()
            .toString()

    suspend fun pair(
        payload: PairingPayload
    ): Triple<PairedDesktopInfo, WorkspaceSnapshot, List<DirectHermesCredential>> = withContext(Dispatchers.IO) {
        val activeHost = probeBestHost(payload.hosts, payload.port)
            ?: throw DesktopBridgeException(
                tr("无法连接电脑端（${payload.hosts.joinToString(", ")}），请确认在同一 Wi-Fi / Tailscale 下")
            )

        val deviceName = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()
        val bodyJson = json.encodeToString(
            PairRequestBody(
                pairToken = payload.token,
                deviceName = deviceName.ifBlank { "Android" },
                deviceModel = "Android ${Build.VERSION.RELEASE}"
            )
        )

        val req = Request.Builder()
            .url(pairUrl(activeHost, payload.port))
            .post(bodyJson.toRequestBody(jsonMedia))
            .build()

        val respBody = client.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val parsed = runCatching { json.decodeFromString<PairApiResponse>(raw) }.getOrNull()
                ?: throw DesktopBridgeException(tr("电脑端返回数据无效（HTTP ${resp.code}）"))
            if (!resp.isSuccessful || !parsed.ok || parsed.deviceId.isNullOrBlank() || parsed.deviceToken.isNullOrBlank()) {
                throw DesktopBridgeException(parsed.message?.let { tr(it) } ?: tr("配对失败（HTTP ${resp.code}）"))
            }
            parsed
        }

        val directCreds = respBody.directCredentialsEnc?.takeIf { it.isNotBlank() }?.let { enc ->
            runCatching {
                val plain = SyncCrypto.decryptAesGcmCombined(enc, payload.key).toString(Charsets.UTF_8)
                json.decodeFromString<List<DirectHermesCredential>>(plain)
            }.getOrDefault(emptyList())
        } ?: emptyList()

        val info = PairedDesktopInfo(
            deviceId = respBody.deviceId!!,
            deviceToken = respBody.deviceToken!!,
            hostName = respBody.hostName ?: payload.name,
            activeHost = activeHost,
            candidateHosts = payload.hosts,
            port = payload.port,
            fingerprint = respBody.fp ?: payload.fp,
            pairedAtMs = System.currentTimeMillis().toDouble(),
            serverCapabilities = respBody.capabilities
        )
        Triple(info, respBody.snapshot ?: WorkspaceSnapshot.EMPTY, directCreds)
    }

    suspend fun fetchSnapshot(desktop: PairedDesktopInfo): WorkspaceSnapshot =
        fetchSnapshotState(desktop).snapshot

    suspend fun fetchSnapshotState(desktop: PairedDesktopInfo): SnapshotFetchResult = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(snapshotUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()

        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("设备授权已失效，请重新扫码"), unauthorized = true)
            if (!resp.isSuccessful) throw DesktopBridgeException(tr("同步失败（HTTP ${resp.code}）"))
            val raw = resp.body?.string().orEmpty()
            val parsed = json.decodeFromString<SnapshotApiResponse>(raw)
            SnapshotFetchResult(
                snapshot = parsed.snapshot ?: WorkspaceSnapshot.EMPTY,
                capabilities = parsed.capabilities.orEmpty(),
                snapshotRevision = parsed.snapshotRevision,
                snapshotEpoch = parsed.snapshotEpoch
            )
        }
    }

    suspend fun sendMessage(
        desktop: PairedDesktopInfo,
        botId: String,
        text: String,
        clientMessageId: String,
        attachments: List<MobileOutboundAttachment> = emptyList()
    ): String? {
        val body = json.encodeToString(
            SendMessageBody(
                text = text,
                clientMessageId = clientMessageId,
                attachments = attachments.takeIf { it.isNotEmpty() }
            )
        )
        return postCommand(desktop, "bots", botId, "send", failure = tr("发送失败"), body = body.toRequestBody(jsonMedia))?.messageId
    }

    suspend fun stopGeneration(desktop: PairedDesktopInfo, botId: String) {
        postCommand(desktop, "bots", botId, "stop", failure = tr("停止生成失败"))
    }

    suspend fun startNewSession(desktop: PairedDesktopInfo, botId: String) {
        postCommand(desktop, "bots", botId, "new-session", failure = tr("新建会话失败"))
    }

    suspend fun sendRoomMessage(
        desktop: PairedDesktopInfo,
        roomId: String,
        text: String,
        clientMessageId: String,
        routingMode: String? = null
    ): String? {
        val validMode = routingMode?.takeIf { it == "auto" || it == "continue" || it == "team" || it == "new_goal" }
        val body = json.encodeToString(
            SendMessageBody(text = text, clientMessageId = clientMessageId, routingMode = validMode)
        )
        return postCommand(desktop, "rooms", roomId, "send", failure = tr("发送失败"), body = body.toRequestBody(jsonMedia))?.messageId
    }

    suspend fun stopRoom(desktop: PairedDesktopInfo, roomId: String) {
        postCommand(desktop, "rooms", roomId, "stop", failure = tr("停止协作失败"))
    }

    /** Retries a stuck, failed, or no-output peer in a team room (`POST /api/mobile/v1/rooms/{roomId}/peers/{botId}/retry`). */
    suspend fun retryRoomPeer(desktop: PairedDesktopInfo, roomId: String, botId: String) = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(roomPeerRetryUrl(desktop, roomId, botId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post("{}".toRequestBody(jsonMedia))
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) {
                throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: tr("重试成员失败（HTTP ${resp.code}）"))
            }
        }
    }

    /** Skips a stuck, failed, or no-output peer in a team room (`POST /api/mobile/v1/rooms/{roomId}/peers/{botId}/skip`). */
    suspend fun skipRoomPeer(desktop: PairedDesktopInfo, roomId: String, botId: String) = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(roomPeerSkipUrl(desktop, roomId, botId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post("{}".toRequestBody(jsonMedia))
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) {
                throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: tr("跳过成员失败（HTTP ${resp.code}）"))
            }
        }
    }

    /** Approves or denies a scoped pending approval in a team room (`POST /api/mobile/v1/rooms/{roomId}/approval`). */
    suspend fun resolveRoomApproval(
        desktop: PairedDesktopInfo,
        roomId: String,
        approvalId: String,
        approved: Boolean,
        option: String? = null,
        note: String? = null
    ) = withContext(Dispatchers.IO) {
        val body = json.encodeToString(
            ResolveRoomApprovalBody(
                approvalId = approvalId,
                approved = approved,
                option = option?.trim()?.takeIf { it.isNotEmpty() },
                note = note?.trim()?.takeIf { it.isNotEmpty() }
            )
        ).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(roomApprovalUrl(desktop, roomId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) {
                throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: tr("提交审批失败（HTTP ${resp.code}）"))
            }
        }
    }

    /** Marks a room's team goal as done (`POST /api/mobile/v1/rooms/{roomId}/goal-done`). */
    suspend fun markRoomGoalDone(desktop: PairedDesktopInfo, roomId: String) = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(goalDoneUrl(desktop, roomId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post("{}".toRequestBody(jsonMedia))
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) {
                throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: tr("标记完成失败（HTTP ${resp.code}）"))
            }
        }
    }

    /** Continues a paused or stalled room goal (`POST /api/mobile/v1/rooms/{roomId}/goal-continue`). */
    suspend fun continueRoomGoal(desktop: PairedDesktopInfo, roomId: String) = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(goalContinueUrl(desktop, roomId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post("{}".toRequestBody(jsonMedia))
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) {
                throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: tr("继续协作失败（HTTP ${resp.code}）"))
            }
        }
    }

    /** Pins or unpins a room (`POST /api/mobile/v1/rooms/{roomId}/pin`). */
    suspend fun setRoomPinned(
        desktop: PairedDesktopInfo,
        roomId: String,
        pinned: Boolean? = null
    ): RoomPinResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(RoomPinBody(pinned = pinned)).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(roomPinUrl(desktop, roomId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<RoomPinResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("更新置顶状态失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Renames a room (`POST /api/mobile/v1/rooms/{roomId}/rename`). */
    suspend fun renameRoom(
        desktop: PairedDesktopInfo,
        roomId: String,
        title: String
    ): RoomRenameResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(RoomRenameBody(title = title.trim())).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(roomRenameUrl(desktop, roomId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<RoomRenameResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("重命名会话失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Deletes a room (`DELETE /api/mobile/v1/rooms/{roomId}`). */
    suspend fun deleteRoom(
        desktop: PairedDesktopInfo,
        roomId: String
    ): RoomDeleteResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(roomDeleteUrl(desktop, roomId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .delete()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<RoomDeleteResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("删除会话失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Deletes a desktop-synced bot (`DELETE /api/mobile/v1/bots/{botId}`). */
    suspend fun deleteBot(
        desktop: PairedDesktopInfo,
        botId: String
    ): BotDeleteResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(botDeleteUrl(desktop, botId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .delete()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<BotDeleteResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("移除智能体失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Fetches unified Hark / Muse / BotArk surfaces (`GET /api/mobile/v1/surfaces`). */
    suspend fun fetchSurfaces(
        desktop: PairedDesktopInfo,
        section: String = "all"
    ): SyncedSurfacesResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(surfacesUrl(desktop, section))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<SyncedSurfacesResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("加载首页内容失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Executes a Muse Idea Card (`POST /api/mobile/v1/surfaces/idea-cards/execute`). */
    suspend fun executeIdeaCard(
        desktop: PairedDesktopInfo,
        accountId: String,
        ideaCardId: String
    ): ExecuteIdeaCardResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(
            ExecuteIdeaCardBody(accountId = accountId, ideaCardId = ideaCardId)
        ).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(executeIdeaCardUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<ExecuteIdeaCardResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("执行任务卡片失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Fetches a Muse / Grok / Dot / Hark / BotArk file or artifact preview (`GET /api/mobile/v1/surfaces/file-preview`). */
    suspend fun fetchFilePreview(
        desktop: PairedDesktopInfo,
        provider: String,
        accountId: String? = null,
        path: String? = null,
        artifactId: String? = null,
        name: String? = null,
        mimeType: String? = null,
        agentId: String? = null
    ): SyncedFilePreviewResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(filePreviewUrl(desktop, provider, accountId, path, artifactId, name, mimeType, agentId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<SyncedFilePreviewResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("加载文件预览失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Runs a Hark home card action (`POST /api/mobile/v1/surfaces/hark-card-action`). */
    suspend fun runHarkCardAction(
        desktop: PairedDesktopInfo,
        accountId: String,
        botId: String? = null,
        cardId: String,
        kind: String,
        prompt: String? = null
    ): HarkCardActionResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(
            HarkCardActionBody(
                accountId = accountId,
                botId = botId?.trim()?.takeIf { it.isNotEmpty() },
                cardId = cardId,
                kind = kind,
                prompt = prompt?.trim()?.takeIf { it.isNotEmpty() }
            )
        ).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(harkCardActionUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<HarkCardActionResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("执行卡片操作失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Loads or invokes an interactive Hark panel app (`POST /api/mobile/v1/surfaces/hark-panel-app`). */
    suspend fun runHarkPanelApp(
        desktop: PairedDesktopInfo,
        accountId: String,
        cardId: String,
        action: String? = null,
        input: JsonElement? = null
    ): HarkPanelAppResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(
            HarkPanelAppBody(
                accountId = accountId.trim(),
                cardId = cardId.trim(),
                action = action?.trim()?.takeIf { it.isNotEmpty() },
                input = input
            )
        ).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(harkPanelAppUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<HarkPanelAppResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("运行面板交互失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Fetches a Hark widget stylesheet (`GET /api/mobile/v1/surfaces/hark-stylesheet`). */
    suspend fun fetchHarkStyleSheet(
        desktop: PairedDesktopInfo,
        url: String
    ): HarkStyleSheetResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(harkStyleSheetUrl(desktop, url))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<HarkStyleSheetResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("加载面板样式失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Runs a Muse Feed or Ideas feedback action (`POST /api/mobile/v1/surfaces/muse-feed-action`). */
    suspend fun runMuseFeedAction(
        desktop: PairedDesktopInfo,
        accountId: String,
        kind: String,
        unitId: String? = null,
        reaction: String? = null,
        prompt: String? = null,
        ideaId: String? = null,
        feedback: String? = null
    ): MuseFeedActionResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(
            MuseFeedActionBody(
                accountId = accountId.trim(),
                kind = kind.trim(),
                unitId = unitId?.trim()?.takeIf { it.isNotEmpty() },
                reaction = reaction?.trim()?.takeIf { it.isNotEmpty() },
                prompt = prompt?.trim()?.takeIf { it.isNotEmpty() },
                ideaId = ideaId?.trim()?.takeIf { it.isNotEmpty() },
                feedback = feedback?.trim()?.takeIf { it.isNotEmpty() }
            )
        ).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(museFeedActionUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<MuseFeedActionResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("执行信息流操作失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Toggles a Grok scheduled automation or routine (`POST /api/mobile/v1/surfaces/grok-schedule-toggle`). */
    suspend fun toggleGrokSchedule(
        desktop: PairedDesktopInfo,
        accountId: String,
        agentId: String,
        automationId: String,
        isEnabled: Boolean,
        isRoutine: Boolean? = null
    ): GrokScheduleToggleResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(
            GrokScheduleToggleBody(
                accountId = accountId.trim(),
                agentId = agentId.trim(),
                automationId = automationId.trim(),
                isEnabled = isEnabled,
                isRoutine = isRoutine
            )
        ).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(grokScheduleToggleUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<GrokScheduleToggleResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("切换定时任务失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Updates or clears Dot's Long-Term Goal (`POST /api/mobile/v1/surfaces/dot-goal`). */
    suspend fun updateDotGoal(
        desktop: PairedDesktopInfo,
        accountId: String,
        goal: String
    ): DotGoalResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(
            DotGoalBody(
                accountId = accountId.trim(),
                goal = goal.trim()
            )
        ).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(dotGoalUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DotGoalResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("更新 Dot 目标失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Sends an assistant reply from a branched room back to its parent room as a conclusion. */
    suspend fun sendConclusion(desktop: PairedDesktopInfo, roomId: String, messageId: String) {
        val body = json.encodeToString(SendConclusionBody(messageId = messageId))
        postCommand(
            desktop, "rooms", roomId, "send-conclusion",
            failure = tr("发送结论到主群失败"), body = body.toRequestBody(jsonMedia)
        )
    }

    suspend fun createRoom(
        desktop: PairedDesktopInfo,
        request: CreateRoomRequest
    ): CreateRoomApiResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(request).toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(createRoomUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<CreateRoomApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok || payload.roomId.isNullOrBlank()) {
                throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: tr("创建协作群失败（HTTP ${resp.code}）"))
            }
            payload
        }
    }

    suspend fun decideApproval(
        desktop: PairedDesktopInfo,
        accountId: String,
        platformId: PlatformId,
        approvalId: String,
        decision: String
    ) {
        val body = json.encodeToString(ApprovalDecisionBody(platformId.wireId, decision))
        postCommand(
            desktop, "approvals", accountId, approvalId,
            failure = tr("审批提交失败"), body = body.toRequestBody(jsonMedia)
        )
    }

    suspend fun decideDecision(
        desktop: PairedDesktopInfo,
        decisionId: String,
        optionId: String,
        clientRequestId: String,
        secretValue: String? = null,
        secretScope: String? = null
    ): DecideDecisionApiResponse = withContext(Dispatchers.IO) {
        val body = json.encodeToString(DecideDecisionRequest(optionId, clientRequestId, secretValue, secretScope))
            .toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url(decisionUrl(desktop, decisionId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("设备授权已失效，请重新扫码"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DecideDecisionApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(payload?.message ?: tr("决策提交失败（HTTP ${resp.code}）"))
            }
            payload
        }
    }

    /** Stops an active bot or room run (`POST /api/mobile/v1/live-runs/:runId/stop`, empty body). */
    suspend fun stopLiveRun(desktop: PairedDesktopInfo, runId: String): StopLiveRunApiResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(stopLiveRunUrl(desktop, runId))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(ByteArray(0).toRequestBody())
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<StopLiveRunApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (resp.code == 404 || payload?.code == "run_not_found") {
                // Desktop sends an English-only "Live run not found"; keep the UI localized.
                throw DesktopBridgeException(
                    tr("该运行已结束"),
                    code = payload?.code ?: "run_not_found"
                )
            }
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    tr("停止运行失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    /** Fetches the desktop prompt template library (`GET /api/mobile/v1/prompt-templates`). */
    suspend fun fetchPromptTemplates(desktop: PairedDesktopInfo): List<SyncedPromptTemplate> = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(promptTemplatesUrl(desktop))
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<PromptTemplatesApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("获取提示词模板失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload.templates
        }
    }

    suspend fun exportBot(desktop: PairedDesktopInfo, botId: String, format: String): TranscriptExportApiResponse =
        fetchTranscriptExport(exportBotUrl(desktop, botId, format), desktop)

    suspend fun exportRoom(desktop: PairedDesktopInfo, roomId: String, format: String): TranscriptExportApiResponse =
        fetchTranscriptExport(exportRoomUrl(desktop, roomId, format), desktop)

    private suspend fun fetchTranscriptExport(
        url: String,
        desktop: PairedDesktopInfo
    ): TranscriptExportApiResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<TranscriptExportApiResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful || payload == null || !payload.ok) {
                throw DesktopBridgeException(
                    payload?.message?.let { tr(it) } ?: tr("导出对话失败（HTTP ${resp.code}）"),
                    code = payload?.code
                )
            }
            payload
        }
    }

    private suspend fun postCommand(
        desktop: PairedDesktopInfo,
        vararg path: String,
        failure: String,
        body: RequestBody = ByteArray(0).toRequestBody()
    ) = withContext(Dispatchers.IO) {
        val url = HttpUrl.Builder()
            .scheme("http")
            .host(desktop.activeHost)
            .port(desktop.port)
            .addPathSegments("api/mobile/v1")
            .apply { path.forEach { addPathSegment(it) } }
            .build()
        val req = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${desktop.deviceToken}")
            .post(body)
            .build()
        client.newCall(req).execute().use { resp ->
            if (resp.code == 401) throw DesktopBridgeException(tr("授权已失效"), unauthorized = true)
            val payload = runCatching {
                json.decodeFromString<DesktopCommandResponse>(resp.body?.string().orEmpty())
            }.getOrNull()
            if (!resp.isSuccessful) throw DesktopBridgeException(payload?.message?.let { tr(it) } ?: "$failure（HTTP ${resp.code}）")
            payload
        }
    }

    fun connectWebSocket(
        desktop: PairedDesktopInfo,
        onOpen: () -> Unit = {},
        onEvent: (MobileWsEnvelope) -> Unit,
        onDisconnect: (String) -> Unit
    ) {
        disconnectWebSocket()
        val req = Request.Builder()
            .url(webSocketUrl(desktop))
            .build()
        activeSocket = wsClient.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (activeSocket === webSocket) {
                    // Idempotent capability upgrade (caps are also in the query string).
                    webSocket.send(helloFrame())
                    onOpen()
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (activeSocket !== webSocket) return
                runCatching { json.decodeFromString<MobileWsEnvelope>(text) }
                    .onSuccess(onEvent)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (activeSocket === webSocket) {
                    activeSocket = null
                    onDisconnect(describeWebSocketDisconnect(closeCode = code, closeReason = reason))
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (activeSocket === webSocket) {
                    activeSocket = null
                    onDisconnect(
                        describeWebSocketDisconnect(
                            closeCode = 1006,
                            error = t,
                            httpStatus = response?.code
                        )
                    )
                }
            }
        })
    }

    fun disconnectWebSocket() {
        activeSocket?.close(1000, "client_disconnect")
        activeSocket = null
    }
}
