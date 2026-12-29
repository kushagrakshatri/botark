package com.qybaihe.botark

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color as AndroidColor
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ChatBubble
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Sensors
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.Icon
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.service.LocalNotificationPoster
import com.qybaihe.botark.service.VisibleScreen
import com.qybaihe.botark.ui.components.ArtifactPreviewSheet
import com.qybaihe.botark.ui.screens.AddBotPickerSheet
import com.qybaihe.botark.ui.screens.AddHermesDialog
import com.qybaihe.botark.ui.screens.AddStandaloneWebBotSheet
import com.qybaihe.botark.ui.screens.ApprovalsScreen
import com.qybaihe.botark.ui.screens.BotListScreen
import com.qybaihe.botark.ui.screens.ChatScreen
import com.qybaihe.botark.ui.screens.CreateRoomSheet
import com.qybaihe.botark.ui.screens.HomeScreen
import com.qybaihe.botark.ui.screens.QRScannerSheet
import com.qybaihe.botark.ui.screens.RoomChatScreen
import com.qybaihe.botark.ui.screens.RoomsScreen
import com.qybaihe.botark.ui.screens.StandaloneWebScreen
import com.qybaihe.botark.ui.screens.SyncSettingsScreen
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.ui.theme.BotArkTheme
import com.qybaihe.botark.viewmodel.BotArkViewModel

enum class MainTab(val label: String, val icon: ImageVector) {
    HOME(tr("首页"), Icons.Rounded.Home),
    CHATS(tr("对话"), Icons.Rounded.ChatBubble),
    ROOMS(tr("协作群"), Icons.Rounded.Groups),
    APPROVALS(tr("审批"), Icons.Rounded.VerifiedUser),
    SYNC(tr("同步"), Icons.Rounded.Sensors)
}

class MainActivity : ComponentActivity() {
    private val viewModel: BotArkViewModel by viewModels()
    private lateinit var notificationPoster: LocalNotificationPoster

    private val navReducer = NotificationNavReducer()
    private val navEventState = mutableStateOf<NotificationNavEvent?>(null)
    private val notifPermissionGranted = mutableStateOf(false)

    private val foregroundObserver = LifecycleEventObserver { _, event ->
        when (event) {
            Lifecycle.Event.ON_RESUME -> viewModel.onAppForegrounded()
            Lifecycle.Event.ON_PAUSE -> viewModel.onAppBackgrounded()
            else -> Unit
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
        )
        notificationPoster = LocalNotificationPoster(this)
        notificationPoster.ensureChannels()
        notifPermissionGranted.value = notificationPoster.hasPermission()
        lifecycle.addObserver(foregroundObserver)
        handleIncomingIntent(intent)

        setContent {
            BotArkTheme {
                BotArkRoot(
                    viewModel = viewModel,
                    navEvent = navEventState.value,
                    notificationPermissionGranted = notifPermissionGranted.value,
                    onNotificationPermissionResult = { granted -> notifPermissionGranted.value = granted }
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onDestroy() {
        lifecycle.removeObserver(foregroundObserver)
        super.onDestroy()
    }

    private fun emitNav(tab: String?, botId: String? = null, roomId: String? = null) {
        navReducer.reduce(tab, botId, roomId)?.let { navEventState.value = it }
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        val data = intent.data
        if (data != null && data.scheme.equals("botark", ignoreCase = true)) {
            viewModel.pair(data.toString())
        }
        intent.getStringExtra(EXTRA_NOTIF_TAB)?.let { tab ->
            emitNav(
                tab = tab,
                botId = intent.getStringExtra(EXTRA_NOTIF_BOT_ID),
                roomId = intent.getStringExtra(EXTRA_NOTIF_ROOM_ID)
            )
        }
        if (BuildConfig.DEBUG) {
            intent.getStringExtra("pair_uri")?.takeIf { it.isNotBlank() }?.let { uri ->
                viewModel.pair(uri)
            }
            intent.getStringExtra("open_bot")?.takeIf { it.isNotBlank() }?.let { botId ->
                emitNav(NotificationNavReducer.TAB_CHATS, botId = botId)
            } ?: intent.getStringExtra("open_room")?.takeIf { it.isNotBlank() }?.let { roomId ->
                emitNav(NotificationNavReducer.TAB_ROOMS, roomId = roomId)
            } ?: intent.getStringExtra("open_tab")?.let { tab ->
                emitNav(tab)
            }
        }
    }

    companion object {
        const val EXTRA_NOTIF_TAB = "botark.notif.tab"
        const val EXTRA_NOTIF_BOT_ID = "botark.notif.bot_id"
        const val EXTRA_NOTIF_ROOM_ID = "botark.notif.room_id"
        const val NOTIF_TAB_APPROVALS = NotificationNavReducer.TAB_APPROVALS
        const val NOTIF_TAB_CHATS = NotificationNavReducer.TAB_CHATS
        const val NOTIF_TAB_ROOMS = NotificationNavReducer.TAB_ROOMS
        const val NOTIF_PREFS = "botark_notifications"
        const val PREF_ASKED_POST_NOTIFICATIONS = "asked_post_notifications"
    }
}

private fun NavTab.toMainTab(): MainTab = when (this) {
    NavTab.HOME -> MainTab.HOME
    NavTab.CHATS -> MainTab.CHATS
    NavTab.ROOMS -> MainTab.ROOMS
    NavTab.APPROVALS -> MainTab.APPROVALS
    NavTab.SYNC -> MainTab.SYNC
}

@Composable
private fun RequestNotificationPermissionEffect(
    shouldRequest: Boolean,
    alreadyGranted: Boolean,
    onResult: (Boolean) -> Unit
) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember(context) {
        context.getSharedPreferences(MainActivity.NOTIF_PREFS, android.content.Context.MODE_PRIVATE)
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        onResult(granted)
    }
    LaunchedEffect(shouldRequest) {
        if (!shouldRequest) return@LaunchedEffect
        val granted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            onResult(true)
            return@LaunchedEffect
        }
        // Persist across rotation / process recreation so the system prompt is shown at most once.
        val alreadyAsked = prefs.getBoolean(MainActivity.PREF_ASKED_POST_NOTIFICATIONS, false)
        if (!alreadyGranted && !alreadyAsked) {
            prefs.edit().putBoolean(MainActivity.PREF_ASKED_POST_NOTIFICATIONS, true).apply()
            launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}

@Composable
private fun BotArkRoot(
    viewModel: BotArkViewModel,
    navEvent: NotificationNavEvent?,
    notificationPermissionGranted: Boolean,
    onNotificationPermissionResult: (Boolean) -> Unit
) {
    val palette = ArkColors.current
    val state by viewModel.uiState.collectAsState()
    val commandSnackbar = remember { SnackbarHostState() }

    RequestNotificationPermissionEffect(
        shouldRequest = state.pairedDesktop != null || state.hasStandaloneBots,
        alreadyGranted = notificationPermissionGranted,
        onResult = onNotificationPermissionResult
    )

    var currentTab by remember { mutableStateOf(MainTab.HOME) }
    var activeBotId by remember { mutableStateOf<String?>(null) }
    var activeRoomId by remember { mutableStateOf<String?>(null) }
    var showScanner by remember { mutableStateOf(false) }
    var showCreateRoom by remember { mutableStateOf(false) }
    var showAddHermes by remember { mutableStateOf(false) }
    var showAddPicker by remember { mutableStateOf(false) }
    var pendingWebPlatform by remember { mutableStateOf<PlatformId?>(null) }

    val handlePickPlatform: (PlatformId) -> Unit = { platform ->
        // Orca is desktop-configured and synced to the phone; it is excluded
        // from the standalone picker and must never start a phone-side add flow.
        if (platform == PlatformId.ORCA) {
            // no-op
        } else if (platform == PlatformId.HERMES) {
            showAddHermes = true
        } else {
            pendingWebPlatform = platform
        }
    }

    // Keyed on the whole event (including its monotonic nonce) so tapping a second
    // notification with the same target still navigates after the user switched tabs.
    LaunchedEffect(navEvent) {
        val event = navEvent ?: return@LaunchedEffect
        currentTab = event.target.tab.toMainTab()
        activeBotId = event.target.botId
        activeRoomId = event.target.roomId
    }
    LaunchedEffect(currentTab, activeBotId, activeRoomId) {
        val visible: VisibleScreen = when {
            activeBotId != null && currentTab == MainTab.CHATS -> VisibleScreen.BotChat(activeBotId!!)
            activeRoomId != null && currentTab == MainTab.ROOMS -> VisibleScreen.RoomChat(activeRoomId!!)
            currentTab == MainTab.APPROVALS -> VisibleScreen.Approvals
            else -> VisibleScreen.Other
        }
        viewModel.setVisibleScreen(visible)
    }
    LaunchedEffect(viewModel) {
        viewModel.commandErrors.collect { commandSnackbar.showSnackbar(it) }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        if (activeBotId != null && currentTab == MainTab.CHATS) {
            val activeBot = state.snapshot.bots.firstOrNull { it.id == activeBotId }
            if (activeBot?.isStandaloneWeb == true) {
                StandaloneWebScreen(
                    state = state,
                    botId = activeBotId!!,
                    onBack = { activeBotId = null },
                    onRemoveBot = { viewModel.removeStandaloneBot(it) }
                )
            } else {
                ChatScreen(
                    state = state,
                    botId = activeBotId!!,
                    onBack = { activeBotId = null },
                    onSend = { bot, text, attachments -> viewModel.sendMessage(bot, text, attachments) },
                    onStop = { bot -> viewModel.stopGeneration(bot) },
                    onNewSession = { bot -> viewModel.startNewSession(bot) },
                    onDecideApproval = { item, dec -> viewModel.decideApproval(item, dec) },
                    onDeleteBot = { bot ->
                        viewModel.deleteBot(bot.id) {
                            if (activeBotId == bot.id) activeBotId = null
                        }
                    },
                    onExportTranscript = { id, format, onResult ->
                        viewModel.exportBotTranscript(id, format, onResult)
                    },
                    onOpenArtifactPreview = { provider, accountId, path, artifactId, name, mimeType, inlineText, inlineHtml, title ->
                        viewModel.openFileArtifactPreview(
                            provider = provider,
                            accountId = accountId,
                            path = path,
                            artifactId = artifactId,
                            name = name,
                            mimeType = mimeType,
                            inlineText = inlineText,
                            inlineHtml = inlineHtml,
                            title = title
                        )
                    }
                )
            }
        } else if (activeRoomId != null && currentTab == MainTab.ROOMS) {
            RoomChatScreen(
                state = state,
                roomId = activeRoomId!!,
                onBack = { activeRoomId = null },
                onSend = { roomId, text, routingMode -> viewModel.sendRoomMessage(roomId, text, routingMode) },
                onStop = { roomId -> viewModel.stopRoom(roomId) },
                onOpenRoom = { parentId -> activeRoomId = parentId },
                onSendConclusion = { roomId, messageId, onSent ->
                    viewModel.sendConclusionToParent(roomId, messageId, onSent)
                },
                onContinueGoal = { viewModel.continueRoomGoal(it) },
                onMarkGoalDone = { viewModel.markRoomGoalDone(it) },
                onRetryPeer = { roomId, botId -> viewModel.retryRoomPeer(roomId, botId) },
                onSkipPeer = { roomId, botId -> viewModel.skipRoomPeer(roomId, botId) },
                onResolveApproval = { roomId, approvalId, approved, option, note ->
                    viewModel.resolveRoomApproval(roomId, approvalId, approved, option, note)
                },
                onStartQuickTeamThread = { memberIds ->
                    viewModel.startQuickTeamThread(memberBotIds = memberIds) { newRoomId ->
                        currentTab = MainTab.ROOMS
                        activeRoomId = newRoomId
                    }
                },
                onTogglePinRoom = { roomId, pinned -> viewModel.toggleRoomPinned(roomId, pinned) },
                onRenameRoom = { roomId, newTitle -> viewModel.renameRoom(roomId, newTitle) },
                onDeleteRoom = { roomId ->
                    viewModel.deleteRoom(roomId) {
                        if (activeRoomId == roomId) activeRoomId = null
                    }
                },
                onExportTranscript = { id, format, onResult ->
                    viewModel.exportRoomTranscript(id, format, onResult)
                },
                onOpenArtifactPreview = { provider, accountId, path, artifactId, name, mimeType, inlineText, inlineHtml, title ->
                    viewModel.openFileArtifactPreview(
                        provider = provider,
                        accountId = accountId,
                        path = path,
                        artifactId = artifactId,
                        name = name,
                        mimeType = mimeType,
                        inlineText = inlineText,
                        inlineHtml = inlineHtml,
                        title = title
                    )
                }
            )
        } else {
            when (currentTab) {
                MainTab.HOME -> HomeScreen(
                    state = state,
                    onOpenBot = { botId ->
                        activeRoomId = null
                        currentTab = MainTab.CHATS
                        activeBotId = botId
                    },
                    onOpenApprovals = {
                        activeBotId = null
                        activeRoomId = null
                        currentTab = MainTab.APPROVALS
                    },
                    onOpenLiveRuns = {
                        activeBotId = null
                        activeRoomId = null
                        currentTab = if (state.liveRuns.isNotEmpty() && state.liveRuns.all { it.isRoom }) {
                            MainTab.ROOMS
                        } else {
                            MainTab.CHATS
                        }
                    },
                    onOpenScanner = { showScanner = true },
                    onOpenSync = { currentTab = MainTab.SYNC },
                    onReconnect = { viewModel.reconnectDesktop() },
                    onRefreshSurfaces = { section -> viewModel.refreshSurfaces(section) },
                    onExecuteIdeaCard = { accountId, ideaCardId ->
                        viewModel.executeIdeaCard(accountId, ideaCardId)
                    },
                    onHarkCardAction = { accountId, botId, cardId, kind, prompt ->
                        viewModel.runHarkCardAction(accountId, botId, cardId, kind, prompt)
                    },
                    onRunHarkPanelApp = { accountId, cardId, action, input ->
                        viewModel.runHarkPanelApp(accountId, cardId, action, input)
                    },
                    onFetchHarkStyleSheet = { url ->
                        viewModel.fetchHarkStyleSheet(url)
                    },
                    onPreviewArtifact = { item, fallbackAccountId ->
                        viewModel.openArtifactPreview(item, fallbackAccountId)
                    },
                    onMuseFeedAction = { accountId, kind, unitId, reaction, prompt, ideaId, feedback, onSuccess ->
                        viewModel.runMuseFeedAction(
                            accountId = accountId,
                            kind = kind,
                            unitId = unitId,
                            reaction = reaction,
                            prompt = prompt,
                            ideaId = ideaId,
                            feedback = feedback,
                            onSuccess = onSuccess
                        )
                    },
                    onDiscussFeedItem = { title, summary, url ->
                        viewModel.discussFeedItemWithTeam(title = title, summary = summary, url = url) { newRoomId ->
                            activeBotId = null
                            currentTab = MainTab.ROOMS
                            activeRoomId = newRoomId
                        }
                    },
                    onToggleGrokSchedule = { accountId, agentId, automationId, isEnabled, isRoutine ->
                        viewModel.toggleGrokSchedule(
                            accountId = accountId,
                            agentId = agentId,
                            automationId = automationId,
                            isEnabled = isEnabled,
                            isRoutine = isRoutine
                        )
                    },
                    onUpdateDotGoal = { accountId, goal, onSaved ->
                        viewModel.updateDotGoal(accountId = accountId, goal = goal, onSaved = onSaved)
                    }
                )
                MainTab.CHATS -> BotListScreen(
                    state = state,
                    onOpenBot = { activeBotId = it },
                    onOpenScanner = { showScanner = true },
                    onOpenAddPicker = { showAddPicker = true },
                    onPickPlatform = handlePickPlatform,
                    onReconnect = { viewModel.reconnectDesktop() },
                    onDeleteBot = { bot ->
                        viewModel.deleteBot(bot.id) {
                            if (activeBotId == bot.id) activeBotId = null
                        }
                    },
                    onOpenRoom = { roomId ->
                        activeBotId = null
                        currentTab = MainTab.ROOMS
                        activeRoomId = roomId
                    },
                    onStopLiveRun = { viewModel.stopLiveRun(it) }
                )
                MainTab.ROOMS -> RoomsScreen(
                    state = state,
                    onOpenRoom = { activeRoomId = it },
                    onOpenScanner = { showScanner = true },
                    onReconnect = { viewModel.reconnectDesktop() },
                    onOpenCreateRoom = { showCreateRoom = true },
                    onStartQuickTeamThread = { memberIds ->
                        viewModel.startQuickTeamThread(memberBotIds = memberIds) { newRoomId ->
                            currentTab = MainTab.ROOMS
                            activeRoomId = newRoomId
                        }
                    },
                    onTogglePinRoom = { roomId, pinned -> viewModel.toggleRoomPinned(roomId, pinned) },
                    onRenameRoom = { roomId, newTitle -> viewModel.renameRoom(roomId, newTitle) },
                    onDeleteRoom = { roomId ->
                        viewModel.deleteRoom(roomId) {
                            if (activeRoomId == roomId) activeRoomId = null
                        }
                    },
                    onOpenBot = { botId ->
                        activeRoomId = null
                        currentTab = MainTab.CHATS
                        activeBotId = botId
                    },
                    onStopLiveRun = { viewModel.stopLiveRun(it) }
                )
                MainTab.APPROVALS -> ApprovalsScreen(
                    state = state,
                    onDecide = { item, dec -> viewModel.decideApproval(item, dec) },
                    onDecideDecision = { decision, option -> viewModel.decideDecision(decision, option) },
                    onSubmitSecret = { decision, option, value, scope -> viewModel.decideDecision(decision, option, value, scope) }
                )
                MainTab.SYNC -> SyncSettingsScreen(
                    state = state,
                    onOpenScanner = { showScanner = true },
                    onReconnect = { viewModel.reconnectDesktop() },
                    onUnpair = { viewModel.unpairDesktop() },
                    onOpenAddHermes = { showAddHermes = true },
                    onImportBundle = { bytes, key -> viewModel.importOfflineBundle(bytes, key) },
                    onWipeAll = { viewModel.wipeAllLocalData() }
                )
            }
        }

        // Signature Floating Obsidian Capsule Dock (smoothly hides inside Chat/Web for edge-to-edge immersion!)
        AnimatedVisibility(
            visible = activeBotId == null && activeRoomId == null,
            enter = fadeIn() + slideInVertically { it / 2 },
            exit = fadeOut() + slideOutVertically { it / 2 },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 12.dp)
        ) {
            FloatingObsidianDock(
                currentTab = currentTab,
                pendingApprovals = state.inboxBadgeCount,
                onSelect = { tab ->
                    activeBotId = null
                    activeRoomId = null
                    currentTab = tab
                }
            )
        }
        SnackbarHost(
            hostState = commandSnackbar,
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = if (activeBotId == null && activeRoomId == null) 72.dp else 0.dp)
        )
    }

    if (showScanner) {
        QRScannerSheet(
            pairingBusy = state.pairingBusy,
            lastError = state.lastError,
            onPair = { uri ->
                viewModel.pair(uri) { showScanner = false }
            },
            onDismiss = { showScanner = false }
        )
    }

    if (showCreateRoom) {
        CreateRoomSheet(
            state = state,
            onCreate = { title, goal, memberIds, mode, turnLimit, pinned, clientRequestId, _, onError ->
                viewModel.createRoom(
                    title = title,
                    goal = goal,
                    memberIds = memberIds,
                    mode = mode,
                    turnLimit = turnLimit,
                    clientRequestId = clientRequestId,
                    pinned = pinned,
                    onSuccess = { roomId ->
                        showCreateRoom = false
                        currentTab = MainTab.ROOMS
                        activeRoomId = roomId
                    },
                    onError = onError
                )
            },
            onSaveDefaultSquad = { botIds -> viewModel.saveDefaultSquad(botIds) },
            onDismiss = { if (!state.creatingRoom) showCreateRoom = false }
        )
    }

    if (showAddHermes) {
        AddHermesDialog(
            onAdd = { name, url, key, model ->
                viewModel.addStandaloneHermes(name, url, key, model)
            },
            onDismiss = { showAddHermes = false }
        )
    }

    if (showAddPicker) {
        AddBotPickerSheet(
            onPickPlatform = handlePickPlatform,
            onOpenScanner = { showScanner = true },
            onDismiss = { showAddPicker = false }
        )
    }

    pendingWebPlatform?.let { platform ->
        AddStandaloneWebBotSheet(
            platform = platform,
            onCreate = { name ->
                val created = viewModel.addStandaloneWebBot(platformId = platform, name = name)
                currentTab = MainTab.CHATS
                activeBotId = created.id
            },
            onSwitchToQR = { showScanner = true },
            onDismiss = { pendingWebPlatform = null }
        )
    }

    state.artifactPreview?.let { previewState ->
        ArtifactPreviewSheet(
            state = previewState,
            onDismiss = { viewModel.dismissArtifactPreview() },
            onRetry = { viewModel.retryArtifactPreview() }
        )
    }
}

@Composable
private fun FloatingObsidianDock(
    currentTab: MainTab,
    pendingApprovals: Int,
    onSelect: (MainTab) -> Unit
) {
    val palette = ArkColors.current

    Row(
        horizontalArrangement = Arrangement.spacedBy(3.dp),
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .shadow(18.dp, CircleShape, ambientColor = Color.Black.copy(alpha = 0.28f))
            .clip(CircleShape)
            .background(palette.obsidian.copy(alpha = 0.96f))
            .border(0.8.dp, Color.White.copy(alpha = 0.11f), CircleShape)
            .padding(5.dp)
    ) {
        MainTab.entries.forEach { tab ->
            val active = currentTab == tab
            val badge = if (tab == MainTab.APPROVALS) pendingApprovals else 0

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                modifier = Modifier
                    .height(40.dp)
                    .clip(CircleShape)
                    .background(if (active) palette.porcelain else Color.Transparent)
                    .clickable { onSelect(tab) }
                    .padding(horizontal = if (active) 13.dp else 11.dp)
            ) {
                Box(contentAlignment = Alignment.TopEnd) {
                    Icon(
                        imageVector = tab.icon,
                        contentDescription = tab.label,
                        tint = if (active) palette.obsidian else Color.White.copy(alpha = 0.68f),
                        modifier = Modifier.size(16.dp)
                    )
                    if (badge > 0) {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .offset(x = 7.dp, y = (-5).dp)
                                .size(14.dp)
                                .clip(CircleShape)
                                .background(palette.amber)
                        ) {
                            Text(
                                text = if (badge > 9) "9+" else badge.toString(),
                                fontSize = 8.5.sp,
                                fontFamily = ArkMonoFamily,
                                fontWeight = FontWeight.Bold,
                                color = Color.White
                            )
                        }
                    }
                }
                if (active) {
                    Text(
                        text = tab.label,
                        fontSize = 12.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.obsidian,
                        maxLines = 1
                    )
                }
            }
        }
    }
}
