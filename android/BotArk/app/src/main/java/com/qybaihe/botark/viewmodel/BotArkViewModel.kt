package com.qybaihe.botark.viewmodel

import com.qybaihe.botark.tr
import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.ConnectionStatus
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.DecisionCardFeedback
import com.qybaihe.botark.model.DecisionRequestTracker
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.MOBILE_CAP_DECISIONS
import com.qybaihe.botark.model.MOBILE_CAP_LIVE_RUNS
import com.qybaihe.botark.model.MOBILE_CAP_ROOM_CREATE
import com.qybaihe.botark.model.MobileOutboundAttachment
import com.qybaihe.botark.model.MobileWsEnvelope
import com.qybaihe.botark.model.OfflineSyncInnerPayload
import com.qybaihe.botark.model.OfflineSyncOuterBundle
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.PairingPayload
import com.qybaihe.botark.model.PendingApprovalItem
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.RoomCreateRequestTracker
import com.qybaihe.botark.model.SnapshotPatchOutcome
import com.qybaihe.botark.model.SnapshotPatchTracker
import com.qybaihe.botark.model.SyncedAccount
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedDecision
import com.qybaihe.botark.model.SyncedDecisionOption
import com.qybaihe.botark.model.SyncedFilePreviewResponse
import com.qybaihe.botark.model.SyncedGroup
import com.qybaihe.botark.model.SyncedLiveRun
import com.qybaihe.botark.model.SyncedMediaPart
import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.model.SyncedRoom
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.SyncedSurfaceItem
import com.qybaihe.botark.model.SyncedSurfacesResponse
import com.qybaihe.botark.model.TranscriptExportApiResponse
import com.qybaihe.botark.model.WorkspaceSnapshot
import com.qybaihe.botark.model.sortLiveRuns
import com.qybaihe.botark.service.DesktopBridgeClient
import com.qybaihe.botark.service.DesktopBridgeException
import com.qybaihe.botark.service.DirectHermesClient
import com.qybaihe.botark.service.LocalNotificationPlanner
import com.qybaihe.botark.service.LocalNotificationPoster
import com.qybaihe.botark.service.NotificationPlan
import com.qybaihe.botark.service.ReconnectBackoffPolicy
import com.qybaihe.botark.service.SecureVault
import com.qybaihe.botark.service.SyncCrypto
import com.qybaihe.botark.service.VisibleScreen
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Resolves the default squad of bot IDs for 1-tap Team Thread creation:
 * 1. Filters [savedIds] to currently existing collab-eligible bots (preferring online bots,
 *    falling back to all existing saved bots if at least 2 exist);
 * 2. If no usable saved squad exists, auto-infers from the most recent `team`-mode room's
 *    still-existing online members;
 * 3. Otherwise falls back to all currently online collab-eligible bots (up to [maxMembers]).
 */
fun resolveDefaultSquad(
    savedIds: List<String>,
    bots: List<SyncedBot>,
    rooms: List<SyncedRoom>,
    accounts: Map<String, SyncedAccount> = emptyMap(),
    maxMembers: Int = CreateRoomRequest.MAX_MEMBERS
): List<String> {
    val eligibleBots = bots.filter { bot ->
        bot.platformId.supportsCollabRooms &&
            bot.platformId != PlatformId.HERMES &&
            !bot.isStandaloneWeb &&
            !bot.id.startsWith("bot_and_")
    }
    val eligibleIds = eligibleBots.mapTo(linkedSetOf()) { it.id }
    val onlineIds = eligibleBots
        .filter { bot ->
            if (accounts.isEmpty()) true else accounts[bot.activeAccountId]?.status?.isLive == true
        }
        .mapTo(linkedSetOf()) { it.id }

    val existingSaved = savedIds
        .asSequence()
        .map { it.trim() }
        .filter { it.isNotEmpty() && it in eligibleIds }
        .distinct()
        .toList()
    val savedOnline = existingSaved.filter { it in onlineIds }.take(maxMembers)
    if (savedOnline.size >= CreateRoomRequest.MIN_MEMBERS) {
        return savedOnline
    }
    if (existingSaved.size >= CreateRoomRequest.MIN_MEMBERS) {
        return existingSaved.take(maxMembers)
    }

    val teamRooms = rooms
        .filter { it.isTeamMode }
        .sortedByDescending { it.updatedAtMs }
    for (room in teamRooms) {
        val recentTeamOnline = room.members
            .asSequence()
            .map { it.botId }
            .filter { it in onlineIds }
            .distinct()
            .take(maxMembers)
            .toList()
        if (recentTeamOnline.size >= CreateRoomRequest.MIN_MEMBERS) {
            return recentTeamOnline
        }
    }

    return onlineIds.take(maxMembers)
}

data class ArtifactPreviewState(
    val title: String,
    val provider: String,
    val loading: Boolean = false,
    val error: String? = null,
    val preview: SyncedFilePreviewResponse? = null,
    val accountId: String? = null,
    val agentId: String? = null,
    val path: String? = null,
    val artifactId: String? = null,
    val name: String? = null,
    val mimeType: String? = null
)

data class BotArkUiState(
    val snapshot: WorkspaceSnapshot = WorkspaceSnapshot.EMPTY,
    val pairedDesktop: PairedDesktopInfo? = null,
    val directHermesCredentials: List<DirectHermesCredential> = emptyList(),
    val connectionState: BridgeConnectionState = BridgeConnectionState.Unpaired,
    val desktopCapabilities: Set<String> = emptySet(),
    val typingByBotId: Map<String, Boolean> = emptyMap(),
    val pairingBusy: Boolean = false,
    val creatingRoom: Boolean = false,
    val decidingDecisionIds: Set<String> = emptySet(),
    val decidingOptionByDecisionId: Map<String, String> = emptyMap(),
    val decisionFeedback: Map<String, DecisionCardFeedback> = emptyMap(),
    val promptTemplates: List<SyncedPromptTemplate> = emptyList(),
    val stoppingLiveRunIds: Set<String> = emptySet(),
    val exportingTranscript: Boolean = false,
    val surfaces: SyncedSurfacesResponse? = null,
    val surfacesLoading: Boolean = false,
    val surfacesError: String? = null,
    val executingIdeaCardId: String? = null,
    val busyHarkCardId: String? = null,
    val busyFeedActionKey: String? = null,
    val busyScheduleId: String? = null,
    val updatingDotGoal: Boolean = false,
    val artifactPreview: ArtifactPreviewState? = null,
    val defaultSquadBotIds: List<String> = emptyList(),
    val lastError: String? = null,
    val lastDisconnectDiagnostic: String? = null
) {
    val pendingApprovals: List<PendingApprovalItem>
        get() {
            val out = mutableListOf<PendingApprovalItem>()
            for ((accountId, items) in snapshot.approvals) {
                val bot = snapshot.bots.firstOrNull { it.activeAccountId == accountId }
                val acc = snapshot.accounts[accountId]
                val platform = bot?.platformId ?: acc?.platformId ?: PlatformId.META_MUSE
                val name = bot?.name ?: acc?.displayName?.ifBlank { null } ?: platform.displayName
                items.filter { it.status == "pending" }.forEach { apr ->
                    out.add(PendingApprovalItem(accountId, name, platform, apr))
                }
            }
            return out
        }

    val supportsDecisionInbox: Boolean
        get() = connectionState.isDesktopReachable && desktopCapabilities.contains(MOBILE_CAP_DECISIONS)

    val supportsLiveRuns: Boolean
        get() = connectionState.isDesktopReachable && desktopCapabilities.contains(MOBILE_CAP_LIVE_RUNS)

    /** Live bot/room runs from the desktop snapshot, ordered stuck-first then longest-running. */
    val liveRuns: List<SyncedLiveRun>
        get() = sortLiveRuns(snapshot.activeRuns.orEmpty())

    /** True only when the paired desktop echoed `secret-input-v1`. */
    val supportsSecretInput: Boolean
        get() = connectionState.isDesktopReachable && desktopCapabilities.contains(com.qybaihe.botark.model.MOBILE_CAP_SECRET_INPUT)

    val pendingDecisions: List<SyncedDecision>
        get() = snapshot.decisions.orEmpty()
            .filter { it.isPending() }
            .sortedWith(compareBy<SyncedDecision> { it.createdAt }.thenBy { it.id })

    val standalonePendingApprovals: List<PendingApprovalItem>
        get() {
            val desktopDecisionKeys = snapshot.decisions.orEmpty()
                .mapNotNull { decision ->
                    decision.approvalId?.takeIf { it.isNotEmpty() }?.let { "${decision.accountId}:$it" }
                }
                .toSet()
            return pendingApprovals.filter { item ->
                "${item.accountId}:${item.approval.id}" !in desktopDecisionKeys &&
                    (item.accountId.startsWith("acc_and_") ||
                        directHermesCredentials.any { cred -> cred.accountId == item.accountId })
            }
        }

    val inboxBadgeCount: Int
        get() = if (supportsDecisionInbox) pendingDecisions.size + standalonePendingApprovals.size else pendingApprovals.size

    /** True when the decision resolves to a synced bot or account (vs. an unmatched internal card). */
    fun hasMatchedBotOrAccount(forDecision: SyncedDecision): Boolean {
        val botId = forDecision.botId
        if (!botId.isNullOrBlank() && snapshot.bots.any { it.id == botId }) return true
        if (forDecision.accountId.isBlank()) return false
        return snapshot.accounts.containsKey(forDecision.accountId) ||
            snapshot.bots.any { it.activeAccountId == forDecision.accountId }
    }

    fun botName(forDecision: SyncedDecision): String {
        forDecision.botId?.let { botId ->
            snapshot.bots.firstOrNull { it.id == botId }?.let { return it.name }
        }
        if (forDecision.accountId.isNotBlank()) {
            snapshot.bots.firstOrNull { it.activeAccountId == forDecision.accountId }?.let { return it.name }
            snapshot.accounts[forDecision.accountId]?.displayName?.takeIf { it.isNotBlank() }?.let { return it }
        }
        // Internal sources (Mini App / Peer Sync / Dispatch MCP) carry a placeholder
        // `platformId: "grok"` when no bot matched; attribute them to their source name.
        if (forDecision.source == "internal") {
            forDecision.sourceName?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            return forDecision.sourceBadge
        }
        return forDecision.platform?.displayName ?: forDecision.sourceBadge
    }

    val hasStandaloneBots: Boolean
        get() = directHermesCredentials.isNotEmpty() || snapshot.bots.any { it.isStandaloneWeb }

    fun directCredential(forBot: SyncedBot): DirectHermesCredential? {
        if (forBot.platformId != PlatformId.HERMES) return null
        return directHermesCredentials.firstOrNull {
            it.accountId == forBot.activeAccountId || it.botId == forBot.id
        }
    }

    fun status(forBot: SyncedBot): ConnectionStatus {
        if (forBot.isStandaloneWeb) return ConnectionStatus.ONLINE
        val acc = snapshot.accounts[forBot.activeAccountId]
        if (acc != null) {
            if (!connectionState.isDesktopReachable && forBot.platformId == PlatformId.HERMES && directCredential(forBot) != null) {
                return ConnectionStatus.ONLINE
            }
            return acc.status
        }
        return if (directCredential(forBot) != null) ConnectionStatus.ONLINE else ConnectionStatus.OFFLINE
    }

    fun canSend(toBot: SyncedBot): Boolean {
        if (toBot.isStandaloneWeb) return true
        if (connectionState.isDesktopReachable) return true
        return directCredential(toBot) != null
    }

    fun shortTransportLabel(forBot: SyncedBot): String {
        if (forBot.isStandaloneWeb) return tr("独立直连")
        return when (val cs = connectionState) {
            is BridgeConnectionState.Connected -> tr("${cs.hostName} · 桥接")
            is BridgeConnectionState.Syncing -> tr("${cs.hostName} · 同步中")
            else -> if (directCredential(forBot) != null) tr("Hermes 直连") else tr("离线")
        }
    }

    val canCreateRooms: Boolean
        get() = connectionState.isDesktopReachable && desktopCapabilities.contains(MOBILE_CAP_ROOM_CREATE)

    val eligibleRoomBots: List<SyncedBot>
        get() = snapshot.bots.filter { bot ->
            bot.platformId.supportsCollabRooms &&
                bot.platformId != PlatformId.HERMES &&
                !bot.isStandaloneWeb &&
                !bot.id.startsWith("bot_and_") &&
                directCredential(bot) == null &&
                status(bot).isLive
        }

    val resolvedDefaultSquadIds: List<String>
        get() = resolveDefaultSquad(
            savedIds = defaultSquadBotIds,
            bots = snapshot.bots.filter { directCredential(it) == null },
            rooms = snapshot.rooms,
            accounts = snapshot.accounts
        )

    val resolvedDefaultSquadBots: List<SyncedBot>
        get() {
            val byId = snapshot.bots.associateBy { it.id }
            return resolvedDefaultSquadIds.mapNotNull { byId[it] }
        }

    companion object {
        fun validateRoomCreation(
            title: String,
            goal: String,
            memberIds: List<String>,
            turnLimit: Int,
            mode: String = CreateRoomRequest.MODE_AUTO
        ): String? {
            if (mode !in CreateRoomRequest.VALID_MODES) {
                return tr("协作模式无效")
            }
            val cleaned = memberIds.map { it.trim() }
            if (cleaned.any { it.isEmpty() } || cleaned.toSet().size != cleaned.size) {
                return tr("每位成员只能选择一次")
            }
            if (cleaned.size !in CreateRoomRequest.MIN_MEMBERS..CreateRoomRequest.MAX_MEMBERS) {
                return tr("请选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员")
            }
            if (title.trim().length > CreateRoomRequest.TITLE_MAX_CHARS) {
                return tr("群聊名称最多 ${CreateRoomRequest.TITLE_MAX_CHARS} 个字符")
            }
            if (goal.trim().length > CreateRoomRequest.GOAL_MAX_CHARS) {
                return tr("任务目标最多 ${CreateRoomRequest.GOAL_MAX_CHARS} 个字符")
            }
            if (turnLimit !in CreateRoomRequest.MIN_TURN_LIMIT..CreateRoomRequest.MAX_TURN_LIMIT) {
                return tr("轮数上限须为 ${CreateRoomRequest.MIN_TURN_LIMIT}–${CreateRoomRequest.MAX_TURN_LIMIT} 轮")
            }
            return null
        }
    }
}

class BotArkViewModel(application: Application) : AndroidViewModel(application) {
    private val vault = SecureVault(application)
    private val teamPrefs = application.getSharedPreferences(TEAM_PREFS_NAME, Context.MODE_PRIVATE)
    private val bridge = DesktopBridgeClient()
    private val directHermes = DirectHermesClient()
    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }

    private val _uiState = MutableStateFlow(BotArkUiState())
    val uiState: StateFlow<BotArkUiState> = _uiState.asStateFlow()
    private val commandErrorChannel = Channel<String>(Channel.BUFFERED)
    val commandErrors = commandErrorChannel.receiveAsFlow()

    private var reconnectJob: Job? = null
    private var connectJob: Job? = null
    private var resyncJob: Job? = null
    private var stabilityJob: Job? = null
    private var socketGeneration: Long = 0
    private val backoff = ReconnectBackoffPolicy()
    private val patchTracker = SnapshotPatchTracker()
    private val notificationPlanner = LocalNotificationPlanner()
    private val notificationPoster = LocalNotificationPoster(application)
    @Volatile private var appInForeground: Boolean = false
    @Volatile private var visibleScreen: VisibleScreen? = null
    private val directJobs = mutableMapOf<String, Job>()
    private val pendingDesktopApprovals = mutableSetOf<Pair<String, String>>()
    private val pendingDecisionIds = mutableSetOf<String>()
    private val decisionRequestTracker = DecisionRequestTracker()
    private val feedbackJobs = mutableMapOf<String, Job>()
    private val pendingConclusionKeys = mutableSetOf<String>()
    private val pendingLiveRunStops = mutableSetOf<String>()
    private var promptTemplatesJob: Job? = null
    private var surfacesJob: Job? = null
    private var filePreviewJob: Job? = null
    /** In-memory cache of Hark widget stylesheets keyed by URL so tab switches never re-fetch. */
    private val harkStyleSheetCache = ConcurrentHashMap<String, String>()
    @Volatile private var transcriptExportInFlight: Boolean = false
    /** Monotonic counter bumped on every applied snapshot/patch so a slow HTTP resync never clobbers newer WS state. */
    private var snapshotSeq: Long = 0L
    /** Single-parallelism IO lane keeps atomic tmp-file cache writes ordered and off the main thread. */
    @OptIn(ExperimentalCoroutinesApi::class)
    private val cacheWriter = Dispatchers.IO.limitedParallelism(1)

    private fun persistSnapshotCache(snapshot: WorkspaceSnapshot) {
        viewModelScope.launch(cacheWriter) { vault.saveSnapshotCache(snapshot) }
    }

    private fun clearSnapshotCacheSerialized() {
        viewModelScope.launch(cacheWriter) { vault.clearSnapshotCache() }
    }

    init {
        val desktop = vault.loadPairedDesktop()
        val creds = vault.loadDirectHermesCredentials()
        val cached = vault.loadSnapshotCache()
        val savedSquad = loadDefaultSquadBotIds()
        _uiState.value = BotArkUiState(
            snapshot = cached,
            pairedDesktop = desktop,
            directHermesCredentials = creds,
            defaultSquadBotIds = savedSquad,
            connectionState = if (desktop != null) {
                BridgeConnectionState.Offline(desktop.hostName)
            } else {
                BridgeConnectionState.Unpaired
            }
        )
        if (desktop != null) {
            reconnectDesktop()
        }
    }

    private fun loadDefaultSquadBotIds(): List<String> {
        val raw = teamPrefs.getString(KEY_DEFAULT_SQUAD_BOT_IDS, null)?.trim()
        if (raw.isNullOrEmpty()) return emptyList()
        return runCatching {
            json.decodeFromString<List<String>>(raw)
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .distinct()
                .take(CreateRoomRequest.MAX_MEMBERS)
        }.getOrDefault(emptyList())
    }

    fun saveDefaultSquad(botIds: List<String>) {
        val cleaned = botIds
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
            .take(CreateRoomRequest.MAX_MEMBERS)
        if (cleaned.isEmpty()) {
            teamPrefs.edit().remove(KEY_DEFAULT_SQUAD_BOT_IDS).apply()
        } else {
            teamPrefs.edit().putString(KEY_DEFAULT_SQUAD_BOT_IDS, json.encodeToString(cleaned)).apply()
        }
        _uiState.update { it.copy(defaultSquadBotIds = cleaned) }
    }

    fun pair(rawUri: String, onSuccess: () -> Unit = {}) {
        val payload = PairingPayload.parse(rawUri)
        if (payload == null) {
            _uiState.update { it.copy(lastError = tr("二维码格式无效，请扫描电脑端 BotArk 配对码")) }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(pairingBusy = true, lastError = null) }
            try {
                val (info, initialSnapshot, directCreds) = bridge.pair(payload)
                backoff.reset()
                vault.savePairedDesktop(info)
                val mergedCreds = mergeDirectCreds(directCreds)
                val mergedSnap = mergeWithLocalStandalone(_uiState.value.snapshot, initialSnapshot)
                persistSnapshotCache(mergedSnap)
                _uiState.update {
                    it.copy(
                        pairedDesktop = info,
                        directHermesCredentials = mergedCreds,
                        snapshot = mergedSnap,
                        connectionState = BridgeConnectionState.Syncing(info.hostName, info.activeHost),
                        desktopCapabilities = info.serverCapabilities.orEmpty().toSet(),
                        pairingBusy = false,
                        lastError = null,
                        lastDisconnectDiagnostic = null
                    )
                }
                openLiveSocket(info)
                refreshPromptTemplates(info)
                onSuccess()
            } catch (e: Exception) {
                _uiState.update { it.copy(pairingBusy = false, lastError = e.message ?: tr("配对失败")) }
            }
        }
    }

    /** Called on `Lifecycle.Event.ON_RESUME` (parity with iOS `handleScenePhase(.active)`). */
    fun onAppForegrounded() {
        appInForeground = true
        if (_uiState.value.pairedDesktop == null) return
        if (_uiState.value.connectionState.isBridgeConnected) return
        if (connectJob?.isActive == true) return
        reconnectJob?.cancel()
        reconnectJob = null
        reconnectDesktop()
    }

    fun onAppBackgrounded() {
        appInForeground = false
    }

    fun setVisibleScreen(screen: VisibleScreen?) {
        visibleScreen = screen
    }

    fun reconnectDesktop() {
        reconnectJob?.cancel()
        reconnectJob = null
        val desktop = _uiState.value.pairedDesktop ?: run {
            _uiState.update { it.copy(connectionState = BridgeConnectionState.Unpaired) }
            return
        }
        if (connectJob?.isActive == true) return
        connectJob = viewModelScope.launch {
            _uiState.update {
                it.copy(
                    connectionState = if (it.connectionState.isDesktopReachable) it.connectionState else BridgeConnectionState.Connecting,
                    lastError = null
                )
            }
            val candidates = buildList {
                add(desktop.activeHost)
                desktop.candidateHosts.forEach { if (it !in this) add(it) }
            }
            val best = bridge.probeBestHost(candidates, desktop.port)
            if (_uiState.value.pairedDesktop?.deviceId != desktop.deviceId) return@launch
            if (best != null) {
                val updated = desktop.copy(activeHost = best)
                vault.savePairedDesktop(updated)
                try {
                    val fetched = bridge.fetchSnapshotState(updated)
                    if (_uiState.value.pairedDesktop?.deviceId != desktop.deviceId) return@launch
                    val withCaps = updated.copy(serverCapabilities = fetched.capabilities)
                    vault.savePairedDesktop(withCaps)
                    val previous = _uiState.value.snapshot
                    val fresh = mergeWithLocalStandalone(previous, fetched.snapshot)
                    snapshotSeq += 1
                    persistSnapshotCache(fresh)
                    patchTracker.onFullSnapshot(fetched.snapshotRevision, fetched.snapshotEpoch)
                    // HTTP proves reachability only; Connected waits for the WS handshake
                    // and backoff.attempt resets only after a stable WS session.
                    _uiState.update {
                        it.copy(
                            pairedDesktop = withCaps,
                            snapshot = fresh,
                            connectionState = BridgeConnectionState.Syncing(withCaps.hostName, best),
                            desktopCapabilities = fetched.capabilities.toSet()
                        )
                    }
                    dispatchNotifications { planSnapshotNotifications(previous, fresh) }
                    openLiveSocket(withCaps)
                    refreshPromptTemplates(withCaps)
                    return@launch
                } catch (e: DesktopBridgeException) {
                    _uiState.update {
                        it.copy(
                            lastError = e.message,
                            connectionState = BridgeConnectionState.Offline(updated.hostName)
                        )
                    }
                    if (e.unauthorized) return@launch
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    _uiState.update { it.copy(lastError = e.message) }
                }
            }
            _uiState.update { it.copy(connectionState = BridgeConnectionState.Offline(desktop.hostName)) }
            scheduleReconnect()
        }
    }

    /**
     * Fallback when a `snapshot_patch` breaks epoch/revision continuity: fetch a
     * full snapshot over HTTP (bounded retries). Never overwrites a newer WS
     * snapshot/patch that landed while the HTTP request was in flight. Re-arms
     * [patchTracker] from `snapshotRevision`/`snapshotEpoch` when the desktop
     * includes them, otherwise re-opens the WebSocket so its initial full frame
     * re-anchors the cursor.
     */
    private fun resyncSnapshotFromDesktop() {
        if (resyncJob?.isActive == true) return
        val desktop = _uiState.value.pairedDesktop ?: return
        val generation = socketGeneration
        val seqAtStart = snapshotSeq
        resyncJob = viewModelScope.launch {
            var attempt = 0
            while (attempt < MAX_RESYNC_ATTEMPTS) {
                attempt += 1
                try {
                    val fetched = bridge.fetchSnapshotState(desktop)
                    if (socketGeneration != generation || _uiState.value.pairedDesktop?.deviceId != desktop.deviceId) {
                        return@launch
                    }
                    if (snapshotSeq != seqAtStart) {
                        // A newer WS frame arrived while HTTP was in flight: keep WS state.
                        if (patchTracker.revision == null && fetched.snapshotRevision != null) {
                            patchTracker.onFullSnapshot(fetched.snapshotRevision, fetched.snapshotEpoch)
                        }
                        return@launch
                    }
                    val previous = _uiState.value.snapshot
                    val fresh = mergeWithLocalStandalone(previous, fetched.snapshot)
                    snapshotSeq += 1
                    persistSnapshotCache(fresh)
                    _uiState.update {
                        it.copy(
                            snapshot = fresh,
                            desktopCapabilities = fetched.capabilities.toSet().ifEmpty { it.desktopCapabilities }
                        )
                    }
                    dispatchNotifications { planSnapshotNotifications(previous, fresh) }
                    if (fetched.snapshotRevision != null) {
                        patchTracker.onFullSnapshot(fetched.snapshotRevision, fetched.snapshotEpoch)
                    } else if (socketGeneration == generation) {
                        openLiveSocket(desktop)
                    }
                    return@launch
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    if (attempt >= MAX_RESYNC_ATTEMPTS || socketGeneration != generation) {
                        // Give up; the live socket reconnect loop will recover.
                        return@launch
                    }
                    delay(RESYNC_RETRY_BASE_MS * attempt)
                }
            }
        }
    }

    fun unpairDesktop() {
        reconnectJob?.cancel()
        reconnectJob = null
        connectJob?.cancel()
        connectJob = null
        resyncJob?.cancel()
        resyncJob = null
        stabilityJob?.cancel()
        stabilityJob = null
        socketGeneration++
        backoff.reset()
        patchTracker.reset()
        notificationPlanner.reset()
        notificationPoster.cancelAll()
        bridge.disconnectWebSocket()
        promptTemplatesJob?.cancel()
        promptTemplatesJob = null
        surfacesJob?.cancel()
        surfacesJob = null
        filePreviewJob?.cancel()
        filePreviewJob = null
        vault.clearPairedDesktop()
        pendingDecisionIds.clear()
        pendingConclusionKeys.clear()
        pendingLiveRunStops.clear()
        feedbackJobs.values.forEach { it.cancel() }
        feedbackJobs.clear()
        _uiState.update {
            it.copy(
                pairedDesktop = null,
                connectionState = BridgeConnectionState.Unpaired,
                desktopCapabilities = emptySet(),
                decidingDecisionIds = emptySet(),
                decidingOptionByDecisionId = emptyMap(),
                decisionFeedback = emptyMap(),
                promptTemplates = emptyList(),
                stoppingLiveRunIds = emptySet(),
                surfaces = null,
                surfacesLoading = false,
                surfacesError = null,
                executingIdeaCardId = null,
                busyHarkCardId = null,
                busyFeedActionKey = null,
                busyScheduleId = null,
                updatingDotGoal = false,
                artifactPreview = null,
                lastDisconnectDiagnostic = null
            )
        }
    }

    fun wipeAllLocalData() {
        unpairDesktop()
        harkStyleSheetCache.clear()
        vault.clearDirectHermesCredentials()
        teamPrefs.edit().remove(KEY_DEFAULT_SQUAD_BOT_IDS).apply()
        clearSnapshotCacheSerialized()
        _uiState.value = BotArkUiState()
    }

    fun importOfflineBundle(fileBytes: ByteArray, transferKey: String): Result<Int> {
        return runCatching {
            val outer = json.decodeFromString<OfflineSyncOuterBundle>(fileBytes.toString(Charsets.UTF_8))
            require(outer.format == "botark-sync-v1") { tr("不支持的同步包格式：${outer.format}") }
            val plain = SyncCrypto.decryptAesGcmCombined(outer.payload, transferKey).toString(Charsets.UTF_8)
            val inner = json.decodeFromString<OfflineSyncInnerPayload>(plain)
            val merged = mergeDirectCreds(inner.directCredentials.orEmpty())
            val mergedSnap = mergeWithLocalStandalone(_uiState.value.snapshot, inner.snapshot)
            persistSnapshotCache(mergedSnap)
            _uiState.update {
                it.copy(
                    snapshot = mergedSnap,
                    directHermesCredentials = merged,
                    lastError = null
                )
            }
            mergedSnap.bots.size
        }
    }

    suspend fun addStandaloneHermes(
        name: String,
        baseUrl: String,
        apiKey: String?,
        model: String?
    ) {
        val normalized = DirectHermesClient.normalizeBaseUrl(baseUrl)
        val (_, defaultModel) = directHermes.probe(normalized, apiKey)
        val finalModel = model?.trim()?.takeIf { it.isNotEmpty() } ?: defaultModel
        val displayName = name.trim().ifEmpty { "Hermes" }
        val accountId = "acc_and_hermes_${UUID.randomUUID().toString().take(8)}"
        val botId = "bot_and_hermes_${UUID.randomUUID().toString().take(8)}"

        val cred = DirectHermesCredential(
            accountId = accountId,
            botId = botId,
            botName = displayName,
            baseUrl = normalized,
            apiKey = apiKey?.trim()?.takeIf { it.isNotEmpty() },
            model = finalModel,
            displayName = displayName
        )
        val mergedCreds = mergeDirectCreds(listOf(cred))

        _uiState.update { state ->
            val snap = state.snapshot
            val groups = if (snap.groups.isNotEmpty()) snap.groups else listOf(SyncedGroup("grp_standalone", tr("个人智能体")))
            val groupId = groups.first().id
            val newAccounts = snap.accounts.toMutableMap().apply {
                put(accountId, SyncedAccount(accountId, PlatformId.HERMES, displayName, normalized, ConnectionStatus.ONLINE))
            }
            val newBot = SyncedBot(
                id = botId,
                platformId = PlatformId.HERMES,
                name = displayName,
                groupId = groupId,
                activeAccountId = accountId,
                lastActivityAt = System.currentTimeMillis().toDouble()
            )
            val newMessages = snap.messages.toMutableMap().apply { putIfAbsent(botId, emptyList()) }
            val updatedSnap = snap.copy(
                groups = groups,
                accounts = newAccounts,
                bots = listOf(newBot) + snap.bots,
                messages = newMessages
            )
            persistSnapshotCache(updatedSnap)
            state.copy(snapshot = updatedSnap, directHermesCredentials = mergedCreds)
        }
    }

    fun addStandaloneWebBot(
        platformId: PlatformId,
        name: String,
        customUrl: String? = null
    ): SyncedBot {
        val displayName = name.trim().ifEmpty { platformId.displayName }
        val rawUrl = customUrl?.trim()?.takeIf { it.isNotEmpty() } ?: platformId.defaultHomeUrl
        val finalUrl = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
            rawUrl
        } else {
            "https://$rawUrl"
        }
        val host = runCatching { java.net.URI(finalUrl).host }.getOrNull().orEmpty().ifBlank { finalUrl }
        val suffix = UUID.randomUUID().toString().take(8)
        val accountId = "acc_and_${platformId.wireId}_$suffix"
        val botId = "bot_and_${platformId.wireId}_$suffix"

        val newBot = SyncedBot(
            id = botId,
            platformId = platformId,
            name = displayName,
            groupId = _uiState.value.snapshot.groups.firstOrNull()?.id ?: "grp_standalone",
            activeAccountId = accountId,
            standaloneUrl = finalUrl,
            lastActivityAt = System.currentTimeMillis().toDouble()
        )

        _uiState.update { state ->
            val snap = state.snapshot
            val groups = if (snap.groups.isNotEmpty()) snap.groups else listOf(SyncedGroup("grp_standalone", tr("个人智能体")))
            val groupId = groups.first().id
            val resolvedBot = newBot.copy(groupId = groupId)
            val newAccounts = snap.accounts.toMutableMap().apply {
                put(accountId, SyncedAccount(accountId, platformId, displayName, host, ConnectionStatus.ONLINE))
            }
            val newMessages = snap.messages.toMutableMap().apply { putIfAbsent(botId, emptyList()) }
            val updatedSnap = snap.copy(
                groups = groups,
                accounts = newAccounts,
                bots = listOf(resolvedBot) + snap.bots,
                messages = newMessages
            )
            persistSnapshotCache(updatedSnap)
            state.copy(snapshot = updatedSnap)
        }
        return newBot
    }

    fun removeStandaloneBot(botId: String) {
        _uiState.update { state ->
            val snap = state.snapshot
            val removed = snap.bots.firstOrNull { it.id == botId } ?: return@update state
            val newBots = snap.bots.filterNot { it.id == botId }
            val newAccounts = snap.accounts.toMutableMap().apply { remove(removed.activeAccountId) }
            val newMessages = snap.messages.toMutableMap().apply { remove(botId) }
            val updatedSnap = snap.copy(bots = newBots, accounts = newAccounts, messages = newMessages)
            val updatedCreds = state.directHermesCredentials.filterNot {
                it.botId == botId || it.accountId == removed.activeAccountId
            }
            vault.saveDirectHermesCredentials(updatedCreds)
            persistSnapshotCache(updatedSnap)
            state.copy(snapshot = updatedSnap, directHermesCredentials = updatedCreds)
        }
    }

    fun sendMessage(
        bot: SyncedBot,
        text: String,
        attachments: List<MobileOutboundAttachment> = emptyList()
    ) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        val clientMsgId = "and_msg_${UUID.randomUUID()}"
        val optimisticMedia = attachments.takeIf { it.isNotEmpty() }?.map { att ->
            val kind = when {
                att.mimeType.startsWith("image/") -> "image"
                att.mimeType.startsWith("video/") -> "video"
                att.mimeType.startsWith("audio/") -> "audio"
                else -> "file"
            }
            SyncedMediaPart(
                kind = kind,
                path = att.dataUrl,
                name = att.name,
                mimeType = att.mimeType
            )
        }
        val userMsg = SyncedMessage(
            id = clientMsgId,
            botId = bot.id,
            accountId = bot.activeAccountId,
            role = "user",
            text = trimmed,
            createdAt = System.currentTimeMillis().toDouble(),
            delivery = "sending",
            media = optimisticMedia
        )
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop != null && state.connectionState.isDesktopReachable) {
            appendOrUpdateMessage(bot.id, userMsg.copy(isLocalRelayMessage = true))
            viewModelScope.launch {
                try {
                    val messageId = bridge.sendMessage(desktop, bot.id, trimmed, clientMsgId, attachments)
                    if (messageId != clientMsgId) updateLocalRelayMessage(bot.id, clientMsgId) { null }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    updateLocalRelayMessage(bot.id, clientMsgId) {
                        it.copy(delivery = "failed", error = e.message ?: tr("发送失败"))
                    }
                }
            }
            return
        }
        appendOrUpdateMessage(bot.id, userMsg)

        if (attachments.isNotEmpty() && trimmed.isEmpty()) {
            markDelivery(bot.id, clientMsgId, "failed", tr("发送图片或视频需要连接电脑端"))
            return
        }

        val cred = state.directCredential(bot)
        if (cred != null) {
            markDelivery(bot.id, clientMsgId, "sent", null)
            setTyping(bot.id, true)
            directJobs[bot.id]?.cancel()
            directJobs[bot.id] = viewModelScope.launch {
                try {
                    val result = directHermes.streamChat(
                        credential = cred,
                        botId = bot.id,
                        sessionId = bot.activeSessionId,
                        text = trimmed,
                        onDelta = { msgId, partial, tools, sid ->
                            updateBotSession(bot.id, sid)
                            appendOrUpdateMessage(
                                bot.id,
                                SyncedMessage(
                                    id = msgId,
                                    botId = bot.id,
                                    accountId = bot.activeAccountId,
                                    role = "bot",
                                    text = partial,
                                    createdAt = System.currentTimeMillis().toDouble(),
                                    tools = tools.ifEmpty { null }
                                )
                            )
                        },
                        onApproval = { approvals ->
                            _uiState.update { st ->
                                val map = st.snapshot.approvals.toMutableMap()
                                map[bot.activeAccountId] = approvals
                                st.copy(snapshot = st.snapshot.copy(approvals = map))
                            }
                        }
                    )
                    updateBotSession(bot.id, result.sessionId)
                    appendOrUpdateMessage(
                        bot.id,
                        SyncedMessage(
                            id = result.messageId,
                            botId = bot.id,
                            accountId = bot.activeAccountId,
                            role = "bot",
                            text = result.finalText,
                            createdAt = System.currentTimeMillis().toDouble(),
                            tools = result.tools.ifEmpty { null }
                        )
                    )
                    setTyping(bot.id, false)
                    persistSnapshotCache(_uiState.value.snapshot)
                } catch (e: Exception) {
                    setTyping(bot.id, false)
                    markDelivery(bot.id, clientMsgId, "failed", e.message)
                }
            }
            return
        }

        markDelivery(bot.id, clientMsgId, "failed", tr("电脑端未连接"))
    }

    fun stopGeneration(bot: SyncedBot) {
        directJobs.remove(bot.id)?.cancel()
        val desktop = _uiState.value.pairedDesktop
        if (desktop != null && _uiState.value.connectionState.isDesktopReachable) {
            launchDesktopCommand(tr("停止生成失败")) {
                bridge.stopGeneration(desktop, bot.id)
                setTyping(bot.id, false)
            }
        } else {
            setTyping(bot.id, false)
        }
    }

    fun startNewSession(bot: SyncedBot) {
        val desktop = _uiState.value.pairedDesktop
        if (desktop != null && _uiState.value.connectionState.isDesktopReachable) {
            launchDesktopCommand(tr("新建会话失败")) { bridge.startNewSession(desktop, bot.id) }
        } else {
            _uiState.update { st ->
                val bots = st.snapshot.bots.map {
                    if (it.id == bot.id) it.copy(activeSessionId = null) else it
                }
                val msgs = st.snapshot.messages.toMutableMap().apply { put(bot.id, emptyList()) }
                val updated = st.snapshot.copy(bots = bots, messages = msgs)
                persistSnapshotCache(updated)
                st.copy(snapshot = updated)
            }
        }
    }

    fun sendRoomMessage(roomId: String, text: String, routingMode: String? = null) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("请连接电脑端 BotArk 后在协作群中发消息")) }
            return
        }
        val clientMsgId = "and_room_${UUID.randomUUID()}"
        val userMsg = SyncedRoomMessage(
            id = clientMsgId,
            author = "User",
            text = trimmed,
            createdAt = System.currentTimeMillis().toDouble(),
            delivery = "sending",
            isLocalRelayMessage = true
        )
        updateLocalRelayRoomMessage(roomId, clientMsgId) { userMsg }
        viewModelScope.launch {
            try {
                val messageId = bridge.sendRoomMessage(desktop, roomId, trimmed, clientMsgId, routingMode)
                if (messageId != clientMsgId) updateLocalRelayRoomMessage(roomId, clientMsgId) { null }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                updateLocalRelayRoomMessage(roomId, clientMsgId) {
                    it.copy(delivery = "failed", error = e.message ?: tr("发送失败"))
                }
            }
        }
    }

    fun stopRoom(roomId: String) {
        val desktop = _uiState.value.pairedDesktop
        if (desktop != null && _uiState.value.connectionState.isDesktopReachable) {
            launchDesktopCommand(tr("停止协作失败")) {
                bridge.stopRoom(desktop, roomId)
                refreshSnapshotAfterCommand(desktop)
            }
        }
    }

    /** Retries a stuck, failed, or no-output peer in a team room and refreshes the snapshot. */
    fun retryRoomPeer(roomId: String, botId: String) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("重试成员失败")) {
            bridge.retryRoomPeer(desktop, roomId, botId)
            refreshSnapshotAfterCommand(desktop)
        }
    }

    /** Skips a stuck, failed, or no-output peer in a team room and refreshes the snapshot. */
    fun skipRoomPeer(roomId: String, botId: String) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("跳过成员失败")) {
            bridge.skipRoomPeer(desktop, roomId, botId)
            refreshSnapshotAfterCommand(desktop)
        }
    }

    /** Approves or denies a pending scoped approval in a team room and refreshes the snapshot. */
    fun resolveRoomApproval(
        roomId: String,
        approvalId: String,
        approved: Boolean,
        option: String? = null,
        note: String? = null
    ) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("提交审批失败")) {
            bridge.resolveRoomApproval(desktop, roomId, approvalId, approved, option, note)
            refreshSnapshotAfterCommand(desktop)
        }
    }

    /** Marks a team room's goal as done and immediately refreshes the snapshot. */
    fun markRoomGoalDone(roomId: String) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("标记完成失败")) {
            bridge.markRoomGoalDone(desktop, roomId)
            refreshSnapshotAfterCommand(desktop)
        }
    }

    /** Resumes a paused or stalled team room goal and immediately refreshes the snapshot. */
    fun continueRoomGoal(roomId: String) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("继续协作失败")) {
            bridge.continueRoomGoal(desktop, roomId)
            refreshSnapshotAfterCommand(desktop)
        }
    }

    private suspend fun refreshSnapshotAfterCommand(desktop: PairedDesktopInfo) {
        runCatching {
            val fetched = bridge.fetchSnapshotState(desktop)
            if (_uiState.value.pairedDesktop?.deviceId != desktop.deviceId) return
            val previous = _uiState.value.snapshot
            val fresh = mergeWithLocalStandalone(previous, fetched.snapshot)
            snapshotSeq += 1
            persistSnapshotCache(fresh)
            if (fetched.snapshotRevision != null) {
                patchTracker.onFullSnapshot(fetched.snapshotRevision, fetched.snapshotEpoch)
            }
            _uiState.update {
                it.copy(
                    snapshot = fresh,
                    desktopCapabilities = fetched.capabilities.toSet().ifEmpty { it.desktopCapabilities }
                )
            }
        }
    }

    /** Fetches unified Hark / Muse / BotArk surfaces without blocking snapshot sync. */
    fun refreshSurfaces(section: String = "all") {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null) {
            _uiState.update { it.copy(surfacesLoading = false, surfacesError = null) }
            return
        }
        if (!state.connectionState.isDesktopReachable) {
            _uiState.update { it.copy(surfacesLoading = false, surfacesError = tr("电脑端未连接")) }
            return
        }
        surfacesJob?.cancel()
        _uiState.update { it.copy(surfacesLoading = true, surfacesError = null) }
        surfacesJob = viewModelScope.launch {
            try {
                val fetched = bridge.fetchSurfaces(desktop, section)
                if (_uiState.value.pairedDesktop?.deviceId != desktop.deviceId) return@launch
                _uiState.update { current ->
                    val merged = when {
                        section == "all" || current.surfaces == null -> fetched
                        section == "home" -> current.surfaces.copy(ok = true, fetchedAtMs = fetched.fetchedAtMs, home = fetched.home)
                        section == "feed" -> current.surfaces.copy(ok = true, fetchedAtMs = fetched.fetchedAtMs, feed = fetched.feed)
                        section == "schedules" -> current.surfaces.copy(ok = true, fetchedAtMs = fetched.fetchedAtMs, schedules = fetched.schedules)
                        section == "files" -> current.surfaces.copy(ok = true, fetchedAtMs = fetched.fetchedAtMs, files = fetched.files)
                        section == "memory" -> current.surfaces.copy(ok = true, fetchedAtMs = fetched.fetchedAtMs, memory = fetched.memory)
                        else -> fetched
                    }
                    current.copy(
                        surfaces = merged,
                        surfacesLoading = false,
                        surfacesError = null
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: DesktopBridgeException) {
                _uiState.update {
                    it.copy(
                        surfacesLoading = false,
                        surfacesError = e.message ?: tr("加载首页内容失败")
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        surfacesLoading = false,
                        surfacesError = e.message ?: tr("加载首页内容失败")
                    )
                }
            }
        }
    }

    /** Executes a Muse Idea Card from the unified Home tab and refreshes surfaces on success. */
    fun executeIdeaCard(accountId: String, ideaCardId: String) {
        if (accountId.isBlank() || ideaCardId.isBlank()) return
        val state = _uiState.value
        if (state.executingIdeaCardId != null) return
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        _uiState.update { it.copy(executingIdeaCardId = ideaCardId) }
        viewModelScope.launch {
            try {
                val response = bridge.executeIdeaCard(desktop, accountId, ideaCardId)
                val notice = response.message?.trim()?.takeIf { it.isNotEmpty() }?.let { tr(it) }
                    ?: tr("已开始执行")
                commandErrorChannel.send(notice)
                _uiState.update { it.copy(executingIdeaCardId = null) }
                refreshSurfaces()
            } catch (e: CancellationException) {
                _uiState.update { it.copy(executingIdeaCardId = null) }
                throw e
            } catch (e: DesktopBridgeException) {
                _uiState.update { it.copy(executingIdeaCardId = null) }
                commandErrorChannel.send(e.message ?: tr("执行任务卡片失败"))
            } catch (e: Exception) {
                _uiState.update { it.copy(executingIdeaCardId = null) }
                commandErrorChannel.send(e.message ?: tr("执行任务卡片失败"))
            }
        }
    }

    /** Opens the native artifact preview modal for a surface item (Files / Spaces / Pages / Artifacts). */
    fun openArtifactPreview(item: SyncedSurfaceItem, fallbackAccountId: String? = null) {
        val ref = item.fileRef
        val title = item.title.ifBlank { ref?.name ?: item.id }
        val provider = item.provider.ifBlank { "botark" }
        val accountId = item.accountId?.takeIf { it.isNotBlank() } ?: fallbackAccountId?.takeIf { it.isNotBlank() }
        val path = ref?.path?.takeIf { it.isNotBlank() } ?: item.url?.takeIf { it.isNotBlank() }
        val artifactId = ref?.artifactId?.takeIf { it.isNotBlank() }
            ?: if (path == null && provider == "botark") item.id.takeIf { it.isNotBlank() } else null
        openFileArtifactPreview(
            provider = provider,
            accountId = accountId,
            agentId = ref?.agentId,
            path = path,
            artifactId = artifactId,
            name = ref?.name ?: title,
            mimeType = ref?.mimeType,
            inlineText = ref?.inlineText,
            inlineHtml = ref?.inlineHtml,
            title = title
        )
    }

    /**
     * Opens the native artifact previewer. Populates immediately when [inlineHtml] or
     * [inlineText] is already provided; otherwise fetches from `/api/mobile/v1/surfaces/file-preview`.
     */
    fun openFileArtifactPreview(
        provider: String,
        accountId: String? = null,
        path: String? = null,
        artifactId: String? = null,
        name: String? = null,
        mimeType: String? = null,
        inlineText: String? = null,
        inlineHtml: String? = null,
        title: String? = null,
        agentId: String? = null
    ) {
        filePreviewJob?.cancel()
        val displayTitle = title?.trim()?.takeIf { it.isNotEmpty() }
            ?: name?.trim()?.takeIf { it.isNotEmpty() }
            ?: path?.substringAfterLast('/')?.trim()?.takeIf { it.isNotEmpty() }
            ?: tr("文件预览")
        val resolvedName = name?.trim()?.takeIf { it.isNotEmpty() } ?: displayTitle

        if (!inlineHtml.isNullOrBlank()) {
            _uiState.update {
                it.copy(
                    artifactPreview = ArtifactPreviewState(
                        title = displayTitle,
                        provider = provider,
                        loading = false,
                        preview = SyncedFilePreviewResponse(
                            ok = true,
                            name = resolvedName,
                            mimeType = mimeType?.takeIf { m -> m.isNotBlank() } ?: "text/html",
                            kind = "html",
                            html = inlineHtml
                        ),
                        accountId = accountId,
                        path = path,
                        artifactId = artifactId,
                        name = resolvedName,
                        mimeType = mimeType
                    )
                )
            }
            return
        }

        if (!inlineText.isNullOrBlank()) {
            val lowerMime = mimeType?.lowercase().orEmpty()
            val lowerName = resolvedName.lowercase()
            val isMarkdown = lowerMime.contains("markdown") ||
                lowerName.endsWith(".md") ||
                lowerName.endsWith(".markdown") ||
                lowerName.endsWith(".mdx")
            val kind = if (isMarkdown) "markdown" else "text"
            _uiState.update {
                it.copy(
                    artifactPreview = ArtifactPreviewState(
                        title = displayTitle,
                        provider = provider,
                        loading = false,
                        preview = SyncedFilePreviewResponse(
                            ok = true,
                            name = resolvedName,
                            mimeType = mimeType?.takeIf { m -> m.isNotBlank() }
                                ?: if (isMarkdown) "text/markdown" else "text/plain",
                            kind = kind,
                            text = inlineText
                        ),
                        accountId = accountId,
                        path = path,
                        artifactId = artifactId,
                        name = resolvedName,
                        mimeType = mimeType
                    )
                )
            }
            return
        }

        if (path != null && path.startsWith("data:image/", ignoreCase = true)) {
            val comma = path.indexOf(',')
            if (comma > 0) {
                val detectedMime = path.substring(5, comma).substringBefore(';').ifBlank { mimeType ?: "image/png" }
                val b64 = path.substring(comma + 1)
                _uiState.update {
                    it.copy(
                        artifactPreview = ArtifactPreviewState(
                            title = displayTitle,
                            provider = provider,
                            loading = false,
                            preview = SyncedFilePreviewResponse(
                                ok = true,
                                name = resolvedName,
                                mimeType = detectedMime,
                                kind = "image",
                                dataBase64 = b64
                            ),
                            accountId = accountId,
                            path = path,
                            artifactId = artifactId,
                            name = resolvedName,
                            mimeType = detectedMime
                        )
                    )
                }
                return
            }
        }

        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            _uiState.update {
                it.copy(
                    artifactPreview = ArtifactPreviewState(
                        title = displayTitle,
                        provider = provider,
                        loading = false,
                        error = tr("电脑端未连接"),
                        accountId = accountId,
                        agentId = agentId,
                        path = path,
                        artifactId = artifactId,
                        name = resolvedName,
                        mimeType = mimeType
                    )
                )
            }
            return
        }

        _uiState.update {
            it.copy(
                artifactPreview = ArtifactPreviewState(
                    title = displayTitle,
                    provider = provider,
                    loading = true,
                    error = null,
                    preview = null,
                    accountId = accountId,
                    agentId = agentId,
                    path = path,
                    artifactId = artifactId,
                    name = resolvedName,
                    mimeType = mimeType
                )
            )
        }

        filePreviewJob = viewModelScope.launch {
            try {
                val resp = bridge.fetchFilePreview(
                    desktop = desktop,
                    provider = provider,
                    accountId = accountId,
                    path = path,
                    artifactId = artifactId,
                    name = resolvedName,
                    mimeType = mimeType,
                    agentId = agentId
                )
                _uiState.update { current ->
                    val active = current.artifactPreview ?: return@update current
                    current.copy(
                        artifactPreview = active.copy(
                            loading = false,
                            error = null,
                            preview = resp
                        )
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: DesktopBridgeException) {
                _uiState.update { current ->
                    val active = current.artifactPreview ?: return@update current
                    current.copy(
                        artifactPreview = active.copy(
                            loading = false,
                            error = e.message ?: tr("加载文件预览失败")
                        )
                    )
                }
            } catch (e: Exception) {
                _uiState.update { current ->
                    val active = current.artifactPreview ?: return@update current
                    current.copy(
                        artifactPreview = active.copy(
                            loading = false,
                            error = e.message ?: tr("加载文件预览失败")
                        )
                    )
                }
            }
        }
    }

    fun retryArtifactPreview() {
        val active = _uiState.value.artifactPreview ?: return
        openFileArtifactPreview(
            provider = active.provider,
            accountId = active.accountId,
            path = active.path,
            artifactId = active.artifactId,
            name = active.name,
            mimeType = active.mimeType,
            title = active.title,
            agentId = active.agentId
        )
    }

    fun dismissArtifactPreview() {
        filePreviewJob?.cancel()
        filePreviewJob = null
        _uiState.update { it.copy(artifactPreview = null) }
    }

    /** Runs a Hark Home card action (`dismiss`, `refresh`, or `prompt`). */
    fun runHarkCardAction(
        accountId: String,
        botId: String? = null,
        cardId: String,
        kind: String,
        prompt: String? = null
    ) {
        if (accountId.isBlank() || cardId.isBlank()) return
        val state = _uiState.value
        if (state.busyHarkCardId != null) return
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        _uiState.update { it.copy(busyHarkCardId = cardId) }
        viewModelScope.launch {
            try {
                val response = bridge.runHarkCardAction(
                    desktop = desktop,
                    accountId = accountId,
                    botId = botId,
                    cardId = cardId,
                    kind = kind,
                    prompt = prompt
                )
                _uiState.update { current ->
                    val updatedSurfaces = if (kind == "dismiss" && current.surfaces != null) {
                        current.surfaces.copy(
                            home = current.surfaces.home.map { group ->
                                if (group.provider == "hark" && (group.accountId == null || group.accountId == accountId)) {
                                    group.copy(items = group.items.filterNot { item -> item.id == cardId })
                                } else {
                                    group
                                }
                            }
                        )
                    } else {
                        current.surfaces
                    }
                    current.copy(busyHarkCardId = null, surfaces = updatedSurfaces)
                }
                when (kind) {
                    "prompt" -> {
                        val notice = response.message?.trim()?.takeIf { it.isNotEmpty() }?.let { tr(it) }
                            ?: tr("已发送给 Hark")
                        commandErrorChannel.send(notice)
                    }
                    "dismiss", "refresh" -> {
                        refreshSurfaces("home")
                    }
                }
            } catch (e: CancellationException) {
                _uiState.update { it.copy(busyHarkCardId = null) }
                throw e
            } catch (e: DesktopBridgeException) {
                _uiState.update { it.copy(busyHarkCardId = null) }
                commandErrorChannel.send(e.message ?: tr("执行卡片操作失败"))
            } catch (e: Exception) {
                _uiState.update { it.copy(busyHarkCardId = null) }
                commandErrorChannel.send(e.message ?: tr("执行卡片操作失败"))
            }
        }
    }

    /** Runs a Muse Feed or Ideas feedback action (`react`, `regenerate`, `update_prompt`, `idea_feedback`). */
    fun runMuseFeedAction(
        accountId: String,
        kind: String,
        unitId: String? = null,
        reaction: String? = null,
        prompt: String? = null,
        ideaId: String? = null,
        feedback: String? = null,
        onSuccess: () -> Unit = {}
    ) {
        if (accountId.isBlank() || kind.isBlank()) return
        val state = _uiState.value
        if (state.busyFeedActionKey != null) return
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        val busyKey = when (kind) {
            "react" -> "react:${unitId.orEmpty()}"
            "idea_feedback" -> "idea:${ideaId.orEmpty()}"
            else -> kind
        }
        _uiState.update { it.copy(busyFeedActionKey = busyKey) }
        viewModelScope.launch {
            try {
                val response = bridge.runMuseFeedAction(
                    desktop = desktop,
                    accountId = accountId,
                    kind = kind,
                    unitId = unitId,
                    reaction = reaction,
                    prompt = prompt,
                    ideaId = ideaId,
                    feedback = feedback
                )
                _uiState.update { current ->
                    val updatedSurfaces = current.surfaces?.let { surf ->
                        when (kind) {
                            "react" -> {
                                val nextReaction = reaction?.trim()?.takeIf { it.isNotEmpty() && it != "none" }
                                surf.copy(
                                    feed = surf.feed.map { group ->
                                        if (group.provider == "muse" && (group.accountId == null || group.accountId == accountId)) {
                                            group.copy(
                                                items = group.items.map { item ->
                                                    if (item.id == unitId || item.feedMeta?.unitId == unitId) {
                                                        item.copy(
                                                            status = nextReaction,
                                                            feedMeta = (item.feedMeta ?: com.qybaihe.botark.model.SyncedFeedMeta(unitId = unitId.orEmpty()))
                                                                .copy(reaction = nextReaction)
                                                        )
                                                    } else item
                                                }
                                            )
                                        } else group
                                    }
                                )
                            }
                            "update_prompt" -> {
                                val nextPrompt = response.prompt?.trim()?.takeIf { it.isNotEmpty() } ?: prompt?.trim()
                                surf.copy(
                                    feed = surf.feed.map { group ->
                                        if (group.key.startsWith("muse_feed") && (group.accountId == null || group.accountId == accountId)) {
                                            group.copy(
                                                items = group.items.map { item ->
                                                    val updatedMeta = (item.feedMeta ?: com.qybaihe.botark.model.SyncedFeedMeta(unitId = item.id))
                                                        .copy(prompt = nextPrompt)
                                                    if (item.id == "feed_prompt") {
                                                        item.copy(body = nextPrompt, feedMeta = updatedMeta)
                                                    } else {
                                                        item.copy(feedMeta = updatedMeta)
                                                    }
                                                }
                                            )
                                        } else group
                                    }
                                )
                            }
                            else -> surf
                        }
                    }
                    current.copy(busyFeedActionKey = null, surfaces = updatedSurfaces)
                }
                onSuccess()
                when (kind) {
                    "regenerate" -> {
                        commandErrorChannel.send(tr("已开始重新生成信息流"))
                        refreshSurfaces("feed")
                    }
                    "update_prompt" -> {
                        commandErrorChannel.send(tr("信息流提示词已更新"))
                        refreshSurfaces("feed")
                    }
                    "idea_feedback" -> {
                        commandErrorChannel.send(tr("已提交反馈"))
                    }
                }
            } catch (e: CancellationException) {
                _uiState.update { it.copy(busyFeedActionKey = null) }
                throw e
            } catch (e: DesktopBridgeException) {
                _uiState.update { it.copy(busyFeedActionKey = null) }
                commandErrorChannel.send(e.message ?: tr("执行信息流操作失败"))
            } catch (e: Exception) {
                _uiState.update { it.copy(busyFeedActionKey = null) }
                commandErrorChannel.send(e.message ?: tr("执行信息流操作失败"))
            }
        }
    }

    /** Toggles a Grok scheduled automation or routine and optimistically updates the Schedules tab. */
    fun toggleGrokSchedule(
        accountId: String,
        agentId: String,
        automationId: String,
        isEnabled: Boolean,
        isRoutine: Boolean? = null
    ) {
        if (accountId.isBlank() || agentId.isBlank() || automationId.isBlank()) return
        val state = _uiState.value
        if (state.busyScheduleId != null) return
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        _uiState.update { it.copy(busyScheduleId = automationId) }
        viewModelScope.launch {
            try {
                val resp = bridge.toggleGrokSchedule(
                    desktop = desktop,
                    accountId = accountId,
                    agentId = agentId,
                    automationId = automationId,
                    isEnabled = isEnabled,
                    isRoutine = isRoutine
                )
                val nextStatus = if (resp.isEnabled) "active" else "paused"
                _uiState.update { current ->
                    val updatedSurfaces = current.surfaces?.let { surf ->
                        surf.copy(
                            schedules = surf.schedules.map { group ->
                                if (group.provider == "grok" && (group.accountId == null || group.accountId == accountId)) {
                                    group.copy(
                                        items = group.items.map { item ->
                                            if (item.id == automationId || item.scheduleMeta?.automationId == automationId) {
                                                item.copy(status = nextStatus)
                                            } else item
                                        }
                                    )
                                } else group
                            }
                        )
                    }
                    current.copy(busyScheduleId = null, surfaces = updatedSurfaces)
                }
                commandErrorChannel.send(if (resp.isEnabled) tr("已启用定时任务") else tr("已暂停定时任务"))
                refreshSurfaces("schedules")
            } catch (e: CancellationException) {
                _uiState.update { it.copy(busyScheduleId = null) }
                throw e
            } catch (e: DesktopBridgeException) {
                _uiState.update { it.copy(busyScheduleId = null) }
                commandErrorChannel.send(e.message ?: tr("切换定时任务失败"))
            } catch (e: Exception) {
                _uiState.update { it.copy(busyScheduleId = null) }
                commandErrorChannel.send(e.message ?: tr("切换定时任务失败"))
            }
        }
    }

    /** Updates or clears Dot's Long-Term Goal from the unified Home tab. */
    fun updateDotGoal(
        accountId: String,
        goal: String,
        onSaved: () -> Unit = {}
    ) {
        if (accountId.isBlank()) return
        val state = _uiState.value
        if (state.updatingDotGoal) return
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        val trimmedGoal = goal.trim()
        _uiState.update { it.copy(updatingDotGoal = true) }
        viewModelScope.launch {
            try {
                val resp = bridge.updateDotGoal(desktop, accountId, trimmedGoal)
                val resolvedGoal = resp.goal?.trim() ?: trimmedGoal
                _uiState.update { current ->
                    val updatedSurfaces = current.surfaces?.let { surf ->
                        surf.copy(
                            home = surf.home.map { group ->
                                if (group.key.startsWith("dot_goal") && (group.accountId == null || group.accountId == accountId)) {
                                    val nextItems = if (resolvedGoal.isEmpty()) {
                                        emptyList()
                                    } else {
                                        listOf(
                                            SyncedSurfaceItem(
                                                id = "dot_goal",
                                                title = resolvedGoal.take(180),
                                                body = resolvedGoal,
                                                status = "active",
                                                badge = "Goal",
                                                provider = "dot",
                                                accountId = accountId,
                                                botId = group.botId,
                                                cardKind = "goal",
                                                actionKind = "open_bot"
                                            )
                                        )
                                    }
                                    group.copy(items = nextItems)
                                } else group
                            }
                        )
                    }
                    current.copy(updatingDotGoal = false, surfaces = updatedSurfaces)
                }
                onSaved()
                commandErrorChannel.send(if (resolvedGoal.isEmpty()) tr("Dot 目标已清除") else tr("Dot 目标已更新"))
                refreshSurfaces("home")
            } catch (e: CancellationException) {
                _uiState.update { it.copy(updatingDotGoal = false) }
                throw e
            } catch (e: DesktopBridgeException) {
                _uiState.update { it.copy(updatingDotGoal = false) }
                commandErrorChannel.send(e.message ?: tr("更新 Dot 目标失败"))
            } catch (e: Exception) {
                _uiState.update { it.copy(updatingDotGoal = false) }
                commandErrorChannel.send(e.message ?: tr("更新 Dot 目标失败"))
            }
        }
    }

    /** Launches a 1-tap Team Thread pre-seeded with a Muse Feed card so the user can discuss it with their squad. */
    fun discussFeedItemWithTeam(
        title: String,
        summary: String?,
        url: String? = null,
        onOpened: (String) -> Unit
    ) {
        val state = _uiState.value
        if (!state.canCreateRooms || state.pairedDesktop == null) {
            viewModelScope.launch {
                commandErrorChannel.send(tr("当前电脑端暂不支持新建协作群，请更新 BotArk 电脑端并重新连接"))
            }
            return
        }
        val resolvedIds = state.resolvedDefaultSquadIds
        if (resolvedIds.size < CreateRoomRequest.MIN_MEMBERS) {
            viewModelScope.launch {
                commandErrorChannel.send(tr("请先连接至少两位支持协作群的智能体"))
            }
            return
        }
        val cleanTitle = title.trim().take(CreateRoomRequest.TITLE_MAX_CHARS)
        val goalParts = buildList {
            if (cleanTitle.isNotEmpty()) {
                add("${tr("讨论信息流话题")}：$cleanTitle")
            }
            summary?.trim()?.takeIf { it.isNotEmpty() }?.let { add(it) }
            url?.trim()?.takeIf { it.isNotEmpty() }?.let { add(it) }
        }
        val goal = goalParts.joinToString("\n\n").take(CreateRoomRequest.GOAL_MAX_CHARS)
        createRoom(
            title = cleanTitle,
            goal = goal,
            memberIds = resolvedIds,
            mode = CreateRoomRequest.MODE_TEAM,
            turnLimit = CreateRoomRequest.DEFAULT_TURN_LIMIT,
            clientRequestId = RoomCreateRequestTracker.newClientRequestId(),
            pinned = false,
            onSuccess = onOpened,
            onError = { message ->
                viewModelScope.launch { commandErrorChannel.send(message) }
            }
        )
    }

    /**
     * Loads or invokes an interactive Hark panel app via the paired desktop bridge.
     * Never throws; returns `{ "ok": false, "reason": "unreachable" }` when disconnected or errored.
     */
    suspend fun runHarkPanelApp(
        accountId: String,
        cardId: String,
        action: String? = null,
        input: JsonElement? = null
    ): JsonObject {
        val unreachable = JsonObject(
            mapOf(
                "ok" to JsonPrimitive(false),
                "reason" to JsonPrimitive("unreachable")
            )
        )
        if (accountId.isBlank() || cardId.isBlank()) return unreachable
        val state = _uiState.value
        val desktop = state.pairedDesktop ?: return unreachable
        if (!state.connectionState.isDesktopReachable) return unreachable
        return try {
            val response = bridge.runHarkPanelApp(
                desktop = desktop,
                accountId = accountId,
                cardId = cardId,
                action = action,
                input = input
            )
            response.result ?: unreachable
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            unreachable
        }
    }

    /**
     * Fetches a Hark widget stylesheet via the paired desktop bridge and caches it by URL in memory
     * so switching tabs never re-fetches.
     */
    suspend fun fetchHarkStyleSheet(url: String): String? {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) return null
        harkStyleSheetCache[trimmed]?.let { return it }
        val state = _uiState.value
        val desktop = state.pairedDesktop ?: return null
        if (!state.connectionState.isDesktopReachable) return null
        return try {
            val response = bridge.fetchHarkStyleSheet(desktop, trimmed)
            val text = response.text
            if (response.ok && text != null) {
                if (text.isNotEmpty()) {
                    harkStyleSheetCache[trimmed] = text
                }
                text
            } else {
                null
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
    }

    /** Stops an active bot/room run on the desktop. Double-tap guarded per `runId`. */
    fun stopLiveRun(runId: String) {
        if (runId.isBlank() || !pendingLiveRunStops.add(runId)) return
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            pendingLiveRunStops.remove(runId)
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        _uiState.update { it.copy(stoppingLiveRunIds = it.stoppingLiveRunIds + runId) }
        viewModelScope.launch {
            try {
                val response = bridge.stopLiveRun(desktop, runId)
                removeLiveRunOptimistically(runId)
                if (!response.stopped) commandErrorChannel.send(tr("该运行已结束"))
            } catch (e: CancellationException) {
                throw e
            } catch (e: DesktopBridgeException) {
                if (e.code == "run_not_found") {
                    removeLiveRunOptimistically(runId)
                    commandErrorChannel.send(tr("该运行已结束"))
                } else {
                    commandErrorChannel.send(e.message ?: tr("停止运行失败"))
                }
            } catch (_: Exception) {
                commandErrorChannel.send(tr("停止运行失败"))
            } finally {
                pendingLiveRunStops.remove(runId)
                _uiState.update { it.copy(stoppingLiveRunIds = it.stoppingLiveRunIds - runId) }
            }
        }
    }

    private fun removeLiveRunOptimistically(runId: String) {
        _uiState.update { st ->
            val current = st.snapshot.activeRuns ?: return@update st
            val next = current.filterNot { it.runId == runId }
            if (next.size == current.size) return@update st
            st.copy(snapshot = st.snapshot.copy(activeRuns = next))
        }
    }

    /** Refreshes the cached desktop prompt template library; keeps the previous cache on failure. */
    fun refreshPromptTemplates(desktop: PairedDesktopInfo? = _uiState.value.pairedDesktop) {
        val target = desktop ?: return
        if (!_uiState.value.connectionState.isDesktopReachable) return
        promptTemplatesJob?.cancel()
        promptTemplatesJob = viewModelScope.launch {
            try {
                val templates = bridge.fetchPromptTemplates(target)
                if (_uiState.value.pairedDesktop?.deviceId != target.deviceId) return@launch
                _uiState.update { it.copy(promptTemplates = templates) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Templates are optional composer sugar; never surface connect-time noise.
            }
        }
    }

    fun exportBotTranscript(botId: String, format: String, onResult: (Result<TranscriptExportApiResponse>) -> Unit) {
        exportTranscript(onResult) { desktop -> bridge.exportBot(desktop, botId, format) }
    }

    fun exportRoomTranscript(roomId: String, format: String, onResult: (Result<TranscriptExportApiResponse>) -> Unit) {
        exportTranscript(onResult) { desktop -> bridge.exportRoom(desktop, roomId, format) }
    }

    private fun exportTranscript(
        onResult: (Result<TranscriptExportApiResponse>) -> Unit,
        fetch: suspend (PairedDesktopInfo) -> TranscriptExportApiResponse
    ) {
        if (transcriptExportInFlight) return
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            onResult(Result.failure(DesktopBridgeException(tr("导出对话需要连接电脑端"))))
            return
        }
        transcriptExportInFlight = true
        _uiState.update { it.copy(exportingTranscript = true) }
        viewModelScope.launch {
            try {
                onResult(Result.success(fetch(desktop)))
            } catch (e: CancellationException) {
                throw e
            } catch (e: DesktopBridgeException) {
                onResult(Result.failure(e))
            } catch (e: Exception) {
                onResult(Result.failure(DesktopBridgeException(e.message ?: tr("导出对话失败"))))
            } finally {
                transcriptExportInFlight = false
                _uiState.update { it.copy(exportingTranscript = false) }
            }
        }
    }

    /** Sends an assistant reply in a branched room back to its parent room as a conclusion. */
    fun sendConclusionToParent(roomId: String, messageId: String, onSent: () -> Unit = {}) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        val key = "$roomId\u001F$messageId"
        if (!pendingConclusionKeys.add(key)) return
        viewModelScope.launch {
            try {
                bridge.sendConclusion(desktop, roomId, messageId)
                onSent()
            } catch (e: CancellationException) {
                throw e
            } catch (e: DesktopBridgeException) {
                commandErrorChannel.send(e.message ?: tr("发送结论到主群失败"))
            } catch (_: Exception) {
                commandErrorChannel.send(tr("发送结论到主群失败"))
            } finally {
                pendingConclusionKeys.remove(key)
            }
        }
    }

    fun startQuickTeamThread(
        memberBotIds: List<String>? = null,
        onOpened: (String) -> Unit
    ) {
        val state = _uiState.value
        if (!state.canCreateRooms || state.pairedDesktop == null) {
            viewModelScope.launch {
                commandErrorChannel.send(tr("当前电脑端暂不支持新建协作群，请更新 BotArk 电脑端并重新连接"))
            }
            return
        }
        val resolvedIds = if (memberBotIds != null) {
            resolveDefaultSquad(
                savedIds = memberBotIds,
                bots = state.snapshot.bots.filter { state.directCredential(it) == null },
                rooms = emptyList(),
                accounts = state.snapshot.accounts
            )
        } else {
            state.resolvedDefaultSquadIds
        }
        if (resolvedIds.size < CreateRoomRequest.MIN_MEMBERS) {
            viewModelScope.launch {
                commandErrorChannel.send(tr("请先连接至少两位支持协作群的智能体"))
            }
            return
        }
        createRoom(
            title = "",
            goal = "",
            memberIds = resolvedIds,
            mode = CreateRoomRequest.MODE_TEAM,
            turnLimit = CreateRoomRequest.DEFAULT_TURN_LIMIT,
            clientRequestId = RoomCreateRequestTracker.newClientRequestId(),
            pinned = false,
            onSuccess = onOpened,
            onError = { message ->
                viewModelScope.launch { commandErrorChannel.send(message) }
            }
        )
    }

    fun toggleRoomPinned(roomId: String, pinned: Boolean? = null) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("更新置顶状态失败")) {
            val response = bridge.setRoomPinned(desktop, roomId, pinned)
            _uiState.update { current ->
                val rooms = current.snapshot.rooms.map { room ->
                    if (room.id == roomId) room.copy(pinned = response.pinned) else room
                }
                val next = current.snapshot.copy(rooms = rooms)
                persistSnapshotCache(next)
                current.copy(snapshot = next)
            }
            refreshSnapshotAfterCommand(desktop)
        }
    }

    fun renameRoom(roomId: String, newTitle: String) {
        val trimmed = newTitle.trim()
        if (trimmed.isEmpty()) {
            viewModelScope.launch { commandErrorChannel.send(tr("名称不能为空")) }
            return
        }
        if (trimmed.length > CreateRoomRequest.TITLE_MAX_CHARS) {
            viewModelScope.launch {
                commandErrorChannel.send(tr("群聊名称最多 ${CreateRoomRequest.TITLE_MAX_CHARS} 个字符"))
            }
            return
        }
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("重命名会话失败")) {
            val response = bridge.renameRoom(desktop, roomId, trimmed)
            val resolvedTitle = response.title.ifBlank { trimmed }
            _uiState.update { current ->
                val rooms = current.snapshot.rooms.map { room ->
                    if (room.id == roomId) room.copy(title = resolvedTitle) else room
                }
                val next = current.snapshot.copy(rooms = rooms)
                persistSnapshotCache(next)
                current.copy(snapshot = next)
            }
            refreshSnapshotAfterCommand(desktop)
        }
    }

    fun deleteRoom(roomId: String, onDeleted: () -> Unit = {}) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("删除会话失败")) {
            bridge.deleteRoom(desktop, roomId)
            _uiState.update { current ->
                val rooms = current.snapshot.rooms.filterNot { it.id == roomId }
                val next = current.snapshot.copy(rooms = rooms)
                persistSnapshotCache(next)
                current.copy(snapshot = next)
            }
            onDeleted()
            refreshSnapshotAfterCommand(desktop)
        }
    }

    fun deleteBot(botId: String, onDeleted: () -> Unit = {}) {
        val state = _uiState.value
        val targetBot = state.snapshot.bots.firstOrNull { it.id == botId }
        if (targetBot != null && (targetBot.isStandaloneWeb || targetBot.id.startsWith("bot_and_"))) {
            removeStandaloneBot(botId)
            onDeleted()
            return
        }
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            viewModelScope.launch { commandErrorChannel.send(tr("电脑端未连接")) }
            return
        }
        launchDesktopCommand(tr("移除智能体失败")) {
            bridge.deleteBot(desktop, botId)
            if (botId in _uiState.value.defaultSquadBotIds) {
                saveDefaultSquad(_uiState.value.defaultSquadBotIds.filterNot { it == botId })
            }
            _uiState.update { current ->
                val snap = current.snapshot
                val newBots = snap.bots.filterNot { it.id == botId }
                val newMessages = snap.messages.toMutableMap().apply { remove(botId) }
                val next = snap.copy(
                    bots = newBots,
                    messages = newMessages,
                    selectedBotId = if (snap.selectedBotId == botId) null else snap.selectedBotId
                )
                persistSnapshotCache(next)
                current.copy(snapshot = next)
            }
            onDeleted()
            refreshSnapshotAfterCommand(desktop)
        }
    }

    fun createRoom(
        title: String,
        goal: String,
        memberIds: List<String>,
        mode: String,
        turnLimit: Int,
        clientRequestId: String,
        pinned: Boolean? = null,
        onSuccess: (String) -> Unit,
        onError: (String) -> Unit
    ) {
        val validationError = BotArkUiState.validateRoomCreation(title, goal, memberIds, turnLimit, mode)
        if (validationError != null) {
            onError(validationError)
            return
        }
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (!state.canCreateRooms || desktop == null) {
            onError(tr("当前电脑端暂不支持新建协作群，请更新 BotArk 电脑端并重新连接"))
            return
        }
        if (state.creatingRoom) return
        val request = CreateRoomRequest(
            memberIds = memberIds,
            clientRequestId = clientRequestId,
            mode = mode,
            turnLimit = turnLimit,
            title = title.trim(),
            goal = goal.trim().takeIf { it.isNotEmpty() },
            pinned = pinned
        )
        _uiState.update { it.copy(creatingRoom = true) }
        viewModelScope.launch {
            try {
                val response = bridge.createRoom(desktop, request)
                val roomId = response.roomId
                if (roomId.isNullOrBlank()) {
                    _uiState.update { it.copy(creatingRoom = false) }
                    onError(tr("电脑端返回数据无效：缺少协作群 ID"))
                    return@launch
                }
                _uiState.update { current ->
                    val created = response.room
                    val rooms = if (created == null) {
                        current.snapshot.rooms
                    } else {
                        val existingIdx = current.snapshot.rooms.indexOfFirst { it.id == created.id }
                        if (existingIdx >= 0) {
                            current.snapshot.rooms.toMutableList().apply { this[existingIdx] = created }
                        } else {
                            listOf(created) + current.snapshot.rooms
                        }
                    }
                    val nextSnapshot = current.snapshot.copy(rooms = rooms)
                    persistSnapshotCache(nextSnapshot)
                    current.copy(snapshot = nextSnapshot, creatingRoom = false)
                }
                onSuccess(roomId)
            } catch (e: CancellationException) {
                _uiState.update { it.copy(creatingRoom = false) }
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(creatingRoom = false) }
                onError(e.message ?: tr("创建协作群失败"))
            }
        }
    }

    private fun updateLocalRelayRoomMessage(
        roomId: String,
        messageId: String,
        change: (SyncedRoomMessage) -> SyncedRoomMessage?
    ) {
        _uiState.update { state ->
            val idx = state.snapshot.rooms.indexOfFirst { it.id == roomId }
            if (idx < 0) return@update state
            val room = state.snapshot.rooms[idx]
            val existingIdx = room.messages.indexOfFirst { it.id == messageId }
            val updated = if (existingIdx >= 0) {
                room.messages.mapNotNull { msg ->
                    if (msg.id == messageId && msg.isLocalRelayMessage) change(msg) else msg
                }
            } else {
                val created = change(
                    SyncedRoomMessage(id = messageId, author = "User", isLocalRelayMessage = true)
                )
                if (created != null) room.messages + created else room.messages
            }
            val rooms = state.snapshot.rooms.toMutableList().apply {
                this[idx] = room.copy(messages = updated)
            }
            state.copy(snapshot = state.snapshot.copy(rooms = rooms))
        }
    }

    fun decideApproval(item: PendingApprovalItem, decision: String) {
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop != null && state.connectionState.isDesktopReachable) {
            launchDesktopCommand(tr("审批提交失败")) {
                val key = item.accountId to item.approval.id
                if (!pendingDesktopApprovals.add(key)) return@launchDesktopCommand
                try {
                    bridge.decideApproval(desktop, item.accountId, item.platformId, item.approval.id, decision)
                    dismissApproval(item)
                } finally {
                    pendingDesktopApprovals.remove(key)
                }
            }
        } else if (item.platformId == PlatformId.HERMES) {
            val credential = state.directHermesCredentials.firstOrNull { it.accountId == item.accountId } ?: return
            dismissApproval(item)
            viewModelScope.launch {
                runCatching { directHermes.decideApproval(credential, item.approval.id, decision) }
            }
        }
    }

    private fun dismissApproval(item: PendingApprovalItem) {
        _uiState.update { st ->
            val map = st.snapshot.approvals.toMutableMap()
            map[item.accountId] = map[item.accountId].orEmpty().filterNot { it.id == item.approval.id }
            st.copy(snapshot = st.snapshot.copy(approvals = map))
        }
    }

    fun decideDecision(
        decision: SyncedDecision,
        option: SyncedDecisionOption,
        secretValue: String? = null,
        secretScope: String? = null
    ) {
        // Double-tap guard: ignore taps while this decision is already in flight.
        if (!pendingDecisionIds.add(decision.id)) return
        val state = _uiState.value
        val desktop = state.pairedDesktop
        if (desktop == null || !state.connectionState.isDesktopReachable) {
            pendingDecisionIds.remove(decision.id)
            _uiState.update {
                it.copy(
                    decisionFeedback = it.decisionFeedback + (decision.id to DecisionCardFeedback.Failed(tr("请连接电脑端 BotArk 后处理决策")))
                )
            }
            return
        }
        _uiState.update { st ->
            val clearedFeedback = if (st.decisionFeedback[decision.id] is DecisionCardFeedback.Failed) {
                st.decisionFeedback - decision.id
            } else {
                st.decisionFeedback
            }
            st.copy(
                decidingDecisionIds = st.decidingDecisionIds + decision.id,
                decidingOptionByDecisionId = st.decidingOptionByDecisionId + (decision.id to option.id),
                decisionFeedback = clearedFeedback
            )
        }
        val requestId = decisionRequestTracker.clientRequestId(decision.id, option.id)
        viewModelScope.launch {
            try {
                bridge.decideDecision(desktop, decision.id, option.id, requestId, secretValue, secretScope)
                decisionRequestTracker.clear(decision.id)
                removeDecisionOptimistically(decision.id)
                setTemporaryDecisionFeedback(decision.id, DecisionCardFeedback.Resolved(option.displayLabel))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (secretValue != null) {
                    decisionRequestTracker.clear(decision.id)
                }
                val message = e.message ?: tr("决策提交失败")
                val lowered = message.lowercase()
                when {
                    lowered.contains("expired") || lowered.contains("过期") -> {
                        removeDecisionOptimistically(decision.id)
                        setTemporaryDecisionFeedback(decision.id, DecisionCardFeedback.Expired)
                    }
                    lowered.contains("already") || lowered.contains("no longer pending") || lowered.contains("已被处理") -> {
                        removeDecisionOptimistically(decision.id)
                        setTemporaryDecisionFeedback(decision.id, DecisionCardFeedback.AlreadyResolved)
                    }
                    else -> {
                        _uiState.update {
                            it.copy(decisionFeedback = it.decisionFeedback + (decision.id to DecisionCardFeedback.Failed(message)))
                        }
                    }
                }
                commandErrorChannel.send(message)
            } finally {
                pendingDecisionIds.remove(decision.id)
                _uiState.update {
                    it.copy(
                        decidingDecisionIds = it.decidingDecisionIds - decision.id,
                        decidingOptionByDecisionId = it.decidingOptionByDecisionId - decision.id
                    )
                }
            }
        }
    }

    private fun removeDecisionOptimistically(decisionId: String) {
        _uiState.update { st ->
            val next = st.snapshot.decisions?.filterNot { it.id == decisionId }
            val updated = st.copy(snapshot = st.snapshot.copy(decisions = next))
            persistSnapshotCache(updated.snapshot)
            updated
        }
    }

    private fun setTemporaryDecisionFeedback(decisionId: String, feedback: DecisionCardFeedback) {
        feedbackJobs.remove(decisionId)?.cancel()
        _uiState.update { it.copy(decisionFeedback = it.decisionFeedback + (decisionId to feedback)) }
        feedbackJobs[decisionId] = viewModelScope.launch {
            delay(2_500L)
            feedbackJobs.remove(decisionId)
            _uiState.update { it.copy(decisionFeedback = it.decisionFeedback - decisionId) }
        }
    }

    private fun launchDesktopCommand(failure: String, action: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                action()
            } catch (e: CancellationException) {
                throw e
            } catch (e: DesktopBridgeException) {
                commandErrorChannel.send(e.message ?: failure)
            } catch (_: Exception) {
                commandErrorChannel.send(failure)
            }
        }
    }

    private fun openLiveSocket(desktop: PairedDesktopInfo) {
        reconnectJob?.cancel()
        reconnectJob = null
        stabilityJob?.cancel()
        stabilityJob = null
        socketGeneration++
        val generation = socketGeneration
        backoff.markDisconnected()
        // A fresh socket always starts with the server's full `snapshot` frame,
        // which re-anchors the patch cursor.
        patchTracker.reset()
        // OkHttp invokes WebSocketListener on a reader thread; hop to viewModelScope
        // so _uiState and backoff are only mutated on the main thread.
        bridge.connectWebSocket(
            desktop = desktop,
            onOpen = {
                viewModelScope.launch {
                    if (socketGeneration != generation) return@launch
                    val current = _uiState.value.pairedDesktop ?: return@launch
                    if (current.deviceId != desktop.deviceId) return@launch
                    backoff.markHandshakeOpened()
                    _uiState.update {
                        it.copy(
                            connectionState = BridgeConnectionState.Connected(current.hostName, current.activeHost),
                            lastDisconnectDiagnostic = null
                        )
                    }
                    stabilityJob?.cancel()
                    stabilityJob = viewModelScope.launch {
                        delay(backoff.stabilityThresholdMs)
                        if (socketGeneration == generation) backoff.resetIfStable()
                    }
                }
            },
            onEvent = { env ->
                viewModelScope.launch {
                    if (socketGeneration != generation) return@launch
                    backoff.markInboundFrame()
                    handleWsEnvelope(env)
                }
            },
            onDisconnect = { diagnostic ->
                viewModelScope.launch {
                    if (socketGeneration != generation) return@launch
                    val current = _uiState.value.pairedDesktop ?: return@launch
                    stabilityJob?.cancel()
                    stabilityJob = null
                    backoff.markDisconnected()
                    _uiState.update {
                        it.copy(
                            connectionState = BridgeConnectionState.Syncing(current.hostName, current.activeHost),
                            lastDisconnectDiagnostic = diagnostic
                        )
                    }
                    scheduleReconnect()
                }
            }
        )
    }

    private fun scheduleReconnect() {
        reconnectJob?.cancel()
        val delayMs = backoff.nextDelayMs()
        reconnectJob = viewModelScope.launch {
            delay(delayMs)
            reconnectJob = null
            if (_uiState.value.pairedDesktop != null) reconnectDesktop()
        }
    }

    private fun handleWsEnvelope(env: MobileWsEnvelope) {
        when (env.type) {
            "snapshot" -> env.snapshot?.let { snap ->
                val previous = _uiState.value.snapshot
                val merged = mergeWithLocalStandalone(previous, snap)
                snapshotSeq += 1
                patchTracker.onFullSnapshot(env.snapshotRevision, env.snapshotEpoch)
                _uiState.update {
                    it.copy(
                        snapshot = merged,
                        desktopCapabilities = env.capabilities?.toSet() ?: it.desktopCapabilities
                    )
                }
                persistSnapshotCache(_uiState.value.snapshot)
                dispatchNotifications { planSnapshotNotifications(previous, _uiState.value.snapshot) }
            }
            "snapshot_patch" -> {
                val patch = env.patch ?: return
                val previous = _uiState.value.snapshot
                when (val outcome = patchTracker.apply(previous, patch)) {
                    is SnapshotPatchOutcome.Applied -> {
                        val merged = mergeWithLocalStandalone(previous, outcome.snapshot)
                        snapshotSeq += 1
                        _uiState.update { it.copy(snapshot = merged) }
                        persistSnapshotCache(_uiState.value.snapshot)
                        dispatchNotifications { planSnapshotNotifications(previous, _uiState.value.snapshot) }
                    }
                    SnapshotPatchOutcome.NeedsFullSnapshot -> resyncSnapshotFromDesktop()
                }
            }
            "message_delta" -> {
                val botId = env.botId ?: return
                val msgId = env.messageId ?: return
                setTyping(botId, true)
                appendOrUpdateMessage(
                    botId,
                    SyncedMessage(
                        id = msgId,
                        botId = botId,
                        accountId = env.accountId.orEmpty(),
                        role = "bot",
                        text = env.text.orEmpty(),
                        createdAt = System.currentTimeMillis().toDouble(),
                        tools = env.tools,
                        media = env.media,
                        richWidgets = env.richWidgets,
                        widgets = env.widgets
                    )
                )
            }
            "message" -> {
                val botId = env.botId ?: return
                val msg = env.message ?: return
                setTyping(botId, false)
                appendOrUpdateMessage(botId, msg)
                persistSnapshotCache(_uiState.value.snapshot)
                val botName = _uiState.value.snapshot.bots.firstOrNull { it.id == botId }?.name
                if (botName != null) {
                    dispatchNotifications {
                        notificationPlanner.planLiveMessage(botId, botName, msg, appInForeground, visibleScreen)
                    }
                }
            }
            "typing" -> {
                val botId = env.botId ?: return
                env.isTyping?.let { setTyping(botId, it) }
            }
            "status" -> {
                val accId = env.accountId ?: return
                val st = env.status ?: return
                _uiState.update { state ->
                    val existing = state.snapshot.accounts[accId] ?: return@update state
                    val map = state.snapshot.accounts.toMutableMap()
                    map[accId] = existing.copy(status = st, statusDetail = env.detail)
                    state.copy(snapshot = state.snapshot.copy(accounts = map))
                }
            }
            "approvals" -> {
                val accId = env.accountId ?: return
                val pending = env.pending ?: return
                _uiState.update { state ->
                    val map = state.snapshot.approvals.toMutableMap()
                    map[accId] = pending
                    state.copy(snapshot = state.snapshot.copy(approvals = map))
                }
                val state = _uiState.value
                dispatchNotifications {
                    notificationPlanner.planLiveApprovals(
                        accountId = accId,
                        pending = pending,
                        supportsDecisionInbox = state.supportsDecisionInbox,
                        appInForeground = appInForeground,
                        visible = visibleScreen,
                        botName = botNameForAccount(state.snapshot, accId)
                    )
                }
            }
            "decisions" -> {
                val decisions = env.decisions ?: return
                _uiState.update { state ->
                    state.copy(snapshot = state.snapshot.copy(decisions = decisions))
                }
                val state = _uiState.value
                dispatchNotifications {
                    notificationPlanner.planLiveDecisions(
                        decisions = decisions,
                        supportsDecisionInbox = state.supportsDecisionInbox,
                        appInForeground = appInForeground,
                        visible = visibleScreen,
                        nowMs = System.currentTimeMillis().toDouble(),
                        botNameForDecision = { state.botName(it) }
                    )
                }
            }
        }
    }

    private fun planSnapshotNotifications(previous: WorkspaceSnapshot, next: WorkspaceSnapshot): NotificationPlan {
        val state = _uiState.value
        return notificationPlanner.planSnapshot(
            previous = previous,
            next = next,
            supportsDecisionInbox = state.supportsDecisionInbox,
            appInForeground = appInForeground,
            visible = visibleScreen,
            nowMs = System.currentTimeMillis().toDouble(),
            botNameForDecision = { state.botName(it) },
            botNameForAccount = { botNameForAccount(next, it) },
            botNameForBot = { botId -> next.bots.firstOrNull { it.id == botId }?.name }
        )
    }

    private fun dispatchNotifications(plan: () -> NotificationPlan) {
        val result = runCatching(plan).getOrNull() ?: return
        if (result.toPost.isNotEmpty() || result.toCancelIds.isNotEmpty()) {
            notificationPoster.apply(result)
        }
    }

    private fun botNameForAccount(snapshot: WorkspaceSnapshot, accountId: String): String =
        snapshot.bots.firstOrNull { it.activeAccountId == accountId }?.name
            ?: snapshot.accounts[accountId]?.displayName?.takeIf { it.isNotBlank() }
            ?: "BotArk"

    private fun mergeWithLocalStandalone(
        current: WorkspaceSnapshot,
        desktop: WorkspaceSnapshot
    ): WorkspaceSnapshot {
        val incoming = desktop.carryingLocalRelayMessages(current)
        val incomingIds = incoming.bots.mapTo(hashSetOf()) { it.id }
        val localOnly = current.bots.filter {
            (it.isStandaloneWeb || it.id.startsWith("bot_and_")) && it.id !in incomingIds
        }
        if (localOnly.isEmpty()) return incoming
        val groups = if (incoming.groups.isNotEmpty()) incoming.groups else listOf(SyncedGroup("grp_standalone", tr("个人智能体")))
        val fallbackGroupId = groups.first().id
        val groupIds = groups.mapTo(hashSetOf()) { it.id }
        val accounts = incoming.accounts.toMutableMap()
        val messages = incoming.messages.toMutableMap()
        val extraBots = localOnly.map { bot ->
            current.accounts[bot.activeAccountId]?.let { accounts[bot.activeAccountId] = it }
            current.messages[bot.id]?.let { messages[bot.id] = it }
            if (bot.groupId in groupIds) bot else bot.copy(groupId = fallbackGroupId)
        }
        return incoming.copy(
            groups = groups,
            accounts = accounts,
            bots = incoming.bots + extraBots,
            messages = messages
        )
    }

    private fun mergeDirectCreds(incoming: List<DirectHermesCredential>): List<DirectHermesCredential> {
        if (incoming.isEmpty()) return _uiState.value.directHermesCredentials
        val map = _uiState.value.directHermesCredentials.associateBy { it.accountId }.toMutableMap()
        incoming.forEach { map[it.accountId] = it }
        val merged = map.values.toList()
        vault.saveDirectHermesCredentials(merged)
        return merged
    }

    private fun appendOrUpdateMessage(botId: String, msg: SyncedMessage) {
        _uiState.update { st ->
            val list = st.snapshot.messages[botId].orEmpty().toMutableList()
            val idx = list.indexOfFirst { it.id == msg.id }
            if (idx >= 0) list[idx] = msg else list.add(msg)
            val map = st.snapshot.messages.toMutableMap().apply { put(botId, list) }
            st.copy(snapshot = st.snapshot.copy(messages = map))
        }
    }

    private fun markDelivery(botId: String, messageId: String, delivery: String, error: String?) {
        _uiState.update { st ->
            val list = st.snapshot.messages[botId].orEmpty().map {
                if (it.id == messageId) it.copy(delivery = delivery, error = error) else it
            }
            val map = st.snapshot.messages.toMutableMap().apply { put(botId, list) }
            st.copy(snapshot = st.snapshot.copy(messages = map))
        }
    }

    private fun updateLocalRelayMessage(botId: String, messageId: String, change: (SyncedMessage) -> SyncedMessage?) {
        _uiState.update { state ->
            val list = state.snapshot.messages[botId] ?: return@update state
            val updated = list.mapNotNull { message ->
                if (message.id == messageId && message.isLocalRelayMessage) change(message) else message
            }
            state.copy(snapshot = state.snapshot.copy(messages = state.snapshot.messages + (botId to updated)))
        }
    }

    private fun setTyping(botId: String, typing: Boolean) {
        _uiState.update { st ->
            val map = st.typingByBotId.toMutableMap().apply { put(botId, typing) }
            st.copy(typingByBotId = map)
        }
    }

    private fun updateBotSession(botId: String, sessionId: String?) {
        if (sessionId.isNullOrBlank()) return
        _uiState.update { st ->
            val bots = st.snapshot.bots.map {
                if (it.id == botId) it.copy(activeSessionId = sessionId) else it
            }
            st.copy(snapshot = st.snapshot.copy(bots = bots))
        }
    }

    override fun onCleared() {
        bridge.disconnectWebSocket()
        super.onCleared()
    }

    companion object {
        const val MAX_RESYNC_ATTEMPTS = 3
        const val RESYNC_RETRY_BASE_MS = 1_000L
        private const val TEAM_PREFS_NAME = "botark_team_prefs"
        private const val KEY_DEFAULT_SQUAD_BOT_IDS = "default_squad_bot_ids"
    }
}
