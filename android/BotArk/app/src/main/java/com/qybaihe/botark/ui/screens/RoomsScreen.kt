package com.qybaihe.botark.ui.screens

import com.qybaihe.botark.tr
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.CallSplit
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AlternateEmail
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Build
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.EmojiEvents
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material.icons.rounded.People
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.ConnectionStatus
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.RoomCreateRequestTracker
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedMediaPart
import com.qybaihe.botark.model.SyncedRoom
import com.qybaihe.botark.model.SyncedRoomBoard
import com.qybaihe.botark.model.SyncedRoomBoardItem
import com.qybaihe.botark.model.SyncedRoomMember
import com.qybaihe.botark.model.SyncedRoomMemory
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.SyncedRoomPendingApproval
import com.qybaihe.botark.model.SyncedRoomPromptBudget
import com.qybaihe.botark.model.SyncedRoomReference
import com.qybaihe.botark.model.SyncedRoomTask
import com.qybaihe.botark.model.SyncedRoomTaskCounts
import com.qybaihe.botark.model.SyncedToolCall
import com.qybaihe.botark.model.TranscriptExportApiResponse
import com.qybaihe.botark.model.filterPromptTemplates
import com.qybaihe.botark.model.isSafeExternalUrl
import com.qybaihe.botark.model.parseSlashQuery
import com.qybaihe.botark.service.TranscriptShare
import com.qybaihe.botark.ui.components.LiveRunsSection
import com.qybaihe.botark.ui.components.MarkdownMessageBody
import com.qybaihe.botark.ui.components.PendingTemplateFill
import com.qybaihe.botark.ui.components.PromptTemplateFillDialog
import com.qybaihe.botark.ui.components.PromptTemplateSlashPopup
import com.qybaihe.botark.ui.components.RichArtifactPreviewRequest
import com.qybaihe.botark.ui.components.RichWidgetsSection
import com.qybaihe.botark.ui.components.buildTemplateInsertion
import com.qybaihe.botark.ui.components.PlatformBadgePill
import com.qybaihe.botark.ui.components.PlatformIcon
import com.qybaihe.botark.ui.components.decodeBase64Image
import com.qybaihe.botark.ui.components.resolveTemplateVariables
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.ui.theme.LivingPulseDot
import com.qybaihe.botark.ui.theme.brandColor
import com.qybaihe.botark.viewmodel.BotArkUiState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

object RoomMentionAutocomplete {
    fun activeQuery(text: String): String? {
        val lastAt = text.indexOfLast { it == '@' || it == '＠' }
        if (lastAt < 0) return null
        if (lastAt > 0 && !text[lastAt - 1].isWhitespace()) return null
        val query = text.substring(lastAt + 1)
        if (query.any { it.isWhitespace() || it == '@' || it == '＠' }) return null
        return query
    }

    fun matchingMembers(query: String?, members: List<SyncedRoomMember>): List<SyncedRoomMember> {
        if (query == null) return emptyList()
        if (query.isEmpty()) return members
        val needle = query.lowercase()
        return members.filter { it.name.lowercase().contains(needle) }
    }

    fun insertMention(member: SyncedRoomMember, text: String): String {
        val query = activeQuery(text)
        val lastAt = text.indexOfLast { it == '@' || it == '＠' }
        if (query != null && lastAt >= 0) {
            return text.substring(0, lastAt) + "@${member.name} "
        }
        val separator = if (text.isEmpty() || text.endsWith(" ") || text.endsWith("\n")) "" else " "
        return text + separator + "@${member.name} "
    }
}

internal fun shouldShowTeamFreezeButton(
    roomRunning: Boolean,
    board: SyncedRoomBoard?
): Boolean = board != null && !board.frozen && (roomRunning || board.phase == "executing")

internal fun shouldShowGenericContinueInWaitingBanner(
    options: List<String>
): Boolean = options.none { it.isNotBlank() }

private const val RECENT_THREADS_COLLAPSED_LIMIT = 5

@Composable
fun RoomsScreen(
    state: BotArkUiState,
    onOpenRoom: (String) -> Unit,
    onOpenScanner: () -> Unit,
    onReconnect: () -> Unit,
    onOpenCreateRoom: () -> Unit,
    onStartQuickTeamThread: (memberBotIds: List<String>?) -> Unit = {},
    onTogglePinRoom: (roomId: String, pinned: Boolean) -> Unit = { _, _ -> },
    onRenameRoom: (roomId: String, newTitle: String) -> Unit = { _, _ -> },
    onDeleteRoom: (roomId: String) -> Unit = {},
    onOpenBot: (String) -> Unit = {},
    onStopLiveRun: (String) -> Unit = {}
) {
    val palette = ArkColors.current
    val rooms = remember(state.snapshot.rooms) {
        state.snapshot.rooms.sortedWith(
            compareByDescending<SyncedRoom> { it.pinned == true }.thenByDescending { it.updatedAtMs }
        )
    }
    val projectRooms = remember(rooms) { rooms.filter { it.pinned == true } }
    val recentRooms = remember(rooms) { rooms.filter { it.pinned != true } }
    var showAllRecent by remember { mutableStateOf(false) }
    var renamingRoom by remember { mutableStateOf<SyncedRoom?>(null) }
    var deletingRoom by remember { mutableStateOf<SyncedRoom?>(null) }
    val canManageRooms = state.connectionState.isDesktopReachable
    val visibleRecentRooms = remember(recentRooms, showAllRecent) {
        if (showAllRecent) recentRooms else recentRooms.take(RECENT_THREADS_COLLAPSED_LIMIT)
    }

    Box(modifier = Modifier.fillMaxSize().background(palette.canvas)) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(210.dp)
                .background(
                    Brush.linearGradient(
                        listOf(
                            palette.prismViolet.copy(alpha = 0.06f),
                            palette.prismBlue.copy(alpha = 0.03f),
                            Color.Transparent
                        )
                    )
                )
        )

        Column(modifier = Modifier.fillMaxSize()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 10.dp)
            ) {
                Text(
                    text = tr("协作群"),
                    fontSize = 21.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Bold,
                    color = palette.textPrimary
                )
                Spacer(Modifier.width(8.dp))
                LivingPulseDot(
                    color = if (state.connectionState.isBridgeConnected) palette.emerald else if (state.connectionState.isDesktopReachable) palette.amber else Color.Gray,
                    size = 6.dp,
                    animated = state.connectionState.isDesktopReachable
                )
                Spacer(Modifier.weight(1f))
                if (state.canCreateRooms) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(palette.surface)
                            .border(0.8.dp, palette.hairline, CircleShape)
                            .clickable { onOpenCreateRoom() }
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Add,
                            contentDescription = tr("新建协作群"),
                            tint = palette.textPrimary,
                            modifier = Modifier.size(17.dp)
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                }
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(palette.ink)
                        .clickable { onOpenScanner() }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.QrCodeScanner,
                        contentDescription = tr("扫码配对"),
                        tint = palette.onInk,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }

            if (rooms.isEmpty()) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 18.dp)
                        .padding(top = if (state.liveRuns.isEmpty() && !state.canCreateRooms) 64.dp else 6.dp, bottom = 96.dp)
                ) {
                    if (state.canCreateRooms) {
                        QuickLaunchTeamStrip(
                            state = state,
                            onStartQuickThread = { onStartQuickTeamThread(null) },
                            onOpenCustom = onOpenCreateRoom,
                            modifier = Modifier.padding(bottom = 22.dp)
                        )
                    }
                    if (state.liveRuns.isNotEmpty()) {
                        LiveRunsSection(
                            state = state,
                            onOpenBot = onOpenBot,
                            onOpenRoom = onOpenRoom,
                            onStopRun = onStopLiveRun,
                            modifier = Modifier.padding(bottom = 24.dp)
                        )
                    }
                    Spacer(Modifier.height(16.dp))
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(72.dp)
                            .clip(CircleShape)
                            .background(palette.prismViolet.copy(alpha = 0.10f))
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Groups,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(30.dp)
                        )
                    }
                    Spacer(Modifier.height(14.dp))
                    Text(
                        text = tr("在手机上接续电脑端协作群"),
                        fontSize = 18.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Bold,
                        color = palette.textPrimary
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = tr("在电脑端 BotArk 创建协作群或开启「管理员调度」，扫码配对后即可在这里查看成员、任务进度并接续讨论。"),
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary,
                        modifier = Modifier.padding(horizontal = 14.dp)
                    )
                    if (!state.connectionState.isBridgeConnected && state.pairedDesktop != null) {
                        Spacer(Modifier.height(16.dp))
                        Text(
                            text = tr("重新连接电脑端"),
                            fontSize = 13.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.onInk,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.ink)
                                .clickable { onReconnect() }
                                .padding(horizontal = 18.dp, vertical = 10.dp)
                        )
                    }
                }
            } else {
                LazyColumn(
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 18.dp)
                ) {
                    if (state.canCreateRooms) {
                        item(key = "quick_launch_strip") {
                            QuickLaunchTeamStrip(
                                state = state,
                                onStartQuickThread = { onStartQuickTeamThread(null) },
                                onOpenCustom = onOpenCreateRoom,
                                modifier = Modifier.padding(top = 2.dp, bottom = 2.dp)
                            )
                        }
                    }
                    if (state.liveRuns.isNotEmpty()) {
                        item(key = "live_runs") {
                            LiveRunsSection(
                                state = state,
                                onOpenBot = onOpenBot,
                                onOpenRoom = onOpenRoom,
                                onStopRun = onStopLiveRun,
                                modifier = Modifier.padding(bottom = 2.dp)
                            )
                        }
                    }
                    if (projectRooms.isNotEmpty()) {
                        item(key = "header_projects") {
                            RoomsSectionHeader(
                                title = tr("项目"),
                                count = projectRooms.size,
                                showPin = true
                            )
                        }
                        items(projectRooms, key = { "proj_${it.id}" }) { room ->
                            RoomListCard(
                                room = room,
                                canCreateRooms = state.canCreateRooms,
                                canManage = canManageRooms,
                                onClick = { onOpenRoom(room.id) },
                                onNewThreadWithTeam = {
                                    onStartQuickTeamThread(room.members.map { it.botId })
                                },
                                onTogglePin = { onTogglePinRoom(room.id, !(room.pinned == true)) },
                                onRename = { renamingRoom = room },
                                onDelete = { deletingRoom = room }
                            )
                        }
                    }
                    if (recentRooms.isNotEmpty()) {
                        item(key = "header_recent") {
                            RoomsSectionHeader(
                                title = tr("最近会话"),
                                count = recentRooms.size,
                                showPin = false,
                                modifier = Modifier.padding(top = if (projectRooms.isNotEmpty()) 6.dp else 0.dp)
                            )
                        }
                        items(visibleRecentRooms, key = { "recent_${it.id}" }) { room ->
                            RoomListCard(
                                room = room,
                                canCreateRooms = state.canCreateRooms,
                                canManage = canManageRooms,
                                onClick = { onOpenRoom(room.id) },
                                onNewThreadWithTeam = {
                                    onStartQuickTeamThread(room.members.map { it.botId })
                                },
                                onTogglePin = { onTogglePinRoom(room.id, !(room.pinned == true)) },
                                onRename = { renamingRoom = room },
                                onDelete = { deletingRoom = room }
                            )
                        }
                        if (recentRooms.size > RECENT_THREADS_COLLAPSED_LIMIT) {
                            item(key = "recent_toggle") {
                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 2.dp)
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        modifier = Modifier
                                            .clip(CircleShape)
                                            .background(palette.surface)
                                            .border(0.8.dp, palette.hairline, CircleShape)
                                            .clickable { showAllRecent = !showAllRecent }
                                            .padding(horizontal = 14.dp, vertical = 7.dp)
                                    ) {
                                        Text(
                                            text = if (showAllRecent) tr("收起") else tr("显示全部 ${recentRooms.size} 个"),
                                            fontSize = 12.sp,
                                            fontFamily = ArkSansFamily,
                                            fontWeight = FontWeight.Medium,
                                            color = palette.textSecondary
                                        )
                                        Icon(
                                            imageVector = if (showAllRecent) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                                            contentDescription = null,
                                            tint = palette.textSecondary,
                                            modifier = Modifier.size(15.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }
                    item { Spacer(Modifier.height(88.dp)) }
                }
            }
        }
    }

    renamingRoom?.let { target ->
        RenameRoomDialog(
            room = target,
            onConfirm = { newTitle ->
                renamingRoom = null
                onRenameRoom(target.id, newTitle)
            },
            onDismiss = { renamingRoom = null }
        )
    }

    deletingRoom?.let { target ->
        DeleteRoomDialog(
            room = target,
            onConfirm = {
                deletingRoom = null
                onDeleteRoom(target.id)
            },
            onDismiss = { deletingRoom = null }
        )
    }
}

@Composable
private fun QuickLaunchTeamStrip(
    state: BotArkUiState,
    onStartQuickThread: () -> Unit,
    onOpenCustom: () -> Unit,
    modifier: Modifier = Modifier
) {
    val palette = ArkColors.current
    val squadBots = state.resolvedDefaultSquadBots
    val squadReady = !state.creatingRoom && squadBots.size >= CreateRoomRequest.MIN_MEMBERS
    val primaryShape = RoundedCornerShape(18.dp)

    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
        modifier = modifier.fillMaxWidth()
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier
                .weight(1f)
                .shadow(6.dp, primaryShape, ambientColor = Color.Black.copy(alpha = 0.12f))
                .clip(primaryShape)
                .background(if (squadReady || state.creatingRoom) palette.ink else palette.subtleFill)
                .clickable(enabled = squadReady) { onStartQuickThread() }
                .padding(horizontal = 13.dp, vertical = 11.dp)
        ) {
            if (squadBots.isNotEmpty()) {
                val visible = squadBots.take(4)
                Box(modifier = Modifier.width(24.dp + ((visible.size - 1) * 14).dp).height(24.dp)) {
                    visible.forEachIndexed { idx, bot ->
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .offset(x = (idx * 14).dp)
                                .size(24.dp)
                                .clip(CircleShape)
                                .background(palette.surface)
                                .border(1.2.dp, if (squadReady || state.creatingRoom) palette.ink else palette.canvas, CircleShape)
                        ) {
                            PlatformIcon(platform = bot.platformId, size = 15.dp)
                        }
                    }
                }
            } else {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(26.dp)
                        .clip(CircleShape)
                        .background(palette.surface.copy(alpha = 0.16f))
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Groups,
                        contentDescription = null,
                        tint = if (squadReady) palette.onInk else palette.textSecondary,
                        modifier = Modifier.size(15.dp)
                    )
                }
            }

            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = if (squadBots.size >= CreateRoomRequest.MIN_MEMBERS) {
                        tr("新团队会话 · ${squadBots.size} 位智能体")
                    } else {
                        tr("新团队会话")
                    },
                    fontSize = 13.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = if (squadReady || state.creatingRoom) palette.onInk else palette.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = if (squadBots.size >= CreateRoomRequest.MIN_MEMBERS) {
                        squadBots.joinToString(" · ") { it.name }
                    } else {
                        tr("请先连接至少两位支持协作群的智能体")
                    },
                    fontSize = 10.5.sp,
                    fontFamily = ArkSansFamily,
                    color = if (squadReady || state.creatingRoom) palette.onInk.copy(alpha = 0.72f) else palette.textTertiary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            if (state.creatingRoom) {
                CircularProgressIndicator(
                    strokeWidth = 2.dp,
                    color = palette.onInk,
                    modifier = Modifier.size(16.dp)
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.Add,
                    contentDescription = tr("新团队会话"),
                    tint = if (squadReady) palette.onInk else palette.textTertiary,
                    modifier = Modifier.size(18.dp)
                )
            }
        }

        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
            modifier = Modifier
                .height(54.dp)
                .clip(primaryShape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, primaryShape)
                .clickable(enabled = !state.creatingRoom) { onOpenCustom() }
                .padding(horizontal = 12.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Add,
                contentDescription = tr("新项目"),
                tint = palette.textPrimary,
                modifier = Modifier.size(16.dp)
            )
            Text(
                text = tr("新项目"),
                fontSize = 10.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 1
            )
        }
    }
}

@Composable
private fun RoomsSectionHeader(
    title: String,
    count: Int,
    showPin: Boolean,
    modifier: Modifier = Modifier
) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 2.dp, vertical = 2.dp)
    ) {
        if (showPin) {
            Icon(
                imageVector = Icons.Rounded.PushPin,
                contentDescription = null,
                tint = palette.accent,
                modifier = Modifier.size(12.dp)
            )
        }
        Text(
            text = title,
            fontSize = 11.5.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textSecondary
        )
        Text(
            text = count.toString(),
            fontSize = 10.5.sp,
            fontFamily = ArkMonoFamily,
            color = palette.textTertiary
        )
    }
}

@Composable
private fun RoomListCard(
    room: SyncedRoom,
    canCreateRooms: Boolean,
    canManage: Boolean,
    onClick: () -> Unit,
    onNewThreadWithTeam: () -> Unit,
    onTogglePin: () -> Unit,
    onRename: () -> Unit,
    onDelete: () -> Unit
) {
    val palette = ArkColors.current
    var menuExpanded by remember(room.id) { mutableStateOf(false) }

    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .shadow(4.dp, RoundedCornerShape(18.dp), ambientColor = Color.Black.copy(alpha = 0.04f))
            .clip(RoundedCornerShape(18.dp))
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, RoundedCornerShape(18.dp))
            .clickable { onClick() }
            .padding(14.dp)
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(11.dp)) {
            RoomAvatarCluster(members = room.members, size = 32.dp)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (room.pinned == true) {
                        Icon(
                            imageVector = Icons.Rounded.PushPin,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(11.dp)
                        )
                        Spacer(Modifier.width(4.dp))
                    }
                    Text(
                        text = room.title,
                        fontSize = 14.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    if (room.updatedAtMs > 0) {
                        Text(
                            text = formatShortTime(room.updatedAtMs),
                            fontSize = 10.sp,
                            fontFamily = ArkMonoFamily,
                            color = palette.textTertiary
                        )
                    }
                    Spacer(Modifier.width(4.dp))
                    Box {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .size(26.dp)
                                .clip(CircleShape)
                                .clickable { menuExpanded = true }
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.MoreHoriz,
                                contentDescription = tr("更多操作"),
                                tint = palette.textTertiary,
                                modifier = Modifier.size(17.dp)
                            )
                        }
                        DropdownMenu(
                            expanded = menuExpanded,
                            onDismissRequest = { menuExpanded = false }
                        ) {
                            DropdownMenuItem(
                                text = { Text(tr("用此团队开新会话"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                                leadingIcon = {
                                    Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(17.dp))
                                },
                                enabled = canCreateRooms && room.members.size >= CreateRoomRequest.MIN_MEMBERS,
                                onClick = {
                                    menuExpanded = false
                                    onNewThreadWithTeam()
                                }
                            )
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        text = if (room.pinned == true) tr("取消固定") else tr("固定为项目"),
                                        fontSize = 13.5.sp,
                                        fontFamily = ArkSansFamily
                                    )
                                },
                                leadingIcon = {
                                    Icon(Icons.Rounded.PushPin, contentDescription = null, modifier = Modifier.size(16.dp))
                                },
                                enabled = canManage,
                                onClick = {
                                    menuExpanded = false
                                    onTogglePin()
                                }
                            )
                            DropdownMenuItem(
                                text = { Text(tr("重命名"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                                leadingIcon = {
                                    Icon(Icons.Rounded.Edit, contentDescription = null, modifier = Modifier.size(16.dp))
                                },
                                enabled = canManage,
                                onClick = {
                                    menuExpanded = false
                                    onRename()
                                }
                            )
                            HorizontalDivider()
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        text = tr("删除会话"),
                                        fontSize = 13.5.sp,
                                        fontFamily = ArkSansFamily,
                                        color = palette.rose
                                    )
                                },
                                leadingIcon = {
                                    Icon(
                                        Icons.Rounded.DeleteOutline,
                                        contentDescription = null,
                                        tint = palette.rose,
                                        modifier = Modifier.size(17.dp)
                                    )
                                },
                                enabled = canManage,
                                onClick = {
                                    menuExpanded = false
                                    onDelete()
                                }
                            )
                        }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    RoomModeBadge(room)
                    room.electedLeadName?.let { leadName ->
                        Text(
                            text = tr("主控：$leadName"),
                            fontSize = 10.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.Medium,
                            color = palette.accent,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.accent.copy(alpha = 0.08f))
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                        )
                    }
                    Text(
                        text = tr("${room.members.size} 位成员"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textTertiary,
                        maxLines = 1
                    )
                }
            }
        }

        if (room.parallelSpeakers.size >= 2) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                LivingPulseDot(color = palette.accent, size = 5.5.dp, animated = true)
                Text(
                    text = tr("并行协作中：${room.parallelSpeakers.joinToString(", ")}"),
                    fontSize = 12.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        } else if (room.running && !room.speaker.isNullOrEmpty()) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                LivingPulseDot(color = palette.accent, size = 5.5.dp, animated = true)
                Text(
                    text = if (room.turn != null) tr("${room.speaker} 正在回复 · 第 ${room.turn}/${room.turnLimit} 轮")
                    else tr("${room.speaker} 正在回复…"),
                    fontSize = 12.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        } else {
            val last = room.messages.lastOrNull()
            val preview = when {
                !room.error.isNullOrEmpty() -> tr(room.error!!)
                last != null && last.text.isNotEmpty() -> {
                    val clean = last.text.replace("**", "").replace("`", "").replace("\n", " ")
                    if (last.isUser) clean else "${last.author}: $clean"
                }
                else -> room.goal.ifEmpty { room.title }
            }
            Text(
                text = preview,
                fontSize = 12.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        }

        if (room.taskCounts.total > 0) {
            RoomTaskProgressBar(counts = room.taskCounts)
        }
    }
}

@Composable
private fun RenameRoomDialog(
    room: SyncedRoom,
    onConfirm: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val palette = ArkColors.current
    var draft by remember(room.id) { mutableStateOf(room.title) }
    val trimmed = draft.trim()
    val valid = trimmed.isNotEmpty() && trimmed.length <= CreateRoomRequest.TITLE_MAX_CHARS

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = tr("重命名会话"),
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                fontSize = 17.sp
            )
        },
        text = {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                singleLine = true,
                placeholder = { Text(tr("名称"), fontFamily = ArkSansFamily) },
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth()
            )
        },
        confirmButton = {
            TextButton(
                enabled = valid,
                onClick = { onConfirm(trimmed) }
            ) {
                Text(
                    text = tr("保存"),
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = if (valid) palette.accent else palette.textTertiary
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(tr("取消"), fontFamily = ArkSansFamily, color = palette.textSecondary)
            }
        }
    )
}

@Composable
private fun DeleteRoomDialog(
    room: SyncedRoom,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit
) {
    val palette = ArkColors.current
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = tr("删除会话？"),
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                fontSize = 17.sp
            )
        },
        text = {
            Text(
                text = tr("确定删除「${room.title}」？此操作也会从电脑端移除该会话。"),
                fontFamily = ArkSansFamily,
                fontSize = 13.5.sp,
                color = palette.textSecondary
            )
        },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(
                    text = tr("删除"),
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.rose
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(tr("取消"), fontFamily = ArkSansFamily, color = palette.textSecondary)
            }
        }
    )
}

@Composable
fun RoomChatScreen(
    state: BotArkUiState,
    roomId: String,
    onBack: () -> Unit,
    onSend: (roomId: String, text: String, routingMode: String?) -> Unit,
    onStop: (String) -> Unit,
    onOpenRoom: (String) -> Unit = {},
    onSendConclusion: (roomId: String, messageId: String, onSent: () -> Unit) -> Unit = { _, _, _ -> },
    onContinueGoal: (String) -> Unit = {},
    onMarkGoalDone: (String) -> Unit = {},
    onRetryPeer: (roomId: String, botId: String) -> Unit = { _, _ -> },
    onSkipPeer: (roomId: String, botId: String) -> Unit = { _, _ -> },
    onResolveApproval: (
        roomId: String,
        approvalId: String,
        approved: Boolean,
        option: String?,
        note: String?
    ) -> Unit = { _, _, _, _, _ -> },
    onStartQuickTeamThread: (memberBotIds: List<String>?) -> Unit = {},
    onTogglePinRoom: (roomId: String, pinned: Boolean) -> Unit = { _, _ -> },
    onRenameRoom: (roomId: String, newTitle: String) -> Unit = { _, _ -> },
    onDeleteRoom: (roomId: String) -> Unit = {},
    onExportTranscript: (String, String, (Result<TranscriptExportApiResponse>) -> Unit) -> Unit = { _, _, _ -> },
    onOpenArtifactPreview: (
        provider: String,
        accountId: String?,
        path: String?,
        artifactId: String?,
        name: String?,
        mimeType: String?,
        inlineText: String?,
        inlineHtml: String?,
        title: String?
    ) -> Unit = { _, _, _, _, _, _, _, _, _ -> }
) {
    val palette = ArkColors.current
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val openExternalUrl: (String) -> Unit = remember(uriHandler) {
        { url -> if (isSafeExternalUrl(url)) runCatching { uriHandler.openUri(url) } }
    }
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    val room = state.snapshot.rooms.firstOrNull { it.id == roomId }
    if (room == null) {
        Box(Modifier.fillMaxSize().background(palette.canvas), contentAlignment = Alignment.Center) {
            Text(tr("协作群已移除"), fontSize = 14.sp, color = palette.textSecondary)
        }
        return
    }

    val canSend = state.connectionState.isDesktopReachable
    val branchOrigin = room.branchOrigin
    val parentRoom = branchOrigin?.let { origin ->
        state.snapshot.rooms.firstOrNull { it.id == origin.parentRoomId && it.id != room.id }
    }
    var draft by remember(roomId) { mutableStateOf(TextFieldValue("")) }
    var selectedRoutingMode by remember(roomId) { mutableStateOf("auto") }
    var showRoutingMenu by remember(roomId) { mutableStateOf(false) }
    var showInspector by remember(roomId) { mutableStateOf(false) }
    var showTasks by remember(roomId) { mutableStateOf(false) }
    var showTeamBoard by remember(roomId) { mutableStateOf(false) }
    var showHeaderMenu by remember(roomId) { mutableStateOf(false) }
    var showRenameDialog by remember(roomId) { mutableStateOf(false) }
    var showDeleteDialog by remember(roomId) { mutableStateOf(false) }
    var sentConclusionIds by remember(roomId) { mutableStateOf(setOf<String>()) }
    var pendingTemplateFill by remember(roomId) { mutableStateOf<PendingTemplateFill?>(null) }
    val listState = rememberLazyListState()
    val suggestions = remember(draft.text, room.members) {
        RoomMentionAutocomplete.matchingMembers(RoomMentionAutocomplete.activeQuery(draft.text), room.members)
    }
    val mentionMember: (SyncedRoomMember) -> Unit = { member ->
        val next = RoomMentionAutocomplete.insertMention(member, draft.text)
        draft = TextFieldValue(text = next, selection = TextRange(next.length))
    }

    // IME composition safe: never open or filter the slash popup while a CJK composition is active.
    val slashQuery = remember(draft, canSend) {
        if (!canSend || draft.composition != null || !draft.selection.collapsed) {
            null
        } else {
            parseSlashQuery(draft.text, draft.selection.start)
        }
    }
    val templateMatches = remember(slashQuery, state.promptTemplates) {
        val query = slashQuery ?: return@remember emptyList()
        filterPromptTemplates(state.promptTemplates, query.query, limit = 6)
    }

    val handleExport: (String, Boolean) -> Unit = { format, copyOnly ->
        onExportTranscript(room.id, format) { result ->
            result.onSuccess { export ->
                if (copyOnly) {
                    TranscriptShare.copyToClipboard(context, room.title, export.content)
                    scope.launch {
                        snackbar.showSnackbar(
                            if (export.truncated) tr("已复制 Markdown（内容已截断）") else tr("已复制 Markdown")
                        )
                    }
                } else {
                    scope.launch {
                        val file = withContext(Dispatchers.IO) {
                            runCatching { TranscriptShare.writeExportFile(context, export, room.id) }
                        }
                        file.onSuccess { f ->
                            runCatching { TranscriptShare.shareExportFile(context, f, export.mimeType) }
                                .onFailure { snackbar.showSnackbar(tr("无法打开系统分享面板")) }
                            if (export.truncated) snackbar.showSnackbar(tr("内容较长，已截断导出"))
                        }.onFailure {
                            snackbar.showSnackbar(tr("导出对话失败"))
                        }
                    }
                }
            }.onFailure { err ->
                scope.launch { snackbar.showSnackbar(err.message ?: tr("导出对话失败")) }
            }
        }
    }

    LaunchedEffect(room.messages.size, room.liveReply?.text, room.running) {
        val count = room.messages.size + if (room.liveReply != null || room.running) 1 else 0
        if (count > 0) listState.animateScrollToItem(count - 1)
    }

    Box(modifier = Modifier.fillMaxSize().background(palette.canvas)) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .imePadding()
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 8.dp)
        ) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, CircleShape)
                    .clickable { onBack() }
            ) {
                Icon(Icons.AutoMirrored.Rounded.KeyboardArrowLeft, contentDescription = tr("返回"), tint = palette.textPrimary)
            }
            Column(modifier = Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = room.title,
                        fontSize = 14.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    if (room.isTeamMode) {
                        RoomModeBadge(room)
                    }
                }
                val baseSubtitle = when {
                    room.running && room.turn != null -> tr("第 ${room.turn}/${room.turnLimit} 轮 · ${room.members.size} 位成员")
                    state.connectionState is BridgeConnectionState.Connected ->
                        tr("${(state.connectionState as BridgeConnectionState.Connected).hostName} · ${room.members.size} 位成员")
                    state.connectionState is BridgeConnectionState.Syncing ->
                        tr("${(state.connectionState as BridgeConnectionState.Syncing).hostName} · 同步中 · ${room.members.size} 位成员")
                    else -> tr("离线 · ${room.members.size} 位成员")
                }
                val subtitle = room.electedLeadName?.let { leadName ->
                    "${tr("主控：$leadName")} · $baseSubtitle"
                } ?: baseSubtitle
                Text(
                    text = subtitle,
                    fontSize = 10.5.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            val showTeamFreeze = room.isTeamMode && shouldShowTeamFreezeButton(room.running, room.board)
            if (showTeamFreeze) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.rose)
                        .clickable(enabled = canSend) { onStop(room.id) }
                        .padding(horizontal = 10.dp, vertical = 6.dp)
                ) {
                    Icon(
                        Icons.Rounded.Stop,
                        contentDescription = tr("冻结"),
                        tint = Color.White,
                        modifier = Modifier.size(13.dp)
                    )
                    Text(
                        text = tr("冻结"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = Color.White
                    )
                }
            } else if (room.running) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(palette.rose)
                        .clickable(enabled = canSend) { onStop(room.id) }
                ) {
                    Icon(Icons.Rounded.Stop, contentDescription = tr("停止协作"), tint = Color.White, modifier = Modifier.size(14.dp))
                }
            }
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, CircleShape)
                    .clickable { showInspector = true }
            ) {
                Icon(Icons.Rounded.People, contentDescription = tr("成员与任务"), tint = palette.textPrimary, modifier = Modifier.size(16.dp))
            }
            Box {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(palette.surface)
                        .border(0.8.dp, palette.hairline, CircleShape)
                        .clickable(enabled = !state.exportingTranscript) { showHeaderMenu = true }
                ) {
                    if (state.exportingTranscript) {
                        CircularProgressIndicator(
                            strokeWidth = 1.8.dp,
                            color = palette.textSecondary,
                            modifier = Modifier.size(15.dp)
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Rounded.MoreHoriz,
                            contentDescription = tr("更多操作"),
                            tint = if (canSend) palette.textPrimary else palette.textTertiary,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
                DropdownMenu(
                    expanded = showHeaderMenu,
                    onDismissRequest = { showHeaderMenu = false }
                ) {
                    DropdownMenuItem(
                        text = { Text(tr("用此团队开新会话"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                        leadingIcon = {
                            Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(17.dp))
                        },
                        enabled = state.canCreateRooms && room.members.size >= CreateRoomRequest.MIN_MEMBERS,
                        onClick = {
                            showHeaderMenu = false
                            onStartQuickTeamThread(room.members.map { it.botId })
                        }
                    )
                    DropdownMenuItem(
                        text = {
                            Text(
                                text = if (room.pinned == true) tr("取消固定") else tr("固定为项目"),
                                fontSize = 13.5.sp,
                                fontFamily = ArkSansFamily
                            )
                        },
                        leadingIcon = {
                            Icon(Icons.Rounded.PushPin, contentDescription = null, modifier = Modifier.size(16.dp))
                        },
                        enabled = canSend,
                        onClick = {
                            showHeaderMenu = false
                            onTogglePinRoom(room.id, !(room.pinned == true))
                        }
                    )
                    DropdownMenuItem(
                        text = { Text(tr("重命名"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                        leadingIcon = {
                            Icon(Icons.Rounded.Edit, contentDescription = null, modifier = Modifier.size(16.dp))
                        },
                        enabled = canSend,
                        onClick = {
                            showHeaderMenu = false
                            showRenameDialog = true
                        }
                    )
                    HorizontalDivider()
                    DropdownMenuItem(
                        text = { Text(tr("导出 Markdown…"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                        enabled = canSend,
                        onClick = {
                            showHeaderMenu = false
                            handleExport("md", false)
                        }
                    )
                    DropdownMenuItem(
                        text = { Text(tr("导出 JSON…"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                        enabled = canSend,
                        onClick = {
                            showHeaderMenu = false
                            handleExport("json", false)
                        }
                    )
                    DropdownMenuItem(
                        text = { Text(tr("复制为 Markdown"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                        enabled = canSend,
                        onClick = {
                            showHeaderMenu = false
                            handleExport("md", true)
                        }
                    )
                    HorizontalDivider()
                    DropdownMenuItem(
                        text = {
                            Text(
                                text = tr("删除会话"),
                                fontSize = 13.5.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.rose
                            )
                        },
                        leadingIcon = {
                            Icon(
                                Icons.Rounded.DeleteOutline,
                                contentDescription = null,
                                tint = palette.rose,
                                modifier = Modifier.size(17.dp)
                            )
                        },
                        enabled = canSend,
                        onClick = {
                            showHeaderMenu = false
                            showDeleteDialog = true
                        }
                    )
                }
            }
        }

        if (branchOrigin != null) {
            val parentTitle = parentRoom?.title ?: branchOrigin.parentRoomTitle?.takeIf { it.isNotBlank() }
            val bannerLabel = if (parentTitle != null) tr("分支自 $parentTitle") else tr("分支自原协作群")
            val canJump = parentRoom != null
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .padding(horizontal = 14.dp)
                    .padding(bottom = 6.dp)
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(palette.prismViolet.copy(alpha = 0.08f))
                    .border(0.8.dp, palette.prismViolet.copy(alpha = 0.22f), RoundedCornerShape(12.dp))
                    .then(if (canJump) Modifier.clickable { onOpenRoom(parentRoom!!.id) } else Modifier)
                    .padding(horizontal = 11.dp, vertical = 8.dp)
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.CallSplit,
                    contentDescription = null,
                    tint = palette.prismViolet,
                    modifier = Modifier.size(14.dp)
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Text(
                        text = bannerLabel,
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (!canJump) {
                        Text(
                            text = tr("原协作群已不在列表中"),
                            fontSize = 10.5.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textTertiary,
                            maxLines = 1
                        )
                    }
                }
                if (canJump) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                        contentDescription = null,
                        tint = palette.prismViolet,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }
        }

        if (room.board == null && (room.goal.isNotEmpty() || room.taskCounts.total > 0)) {
            Column(
                verticalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier
                    .padding(horizontal = 14.dp)
                    .padding(bottom = 6.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, RoundedCornerShape(14.dp))
                    .clickable { showTasks = !showTasks }
                    .padding(11.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(
                        imageVector = if (room.isFinal) Icons.Rounded.CheckCircle else Icons.Rounded.Groups,
                        contentDescription = null,
                        tint = if (room.isFinal) palette.emerald else palette.accent,
                        modifier = Modifier.size(14.dp)
                    )
                    Text(
                        text = room.goal.ifEmpty { room.title },
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textPrimary,
                        maxLines = if (showTasks) 4 else 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    if (room.taskCounts.total > 0) {
                        Text(
                            text = "${room.taskCounts.done}/${room.taskCounts.total}",
                            fontSize = 10.5.sp,
                            fontFamily = ArkMonoFamily,
                            color = palette.textSecondary
                        )
                    }
                    Icon(
                        imageVector = if (showTasks) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = palette.textTertiary,
                        modifier = Modifier.size(16.dp)
                    )
                }
                if (room.taskCounts.total > 0) {
                    RoomTaskProgressBar(counts = room.taskCounts)
                }
                if (showTasks && room.tasks.isNotEmpty()) {
                    HorizontalDivider(color = palette.hairline)
                    room.tasks.takeLast(8).forEach { task -> RoomTaskRow(task = task) }
                }
            }
        }

        room.board?.let { board ->
            RoomTeamBoardCard(
                board = board,
                leadName = room.electedLeadName,
                parallelSpeakers = room.parallelSpeakers,
                running = room.running,
                canSend = canSend,
                expanded = showTeamBoard,
                onToggle = { showTeamBoard = !showTeamBoard },
                onContinueGoal = { onContinueGoal(room.id) },
                onMarkGoalDone = { onMarkGoalDone(room.id) },
                onRetryPeer = { botId -> onRetryPeer(room.id, botId) },
                onSkipPeer = { botId -> onSkipPeer(room.id, botId) },
                onResolveApproval = { approvalId, approved, option, note ->
                    onResolveApproval(room.id, approvalId, approved, option, note)
                },
                onPickWaitingOption = { opt ->
                    val clean = opt.trim()
                    if (canSend && clean.isNotEmpty()) onSend(room.id, clean, null)
                }
            )
        } ?: run {
            if (room.parallelSpeakers.size >= 2) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier
                        .padding(horizontal = 14.dp)
                        .padding(bottom = 6.dp)
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(palette.accent.copy(alpha = 0.08f))
                        .border(0.8.dp, palette.accent.copy(alpha = 0.22f), RoundedCornerShape(12.dp))
                        .padding(horizontal = 11.dp, vertical = 7.dp)
                ) {
                    LivingPulseDot(color = palette.accent, size = 5.5.dp, animated = true)
                    Text(
                        text = tr("并行协作中：${room.parallelSpeakers.joinToString(", ")}"),
                        fontSize = 11.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.accent,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }

        if (!room.error.isNullOrEmpty()) {
            Text(
                text = tr(room.error!!),
                fontSize = 11.sp,
                fontFamily = ArkSansFamily,
                color = palette.rose,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp)
            )
        }

        Row(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 14.dp, vertical = 2.dp)
        ) {
            room.members.forEach { member ->
                val isElectedLead = room.isTeamMode && room.board?.leadBotId == member.botId
                RoomMemberChip(
                    member = member,
                    isElectedLead = isElectedLead,
                    isTeamMode = room.isTeamMode,
                    onClick = if (canSend) ({ mentionMember(member) }) else null
                )
            }
        }

        LazyColumn(
            state = listState,
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .padding(horizontal = 14.dp)
        ) {
            if (room.messages.isEmpty()) {
                item {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        modifier = Modifier.fillMaxWidth().padding(top = 48.dp)
                    ) {
                        RoomAvatarCluster(members = room.members, size = 42.dp)
                        Spacer(Modifier.height(8.dp))
                        Text(room.title, fontSize = 15.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
                        Text(
                            text = when {
                                room.isTeamMode -> tr("发送任务目标，团队将并行提案并推选主控开始协作。")
                                room.mode == CreateRoomRequest.MODE_MANUAL -> tr("当前为手动模式，请在下方 @ 指定成员来分派任务。")
                                else -> tr("发送任务目标，开始多智能体协作。")
                            },
                            fontSize = 12.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary
                        )
                    }
                }
            }
            items(room.messages, key = { it.id }) { msg ->
                val canSendConclusion = branchOrigin != null && canSend && parentRoom != null && msg.isAssistantReply
                val authorBot = state.snapshot.bots.firstOrNull { it.id == msg.authorBotId }
                val authorMember = room.members.firstOrNull { it.botId == msg.authorBotId }
                val msgProvider = when (authorBot?.platformId ?: authorMember?.platform) {
                    PlatformId.META_MUSE -> "muse"
                    PlatformId.HARK -> "hark"
                    else -> "botark"
                }
                RoomMessageRow(
                    message = msg,
                    members = room.members,
                    onSendConclusion = if (canSendConclusion) {
                        {
                            onSendConclusion(room.id, msg.id) {
                                sentConclusionIds = sentConclusionIds + msg.id
                            }
                        }
                    } else {
                        null
                    },
                    conclusionSent = msg.id in sentConclusionIds,
                    onSendOption = { optionText ->
                        val clean = optionText.trim()
                        if (canSend && clean.isNotEmpty()) onSend(room.id, clean, null)
                    },
                    onOpenUrl = openExternalUrl,
                    onOpenFilePart = { part ->
                        val fileName = part.name?.takeIf { it.isNotBlank() }
                            ?: part.path.substringAfterLast('/').takeIf { it.isNotBlank() }
                        onOpenArtifactPreview(
                            msgProvider,
                            authorBot?.activeAccountId,
                            part.path.takeIf { it.isNotBlank() },
                            null,
                            fileName,
                            part.mimeType,
                            null,
                            null,
                            fileName
                        )
                    },
                    onPreviewRichArtifact = { req ->
                        onOpenArtifactPreview(
                            msgProvider,
                            authorBot?.activeAccountId,
                            req.path,
                            null,
                            req.title,
                            req.mimeType,
                            req.inlineText,
                            req.inlineHtml,
                            req.title
                        )
                    }
                )
            }
            val live = room.liveReply
            if (live != null && (live.text.isNotEmpty() || !live.richWidgets.isNullOrEmpty() || !live.widgets.isNullOrEmpty() || !live.media.isNullOrEmpty() || !live.tools.isNullOrEmpty())) {
                item(key = "live-reply") {
                    val liveBot = state.snapshot.bots.firstOrNull { it.id == live.authorBotId }
                    val liveMember = room.members.firstOrNull { it.botId == live.authorBotId }
                    val liveProvider = when (liveBot?.platformId ?: liveMember?.platform) {
                        PlatformId.META_MUSE -> "muse"
                        PlatformId.HARK -> "hark"
                        else -> "botark"
                    }
                    RoomMessageRow(
                        message = live,
                        members = room.members,
                        onSendOption = { optionText ->
                            val clean = optionText.trim()
                            if (canSend && clean.isNotEmpty()) onSend(room.id, clean, null)
                        },
                        onOpenUrl = openExternalUrl,
                        onOpenFilePart = { part ->
                            val fileName = part.name?.takeIf { it.isNotBlank() }
                                ?: part.path.substringAfterLast('/').takeIf { it.isNotBlank() }
                            onOpenArtifactPreview(
                                liveProvider,
                                liveBot?.activeAccountId,
                                part.path.takeIf { it.isNotBlank() },
                                null,
                                fileName,
                                part.mimeType,
                                null,
                                null,
                                fileName
                            )
                        },
                        onPreviewRichArtifact = { req ->
                            onOpenArtifactPreview(
                                liveProvider,
                                liveBot?.activeAccountId,
                                req.path,
                                null,
                                req.title,
                                req.mimeType,
                                req.inlineText,
                                req.inlineHtml,
                                req.title
                            )
                        }
                    )
                }
            } else if (room.running) {
                item(key = "room-typing") {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = palette.accent)
                        Text(
                            text = when {
                                room.parallelSpeakers.size >= 2 -> tr("并行协作中：${room.parallelSpeakers.joinToString(", ")}")
                                !room.speaker.isNullOrEmpty() -> tr("${room.speaker} 正在思考…")
                                else -> tr("正在协调…")
                            },
                            fontSize = 12.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary
                        )
                    }
                }
            }
            item { Spacer(Modifier.height(6.dp)) }
        }

        if (canSend && suggestions.isNotEmpty()) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 4.dp)
            ) {
                suggestions.forEach { member ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.surface)
                            .border(0.8.dp, palette.accent.copy(alpha = 0.35f), CircleShape)
                            .clickable { mentionMember(member) }
                            .padding(horizontal = 10.dp, vertical = 6.dp)
                    ) {
                        RoomMemberAvatar(member = member, size = 18.dp)
                        Text(member.name, fontSize = 12.sp, fontFamily = ArkSansFamily, color = palette.textPrimary)
                        if (member.isCoordinator) {
                            Text(tr("管理员"), fontSize = 9.5.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.prismViolet)
                        }
                    }
                }
            }
        }

        if (slashQuery != null && templateMatches.isNotEmpty()) {
            val slash = slashQuery
            PromptTemplateSlashPopup(
                templates = templateMatches,
                onPick = { template ->
                    val variables = resolveTemplateVariables(template)
                    if (variables.isEmpty()) {
                        val insertion = buildTemplateInsertion(
                            context, template, slash, draft.text, emptyMap(), room.title
                        )
                        draft = TextFieldValue(text = insertion.text, selection = TextRange(insertion.caret))
                    } else {
                        pendingTemplateFill = PendingTemplateFill(
                            template = template,
                            slash = slash,
                            baseText = draft.text,
                            variables = variables
                        )
                    }
                },
                modifier = Modifier
                    .padding(horizontal = 14.dp)
                    .padding(top = 4.dp)
            )
        }

        Row(
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .padding(horizontal = 14.dp)
                .padding(top = 6.dp, bottom = 10.dp)
                .clip(RoundedCornerShape(24.dp))
                .background(palette.surface)
                .border(0.9.dp, palette.hairline, RoundedCornerShape(24.dp))
                .padding(horizontal = 6.dp, vertical = 5.dp)
        ) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(32.dp)
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .clickable(enabled = canSend) {
                        val current = draft.text
                        val prefix = if (current.isEmpty() || current.endsWith(" ") || current.endsWith("\n")) "" else " "
                        val next = current + "$prefix@"
                        draft = TextFieldValue(text = next, selection = TextRange(next.length))
                    }
            ) {
                Icon(
                    imageVector = Icons.Rounded.AlternateEmail,
                    contentDescription = tr("提及成员"),
                    tint = if (canSend) palette.textPrimary else palette.textTertiary,
                    modifier = Modifier.size(16.dp)
                )
            }
            if (room.isTeamMode) {
                val isNonDefaultRoute = selectedRoutingMode != "auto"
                val routingLabel = when (selectedRoutingMode) {
                    "continue" -> tr("继续")
                    "team" -> tr("问团队")
                    "new_goal" -> tr("新目标")
                    else -> tr("自动")
                }
                Box {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                        modifier = Modifier
                            .height(32.dp)
                            .clip(CircleShape)
                            .background(
                                if (isNonDefaultRoute) palette.accent.copy(alpha = 0.14f) else palette.subtleFill
                            )
                            .border(
                                0.8.dp,
                                if (isNonDefaultRoute) palette.accent.copy(alpha = 0.45f) else palette.hairline,
                                CircleShape
                            )
                            .clickable(enabled = canSend) { showRoutingMenu = true }
                            .padding(start = 8.dp, end = if (isNonDefaultRoute) 5.dp else 6.dp)
                    ) {
                        Text(
                            text = routingLabel,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = if (isNonDefaultRoute) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (isNonDefaultRoute) palette.accent else palette.textSecondary,
                            maxLines = 1
                        )
                        Icon(
                            imageVector = Icons.Rounded.KeyboardArrowDown,
                            contentDescription = tr("路由"),
                            tint = if (isNonDefaultRoute) palette.accent else palette.textTertiary,
                            modifier = Modifier.size(14.dp)
                        )
                        if (isNonDefaultRoute) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(18.dp)
                                    .clip(CircleShape)
                                    .clickable(enabled = canSend) { selectedRoutingMode = "auto" }
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = tr("重置为自动"),
                                    tint = palette.accent,
                                    modifier = Modifier.size(12.dp)
                                )
                            }
                        }
                    }
                    DropdownMenu(
                        expanded = showRoutingMenu,
                        onDismissRequest = { showRoutingMenu = false }
                    ) {
                        listOf(
                            Triple("auto", tr("自动"), tr("由调度器自动决定路由")),
                            Triple("continue", tr("继续"), tr("在当前任务中继续推进")),
                            Triple("team", tr("问团队"), tr("向所有空闲成员提问")),
                            Triple("new_goal", tr("新目标"), tr("在此协作群开启全新目标"))
                        ).forEach { (modeKey, label, desc) ->
                            val selected = selectedRoutingMode == modeKey
                            DropdownMenuItem(
                                text = {
                                    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                        Text(
                                            text = label,
                                            fontSize = 13.sp,
                                            fontFamily = ArkSansFamily,
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                            color = if (selected) palette.accent else palette.textPrimary
                                        )
                                        Text(
                                            text = desc,
                                            fontSize = 11.sp,
                                            fontFamily = ArkSansFamily,
                                            color = palette.textSecondary,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                },
                                trailingIcon = if (selected) {
                                    {
                                        Icon(
                                            imageVector = Icons.Rounded.Check,
                                            contentDescription = null,
                                            tint = palette.accent,
                                            modifier = Modifier.size(16.dp)
                                        )
                                    }
                                } else {
                                    null
                                },
                                onClick = {
                                    selectedRoutingMode = modeKey
                                    showRoutingMenu = false
                                }
                            )
                        }
                    }
                }
            }
            BasicTextField(
                value = draft,
                onValueChange = { draft = it },
                enabled = canSend,
                textStyle = TextStyle(
                    fontSize = 14.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textPrimary
                ),
                cursorBrush = SolidColor(palette.accent),
                maxLines = 5,
                decorationBox = { inner ->
                    Box(modifier = Modifier.padding(vertical = 8.dp)) {
                        if (draft.text.isEmpty()) {
                            Text(
                                text = if (canSend) tr("发送消息，@ 指定智能体…") else tr("离线 · 只读"),
                                fontSize = 14.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textTertiary
                            )
                        }
                        inner()
                    }
                },
                modifier = Modifier.weight(1f)
            )
            val ready = canSend && draft.text.isNotBlank()
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(32.dp)
                    .clip(CircleShape)
                    .background(if (ready) palette.ink else palette.subtleFill)
                    .clickable(enabled = ready) {
                        val text = draft.text.trim()
                        if (text.isNotEmpty()) {
                            val modeToSend = if (room.isTeamMode && selectedRoutingMode != "auto") {
                                selectedRoutingMode
                            } else {
                                null
                            }
                            draft = TextFieldValue("")
                            selectedRoutingMode = "auto"
                            onSend(room.id, text, modeToSend)
                        }
                    }
            ) {
                Icon(
                    imageVector = Icons.Rounded.ArrowUpward,
                    contentDescription = tr("发送"),
                    tint = if (ready) palette.onInk else palette.textSecondary,
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }

    SnackbarHost(
        hostState = snackbar,
        modifier = Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = 72.dp)
    )
    }

    pendingTemplateFill?.let { fill ->
        PromptTemplateFillDialog(
            template = fill.template,
            variables = fill.variables,
            onDismiss = { pendingTemplateFill = null },
            onInsert = { values ->
                pendingTemplateFill = null
                if (draft.text == fill.baseText) {
                    val insertion = buildTemplateInsertion(
                        context, fill.template, fill.slash, fill.baseText, values, room.title
                    )
                    draft = TextFieldValue(text = insertion.text, selection = TextRange(insertion.caret))
                }
            }
        )
    }

    if (showRenameDialog) {
        RenameRoomDialog(
            room = room,
            onConfirm = { newTitle ->
                showRenameDialog = false
                onRenameRoom(room.id, newTitle)
            },
            onDismiss = { showRenameDialog = false }
        )
    }

    if (showDeleteDialog) {
        DeleteRoomDialog(
            room = room,
            onConfirm = {
                showDeleteDialog = false
                onDeleteRoom(room.id)
            },
            onDismiss = { showDeleteDialog = false }
        )
    }

    if (showInspector) {
        Dialog(onDismissRequest = { showInspector = false }) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 480.dp)
                    .clip(RoundedCornerShape(20.dp))
                    .background(palette.surface)
                    .padding(16.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text(room.title, fontSize = 16.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.Bold, color = palette.textPrimary)
                Text(tr("成员（点击 @ 提及）"), fontSize = 12.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textSecondary)
                room.members.forEach { member ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .clickable {
                                showInspector = false
                                mentionMember(member)
                            }
                            .padding(vertical = 4.dp)
                    ) {
                        RoomMemberAvatar(member = member, size = 32.dp)
                        Column(modifier = Modifier.weight(1f)) {
                            Text(member.name, fontSize = 13.5.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
                            Text(
                                text = member.detail?.let { tr(it) } ?: roomMemberStateLabel(member.state),
                                fontSize = 11.5.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        if (room.isTeamMode && room.board?.leadBotId == member.botId) {
                            Text(tr("主控"), fontSize = 10.sp, fontFamily = ArkSansFamily, color = palette.accent)
                        } else if (!room.isTeamMode && member.isCoordinator) {
                            Text(tr("管理员"), fontSize = 10.sp, fontFamily = ArkSansFamily, color = palette.prismViolet)
                        }
                    }
                }
                if (room.tasks.isNotEmpty()) {
                    HorizontalDivider(color = palette.hairline)
                    Text(tr("任务进度"), fontSize = 12.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textSecondary)
                    room.tasks.forEach { task -> RoomTaskRow(task = task) }
                }
                val memory = room.memory
                if (memory != null && !memory.isEmpty) {
                    HorizontalDivider(color = palette.hairline)
                    RoomMemorySection(memory = memory)
                }
                room.promptBudget?.let { budget ->
                    HorizontalDivider(color = palette.hairline)
                    RoomPromptBudgetSection(budget = budget)
                }
            }
        }
    }
}

@Composable
private fun RoomMemorySection(memory: SyncedRoomMemory) {
    val palette = ArkColors.current
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = tr("群记忆"),
                fontSize = 12.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textSecondary,
                modifier = Modifier.weight(1f)
            )
            Text(
                text = tr("只读"),
                fontSize = 9.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textTertiary,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .padding(horizontal = 6.dp, vertical = 1.5.dp)
            )
        }
        if (memory.foldedCount > 0) {
            Text(
                text = tr("已折叠 ${memory.foldedCount} 条消息"),
                fontSize = 10.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textTertiary
            )
        }
        RoomMemoryList(tr("关键决策"), memory.decisions + memory.archivedDecisions.orEmpty())
        RoomMemoryList(tr("产出物"), memory.artifacts)
        RoomMemoryList(tr("摘要"), memory.digest)
        memory.notes?.trim()?.takeIf { it.isNotEmpty() }?.let { notes ->
            RoomMemoryList(tr("备注"), listOf(notes))
        }
    }
}

@Composable
private fun RoomMemoryList(label: String, items: List<String>) {
    if (items.isEmpty()) return
    val palette = ArkColors.current
    Text(label, fontSize = 11.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
    items.forEach { item ->
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.Top) {
            Box(
                modifier = Modifier
                    .padding(top = 5.dp)
                    .size(4.dp)
                    .clip(CircleShape)
                    .background(palette.textTertiary)
            )
            Text(
                text = item,
                fontSize = 11.5.sp,
                lineHeight = 16.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                modifier = Modifier.weight(1f)
            )
        }
    }
}

@Composable
private fun RoomPromptBudgetSection(budget: SyncedRoomPromptBudget) {
    val palette = ArkColors.current
    val presetLabel = when (budget.preset) {
        "compact" -> tr("紧凑")
        "large" -> tr("大")
        "custom" -> tr("自定义")
        else -> tr("默认")
    }
    val rows = buildList {
        add(tr("预设") to presetLabel)
        budget.maxChars?.let { add(tr("最大字符数") to it.toString()) }
        budget.memoryMaxChars?.let { add(tr("记忆上限") to it.toString()) }
        budget.recentWindow?.let { add(tr("最近消息窗口") to it.toString()) }
        budget.maxMessageChars?.let { add(tr("单条消息上限") to it.toString()) }
    }
    Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.fillMaxWidth()) {
        Text(
            text = tr("提示词预算"),
            fontSize = 12.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textSecondary
        )
        rows.forEach { (key, value) ->
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(key, fontSize = 11.5.sp, fontFamily = ArkSansFamily, color = palette.textSecondary, modifier = Modifier.weight(1f))
                Text(value, fontSize = 11.sp, fontFamily = ArkMonoFamily, color = palette.textPrimary)
            }
        }
    }
}

@Composable
private fun RoomModeBadge(room: SyncedRoom) {
    val palette = ArkColors.current
    val label = when {
        room.isTeamMode -> tr("团队")
        room.coordinatorId != null -> tr("管理员调度")
        room.mode == CreateRoomRequest.MODE_MANUAL -> tr("手动 @")
        else -> tr("自动接力")
    }
    val color = when {
        room.isTeamMode -> palette.accent
        room.coordinatorId != null -> palette.prismViolet
        else -> palette.textSecondary
    }
    Text(
        text = label,
        fontSize = 10.sp,
        fontFamily = ArkSansFamily,
        fontWeight = FontWeight.SemiBold,
        color = color,
        modifier = Modifier
            .clip(CircleShape)
            .background(color.copy(alpha = 0.10f))
            .padding(horizontal = 6.5.dp, vertical = 2.dp)
    )
}

private fun teamBoardPhaseLabel(board: SyncedRoomBoard): String = when {
    board.frozen || board.phase == "frozen" -> tr("已冻结")
    board.phase == "waiting_user" || board.pendingApproval != null || board.checkpoint?.kind == "needs_user" ->
        tr("待你处理")
    board.phase == "done" -> tr("已完成")
    board.phase == "executing" -> tr("执行中")
    board.phase == "reviewing" -> tr("交叉评审")
    board.phase == "idle" -> tr("待命")
    else -> tr("启动提案")
}

private fun teamBoardStatusLabel(status: String): String = when (status) {
    "running" -> tr("运行中")
    "background" -> tr("后台执行中")
    "done" -> tr("已完成")
    "failed" -> tr("失败")
    "stuck" -> tr("已卡住")
    "no_output" -> tr("无输出")
    "skipped" -> tr("已跳过")
    else -> tr("待定")
}

@Composable
private fun RoomTeamBoardCard(
    board: SyncedRoomBoard,
    leadName: String?,
    parallelSpeakers: List<String>,
    running: Boolean,
    canSend: Boolean,
    expanded: Boolean,
    onToggle: () -> Unit,
    onContinueGoal: () -> Unit,
    onMarkGoalDone: () -> Unit,
    onRetryPeer: (String) -> Unit,
    onSkipPeer: (String) -> Unit,
    onResolveApproval: (approvalId: String, approved: Boolean, option: String?, note: String?) -> Unit,
    onPickWaitingOption: (String) -> Unit
) {
    val palette = ArkColors.current
    val uriHandler = LocalUriHandler.current
    val leadChip = if (!leadName.isNullOrBlank()) tr("主控：$leadName") else "${tr("主控")}: ${tr("待选举")}"
    val checkpoint = board.checkpoint
    val isFrozen = board.frozen || board.phase == "frozen"
    val needsUser = !isFrozen && (
        board.phase == "waiting_user" ||
            board.pendingApproval != null ||
            checkpoint?.kind == "needs_user"
        )
    val isUnverified = board.phase == "done" && checkpoint == null && board.verificationNotes.isNotEmpty()
    val phaseText = teamBoardPhaseLabel(board)
    val phasePillColor = when {
        isFrozen -> palette.rose
        needsUser -> palette.amber
        board.phase == "done" -> palette.emerald
        board.phase == "executing" -> palette.accent
        else -> palette.textSecondary
    }
    val wavePhaseLabel = tr("第 ${board.wave} 波 · $phaseText")
    val waitingReason = board.waitingUserReason?.trim()?.takeIf { it.isNotEmpty() }
    val showWaitingBanner = board.pendingApproval == null && waitingReason != null
    val showGoalControls = !showWaitingBanner &&
        board.pendingApproval == null &&
        (isFrozen || needsUser || checkpoint != null || (!running && board.phase != "done"))

    val doneItemCount = board.items.count { it.status == "done" }

    Column(
        verticalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier
            .padding(horizontal = 14.dp)
            .padding(bottom = 4.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(13.dp))
            .background(palette.surface)
            .border(
                0.8.dp,
                when {
                    isFrozen -> palette.rose.copy(alpha = 0.45f)
                    needsUser || checkpoint != null -> palette.amber.copy(alpha = 0.50f)
                    else -> palette.hairline
                },
                RoundedCornerShape(13.dp)
            )
            .clickable { onToggle() }
            .padding(horizontal = 10.dp, vertical = 7.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Icon(
                imageVector = Icons.Rounded.EmojiEvents,
                contentDescription = null,
                tint = when {
                    isFrozen -> palette.rose
                    needsUser || checkpoint != null -> palette.amber
                    else -> palette.accent
                },
                modifier = Modifier.size(13.5.dp)
            )
            Text(
                text = tr("团队看板"),
                fontSize = 11.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary
            )
            if (!leadName.isNullOrBlank()) {
                Text(
                    text = leadChip,
                    fontSize = 10.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.accent.copy(alpha = 0.10f))
                        .padding(horizontal = 6.dp, vertical = 1.5.dp)
                )
            }
            Box(
                contentAlignment = Alignment.CenterStart,
                modifier = Modifier.weight(1f)
            ) {
                Text(
                    text = wavePhaseLabel,
                    fontSize = 10.sp,
                    fontFamily = ArkMonoFamily,
                    fontWeight = if (needsUser || isFrozen) FontWeight.SemiBold else FontWeight.Normal,
                    color = phasePillColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(
                            if (isFrozen || needsUser || board.phase == "done" || board.phase == "executing") {
                                phasePillColor.copy(alpha = 0.13f)
                            } else {
                                palette.subtleFill
                            }
                        )
                        .padding(horizontal = 6.dp, vertical = 1.5.dp)
                )
            }
            if (board.items.isNotEmpty()) {
                Text(
                    text = "$doneItemCount/${board.items.size}",
                    fontSize = 10.sp,
                    fontFamily = ArkMonoFamily,
                    color = palette.textSecondary
                )
            }
            if (isUnverified) {
                Text(
                    text = tr("待核验"),
                    fontSize = 9.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.amber,
                    maxLines = 1,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.amber.copy(alpha = 0.14f))
                        .padding(horizontal = 6.dp, vertical = 1.5.dp)
                )
            }
            Icon(
                imageVector = if (expanded) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                contentDescription = null,
                tint = palette.textTertiary,
                modifier = Modifier.size(15.dp)
            )
        }

        if (parallelSpeakers.size >= 2) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .background(palette.accent.copy(alpha = 0.08f))
                    .padding(horizontal = 8.dp, vertical = 5.dp)
            ) {
                LivingPulseDot(color = palette.accent, size = 5.5.dp, animated = true)
                Text(
                    text = tr("并行协作中：${parallelSpeakers.joinToString(", ")}"),
                    fontSize = 11.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }

        board.pendingApproval?.let { approval ->
            TeamScopedApprovalCard(
                approval = approval,
                enabled = canSend,
                onApprove = { option -> onResolveApproval(approval.id, true, option, null) },
                onDeny = { onResolveApproval(approval.id, false, null, null) }
            )
        }

        if (board.pendingApproval == null && waitingReason != null) {
            TeamWaitingUserBanner(
                taskId = board.taskId,
                reason = waitingReason,
                options = board.waitingUserOptions,
                enabled = canSend,
                onPickOption = onPickWaitingOption,
                onContinueGoal = onContinueGoal,
                onMarkGoalDone = onMarkGoalDone
            )
        }

        if (showGoalControls) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (canSend) palette.ink else palette.subtleFill)
                        .clickable(enabled = canSend) { onContinueGoal() }
                        .padding(horizontal = 11.dp, vertical = 5.5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PlayArrow,
                        contentDescription = null,
                        tint = if (canSend) palette.onInk else palette.textTertiary,
                        modifier = Modifier.size(13.dp)
                    )
                    Text(
                        text = tr("继续"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = if (canSend) palette.onInk else palette.textTertiary
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.emerald.copy(alpha = 0.12f))
                        .border(0.7.dp, palette.emerald.copy(alpha = 0.35f), CircleShape)
                        .clickable(enabled = canSend) { onMarkGoalDone() }
                        .padding(horizontal = 11.dp, vertical = 5.5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = palette.emerald,
                        modifier = Modifier.size(13.dp)
                    )
                    Text(
                        text = tr("标记完成"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.emerald
                    )
                }
            }
        }

        if (expanded) {
            val hasBody = board.items.isNotEmpty() ||
                board.decisions.isNotEmpty() ||
                board.openQuestions.isNotEmpty() ||
                (checkpoint != null && checkpoint.reasons.isNotEmpty()) ||
                board.verificationNotes.isNotEmpty()
            if (hasBody) {
                HorizontalDivider(color = palette.hairline)
            }
            if (checkpoint != null && checkpoint.reasons.isNotEmpty()) {
                RoomMemoryList(tr("暂停原因"), checkpoint.reasons)
            }
            if (board.verificationNotes.isNotEmpty()) {
                RoomMemoryList(tr("待核验项"), board.verificationNotes)
            }
            if (board.items.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                    board.items.forEach { item ->
                        val canRecover = canSend &&
                            !isFrozen &&
                            item.ownerBotId.isNotBlank() &&
                            (item.status == "stuck" || item.status == "failed" || item.status == "no_output")
                        TeamBoardItemRow(
                            item = item,
                            canRetryOrSkip = canRecover,
                            onRetry = { onRetryPeer(item.ownerBotId) },
                            onSkip = { onSkipPeer(item.ownerBotId) },
                            onOpenArtifact = { url ->
                                runCatching { uriHandler.openUri(url) }
                            }
                        )
                    }
                }
            }
            if (board.decisions.isNotEmpty()) {
                RoomMemoryList(tr("关键决策"), board.decisions)
            }
            if (board.openQuestions.isNotEmpty()) {
                RoomMemoryList(tr("待解问题"), board.openQuestions)
            }
        }
    }
}

@Composable
private fun TeamScopedApprovalCard(
    approval: SyncedRoomPendingApproval,
    enabled: Boolean,
    onApprove: (option: String?) -> Unit,
    onDeny: () -> Unit
) {
    val palette = ArkColors.current
    val approveLabel = approval.actionLabel?.trim()?.takeIf { it.isNotEmpty() } ?: tr("批准")
    Column(
        verticalArrangement = Arrangement.spacedBy(7.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(11.dp))
            .background(palette.amber.copy(alpha = 0.09f))
            .border(0.9.dp, palette.amber.copy(alpha = 0.40f), RoundedCornerShape(11.dp))
            .padding(10.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Icon(
                imageVector = Icons.Rounded.Shield,
                contentDescription = null,
                tint = palette.amber,
                modifier = Modifier.size(14.dp)
            )
            Text(
                text = approval.ownerName.ifBlank { approval.ownerBotId },
                fontSize = 11.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(
                text = tr("待审批"),
                fontSize = 9.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.amber,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.amber.copy(alpha = 0.16f))
                    .padding(horizontal = 6.dp, vertical = 2.dp)
            )
        }
        if (approval.summary.isNotBlank()) {
            Text(
                text = approval.summary,
                fontSize = 12.sp,
                lineHeight = 16.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textPrimary
            )
        }
        val cleanOptions = approval.options.map { it.trim() }.filter { it.isNotEmpty() }
        if (cleanOptions.isNotEmpty()) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
            ) {
                cleanOptions.forEach { opt ->
                    Text(
                        text = opt,
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.accent,
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.surface)
                            .border(0.8.dp, palette.accent.copy(alpha = 0.45f), CircleShape)
                            .clickable(enabled = enabled) { onApprove(opt) }
                            .padding(horizontal = 10.dp, vertical = 5.dp)
                    )
                }
            }
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth()
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(CircleShape)
                    .background(if (enabled) palette.emerald else palette.subtleFill)
                    .clickable(enabled = enabled) { onApprove(null) }
                    .padding(horizontal = 12.dp, vertical = 6.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Check,
                    contentDescription = null,
                    tint = if (enabled) Color.White else palette.textTertiary,
                    modifier = Modifier.size(13.dp)
                )
                Text(
                    text = approveLabel,
                    fontSize = 11.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = if (enabled) Color.White else palette.textTertiary
                )
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.rose.copy(alpha = 0.12f))
                    .border(0.8.dp, palette.rose.copy(alpha = 0.35f), CircleShape)
                    .clickable(enabled = enabled) { onDeny() }
                    .padding(horizontal = 12.dp, vertical = 6.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = null,
                    tint = palette.rose,
                    modifier = Modifier.size(13.dp)
                )
                Text(
                    text = tr("拒绝"),
                    fontSize = 11.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.rose
                )
            }
        }
    }
}

@Composable
private fun TeamWaitingUserBanner(
    taskId: String,
    reason: String,
    options: List<String>,
    enabled: Boolean,
    onPickOption: (String) -> Unit,
    onContinueGoal: () -> Unit,
    onMarkGoalDone: () -> Unit
) {
    val palette = ArkColors.current
    var collapsed by remember(taskId, reason) { mutableStateOf(false) }
    var reasonExpanded by remember(taskId, reason) { mutableStateOf(false) }
    var reasonHasOverflow by remember(taskId, reason) { mutableStateOf(false) }
    val cleanOptions = remember(options) { options.map { it.trim() }.filter { it.isNotEmpty() } }
    val showGenericContinue = remember(options) { shouldShowGenericContinueInWaitingBanner(options) }

    if (collapsed) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(palette.amber.copy(alpha = 0.08f))
                .border(0.8.dp, palette.amber.copy(alpha = 0.36f), RoundedCornerShape(10.dp))
                .clickable { collapsed = false }
                .padding(horizontal = 9.dp, vertical = 6.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.WarningAmber,
                contentDescription = null,
                tint = palette.amber,
                modifier = Modifier.size(13.dp)
            )
            Text(
                text = tr("待你处理 · 点击查看"),
                fontSize = 11.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.amber,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Icon(
                imageVector = Icons.Rounded.KeyboardArrowDown,
                contentDescription = tr("展开更多"),
                tint = palette.amber,
                modifier = Modifier.size(15.dp)
            )
        }
        return
    }

    Column(
        verticalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(palette.amber.copy(alpha = 0.08f))
            .border(0.8.dp, palette.amber.copy(alpha = 0.38f), RoundedCornerShape(10.dp))
            .padding(horizontal = 9.dp, vertical = 7.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Icon(
                imageVector = Icons.Rounded.WarningAmber,
                contentDescription = null,
                tint = palette.amber,
                modifier = Modifier.size(13.dp)
            )
            Text(
                text = tr("等待你确认"),
                fontSize = 10.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.amber,
                modifier = Modifier.weight(1f)
            )
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(22.dp)
                    .clip(CircleShape)
                    .clickable { collapsed = true }
            ) {
                Icon(
                    imageVector = Icons.Rounded.KeyboardArrowUp,
                    contentDescription = tr("收起"),
                    tint = palette.amber,
                    modifier = Modifier.size(15.dp)
                )
            }
        }
        Column(
            verticalArrangement = Arrangement.spacedBy(2.dp),
            modifier = Modifier
                .fillMaxWidth()
                .then(
                    if (reasonHasOverflow || reasonExpanded) {
                        Modifier.clickable { reasonExpanded = !reasonExpanded }
                    } else {
                        Modifier
                    }
                )
        ) {
            Text(
                text = reason,
                fontSize = 11.5.sp,
                lineHeight = 15.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textPrimary,
                maxLines = if (reasonExpanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis,
                onTextLayout = { layout ->
                    if (!reasonExpanded && layout.hasVisualOverflow) {
                        reasonHasOverflow = true
                    }
                }
            )
            if (reasonHasOverflow || reasonExpanded) {
                Text(
                    text = if (reasonExpanded) tr("收起") else tr("展开更多"),
                    fontSize = 10.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.amber
                )
            }
        }
        if (!showGenericContinue) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier
                        .weight(1f)
                        .horizontalScroll(rememberScrollState())
                ) {
                    cleanOptions.forEach { opt ->
                        Text(
                            text = opt,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = if (enabled) palette.accent else palette.textTertiary,
                            maxLines = 1,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(
                                    if (enabled) palette.accent.copy(alpha = 0.13f) else palette.subtleFill
                                )
                                .border(
                                    0.8.dp,
                                    if (enabled) palette.accent.copy(alpha = 0.42f) else palette.hairline,
                                    CircleShape
                                )
                                .clickable(enabled = enabled) { onPickOption(opt) }
                                .padding(horizontal = 10.dp, vertical = 4.5.dp)
                        )
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.emerald.copy(alpha = 0.10f))
                        .border(0.7.dp, palette.emerald.copy(alpha = 0.30f), CircleShape)
                        .clickable(enabled = enabled) { onMarkGoalDone() }
                        .padding(horizontal = 9.dp, vertical = 4.5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = palette.emerald,
                        modifier = Modifier.size(12.dp)
                    )
                    Text(
                        text = tr("标记完成"),
                        fontSize = 10.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.emerald,
                        maxLines = 1
                    )
                }
            }
        } else {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (enabled) palette.surface else palette.subtleFill)
                        .border(0.7.dp, palette.hairline, CircleShape)
                        .clickable(enabled = enabled) { onContinueGoal() }
                        .padding(horizontal = 10.dp, vertical = 4.5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PlayArrow,
                        contentDescription = null,
                        tint = if (enabled) palette.textPrimary else palette.textTertiary,
                        modifier = Modifier.size(12.5.dp)
                    )
                    Text(
                        text = tr("恢复"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = if (enabled) palette.textPrimary else palette.textTertiary
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.5.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.emerald.copy(alpha = 0.10f))
                        .border(0.7.dp, palette.emerald.copy(alpha = 0.32f), CircleShape)
                        .clickable(enabled = enabled) { onMarkGoalDone() }
                        .padding(horizontal = 10.dp, vertical = 4.5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = palette.emerald,
                        modifier = Modifier.size(12.dp)
                    )
                    Text(
                        text = tr("标记完成"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.emerald
                    )
                }
            }
        }
    }
}

@Composable
private fun TeamBoardItemRow(
    item: SyncedRoomBoardItem,
    canRetryOrSkip: Boolean,
    onRetry: () -> Unit,
    onSkip: () -> Unit,
    onOpenArtifact: (String) -> Unit
) {
    val palette = ArkColors.current
    val statusColor = when (item.status) {
        "running" -> palette.accent
        "background", "stuck" -> palette.amber
        "done" -> palette.emerald
        "failed", "no_output" -> palette.rose
        "skipped" -> palette.textTertiary
        else -> palette.textSecondary
    }
    Column(
        verticalArrangement = Arrangement.spacedBy(3.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(palette.canvas)
            .border(0.7.dp, palette.hairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 9.dp, vertical = 7.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Text(
                text = item.ownerName.ifBlank { item.ownerBotId },
                fontSize = 11.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(
                text = teamBoardStatusLabel(item.status),
                fontSize = 9.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = statusColor,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(statusColor.copy(alpha = 0.12f))
                    .padding(horizontal = 6.5.dp, vertical = 2.dp)
            )
        }
        if (item.summary.isNotBlank()) {
            Text(
                text = item.summary,
                fontSize = 11.sp,
                lineHeight = 15.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        }
        if (canRetryOrSkip) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(top = 2.dp)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.accent.copy(alpha = 0.12f))
                        .border(0.7.dp, palette.accent.copy(alpha = 0.35f), CircleShape)
                        .clickable { onRetry() }
                        .padding(horizontal = 8.dp, vertical = 3.5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(11.dp)
                    )
                    Text(
                        text = tr("重试"),
                        fontSize = 10.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.accent
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.surface)
                        .border(0.7.dp, palette.hairline, CircleShape)
                        .clickable { onSkip() }
                        .padding(horizontal = 8.dp, vertical = 3.5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.SkipNext,
                        contentDescription = null,
                        tint = palette.textSecondary,
                        modifier = Modifier.size(11.dp)
                    )
                    Text(
                        text = tr("跳过"),
                        fontSize = 10.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textSecondary
                    )
                }
            }
        }
        val artifact = item.artifactUrl?.trim()?.takeIf { it.isNotEmpty() }
        if (artifact != null) {
            val isWebUrl = artifact.startsWith("https://", ignoreCase = true) ||
                artifact.startsWith("http://", ignoreCase = true)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(RoundedCornerShape(7.dp))
                    .background(palette.surface)
                    .border(0.6.dp, palette.hairline, RoundedCornerShape(7.dp))
                    .then(if (isWebUrl) Modifier.clickable { onOpenArtifact(artifact) } else Modifier)
                    .padding(horizontal = 6.dp, vertical = 3.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Link,
                    contentDescription = null,
                    tint = if (isWebUrl) palette.accent else palette.textTertiary,
                    modifier = Modifier.size(11.dp)
                )
                Text(
                    text = artifact,
                    fontSize = 10.sp,
                    fontFamily = ArkMonoFamily,
                    color = if (isWebUrl) palette.accent else palette.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
private fun RoomAvatarCluster(members: List<SyncedRoomMember>, size: Dp) {
    val palette = ArkColors.current
    val shown = members.take(3)
    val step = size * 0.55f
    val width = if (shown.size <= 1) size else size + step * (shown.size - 1)
    Box(modifier = Modifier.width(width).height(size)) {
        if (shown.isEmpty()) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(size).clip(RoundedCornerShape(size * 0.32f)).background(palette.subtleFill)
            ) {
                Icon(Icons.Rounded.Groups, contentDescription = null, tint = palette.textSecondary, modifier = Modifier.size(size * 0.55f))
            }
        } else {
            shown.forEachIndexed { idx, member ->
                Box(modifier = Modifier.offset(x = step * idx)) {
                    RoomMemberAvatar(member = member, size = size, borderColor = palette.surface)
                }
            }
        }
    }
}

@Composable
private fun RoomMemberAvatar(member: SyncedRoomMember, size: Dp, borderColor: Color? = null) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(size * 0.32f)
    val platform = member.platform
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(size)
            .clip(shape)
            .background(
                if (platform != null) {
                    Brush.linearGradient(listOf(platform.brandColor().copy(alpha = 0.16f), platform.brandColor().copy(alpha = 0.05f)))
                } else {
                    Brush.linearGradient(listOf(palette.subtleFill, palette.subtleFill))
                }
            )
            .border(if (borderColor != null) 1.6.dp else 0.8.dp, borderColor ?: palette.hairline, shape)
    ) {
        if (platform != null) {
            PlatformIcon(platform = platform, size = size * 0.62f)
        } else {
            Text(
                text = member.name.take(1),
                fontSize = (size.value * 0.44f).sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textSecondary
            )
        }
    }
}

@Composable
private fun RoomMemberChip(
    member: SyncedRoomMember,
    isElectedLead: Boolean = false,
    isTeamMode: Boolean = false,
    onClick: (() -> Unit)?
) {
    val palette = ArkColors.current
    val stateColor = when (member.state) {
        "working" -> palette.accent
        "waiting" -> palette.amber
        "done" -> palette.emerald
        "failed" -> palette.rose
        else -> palette.textTertiary
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(palette.surface)
            .border(0.8.dp, if (isElectedLead) palette.accent.copy(alpha = 0.4f) else palette.hairline, CircleShape)
            .then(if (onClick != null) Modifier.clickable { onClick() } else Modifier)
            .padding(horizontal = 9.dp, vertical = 5.dp)
    ) {
        Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(stateColor))
        Text(member.name, fontSize = 11.5.sp, fontFamily = ArkSansFamily, color = palette.textPrimary, maxLines = 1)
        if (isElectedLead) {
            Icon(Icons.Rounded.EmojiEvents, contentDescription = tr("主控"), tint = palette.accent, modifier = Modifier.size(11.dp))
        } else if (!isTeamMode && member.isCoordinator) {
            Icon(Icons.Rounded.EmojiEvents, contentDescription = tr("管理员"), tint = palette.amber, modifier = Modifier.size(11.dp))
        }
    }
}

@Composable
private fun RoomTaskProgressBar(counts: SyncedRoomTaskCounts) {
    val palette = ArkColors.current
    val total = counts.total.coerceAtLeast(1)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            modifier = Modifier
                .weight(1f)
                .height(4.dp)
                .clip(CircleShape)
                .background(palette.subtleFill)
        ) {
            if (counts.done > 0) {
                Box(modifier = Modifier.weight(counts.done.toFloat() / total).height(4.dp).background(palette.emerald))
            }
            if (counts.working > 0) {
                Box(modifier = Modifier.weight(counts.working.toFloat() / total).height(4.dp).background(palette.accent))
            }
            if (counts.failed > 0) {
                Box(modifier = Modifier.weight(counts.failed.toFloat() / total).height(4.dp).background(palette.rose))
            }
            val remaining = (total - counts.done - counts.working - counts.failed).coerceAtLeast(0)
            if (remaining > 0) {
                Spacer(modifier = Modifier.weight(remaining.toFloat() / total))
            }
        }
        Text(
            text = tr("${counts.open} 进行中 · ${counts.done} 已完成"),
            fontSize = 9.5.sp,
            fontFamily = ArkMonoFamily,
            color = palette.textTertiary
        )
    }
}

@Composable
private fun RoomTaskRow(task: SyncedRoomTask) {
    val palette = ArkColors.current
    val color = when (task.state) {
        "working" -> palette.accent
        "done" -> palette.emerald
        "failed" -> palette.rose
        else -> palette.textSecondary
    }
    Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.Top) {
        Icon(
            imageVector = if (task.state == "done") Icons.Rounded.CheckCircle else Icons.Rounded.Schedule,
            contentDescription = null,
            tint = color,
            modifier = Modifier.size(13.dp).padding(top = 2.dp)
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(task.assigneeName, fontSize = 11.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
            Text(task.prompt, fontSize = 11.sp, fontFamily = ArkSansFamily, color = palette.textSecondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun RoomMessageRow(
    message: SyncedRoomMessage,
    members: List<SyncedRoomMember>,
    onSendConclusion: (() -> Unit)? = null,
    conclusionSent: Boolean = false,
    onSendOption: (String) -> Unit = {},
    onOpenUrl: (String) -> Unit = {},
    onOpenFilePart: ((SyncedMediaPart) -> Unit)? = null,
    onPreviewRichArtifact: ((RichArtifactPreviewRequest) -> Unit)? = null
) {
    val palette = ArkColors.current
    if (message.notice == true) {
        Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            Text(
                text = message.text,
                fontSize = 11.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .padding(horizontal = 12.dp, vertical = 5.dp)
            )
        }
        return
    }

    val authorMember = members.firstOrNull { it.botId == message.authorBotId }
    val shape = RoundedCornerShape(
        topStart = 16.dp,
        topEnd = 16.dp,
        bottomStart = if (message.isUser) 16.dp else 5.dp,
        bottomEnd = if (message.isUser) 5.dp else 16.dp
    )
    val cleanText = message.text.replace(Regex("^\\s*\\[FINAL\\]\\s*", RegexOption.IGNORE_CASE), "")

    Row(
        horizontalArrangement = if (message.isUser) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.Top,
        modifier = Modifier.fillMaxWidth()
    ) {
        if (!message.isUser) {
            if (authorMember != null) {
                RoomMemberAvatar(member = authorMember, size = 28.dp)
            } else {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier.size(28.dp).clip(RoundedCornerShape(9.dp)).background(palette.subtleFill)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Build,
                        contentDescription = null,
                        tint = palette.textSecondary,
                        modifier = Modifier.size(13.dp)
                    )
                }
            }
            Spacer(Modifier.width(8.dp))
        }
        Column(
            horizontalAlignment = if (message.isUser) Alignment.End else Alignment.Start,
            verticalArrangement = Arrangement.spacedBy(5.dp),
            modifier = Modifier.widthIn(max = 300.dp)
        ) {
            if (!message.isUser) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(message.author, fontSize = 11.5.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textSecondary)
                    authorMember?.platform?.let { PlatformBadgePill(platform = it) }
                    if (message.final == true) {
                        Text(
                            text = tr("最终结论"),
                            fontSize = 9.5.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.emerald,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.emerald.copy(alpha = 0.12f))
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                        )
                    }
                }
            }
            if (!message.tools.isNullOrEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    message.tools.forEach { RoomToolCallPill(it) }
                }
            }
            message.media?.forEach { part ->
                val img = decodeBase64Image(part.path)
                if (img != null) {
                    androidx.compose.foundation.Image(
                        bitmap = img,
                        contentDescription = part.name,
                        modifier = Modifier
                            .widthIn(max = 220.dp)
                            .heightIn(max = 220.dp)
                            .clip(RoundedCornerShape(12.dp))
                    )
                } else {
                    val label = part.name?.takeIf { it.isNotBlank() }
                        ?: part.path.substringAfterLast('/').takeIf { it.isNotBlank() }
                    if (label != null) {
                        val canTap = onOpenFilePart != null && part.path.isNotBlank()
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                            modifier = Modifier
                                .clip(RoundedCornerShape(10.dp))
                                .background(palette.surface)
                                .border(0.8.dp, palette.hairline, RoundedCornerShape(10.dp))
                                .then(if (canTap) Modifier.clickable { onOpenFilePart?.invoke(part) } else Modifier)
                                .padding(horizontal = 9.dp, vertical = 6.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.AttachFile,
                                contentDescription = null,
                                tint = if (canTap) palette.accent else palette.textSecondary,
                                modifier = Modifier.size(13.dp)
                            )
                            Text(
                                text = label,
                                fontSize = 11.5.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = if (canTap) FontWeight.Medium else FontWeight.Normal,
                                color = if (canTap) palette.textPrimary else palette.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }
            }
            if (cleanText.isNotEmpty()) {
                Box(
                    modifier = Modifier
                        .clip(shape)
                        .background(if (message.isUser) palette.ink else palette.surface)
                        .border(
                            0.9.dp,
                            if (message.final == true) palette.emerald.copy(alpha = 0.45f)
                            else if (message.isUser) Color.Transparent else palette.hairline,
                            shape
                        )
                        .padding(horizontal = 12.dp, vertical = 9.dp)
                ) {
                    MarkdownMessageBody(
                        raw = cleanText,
                        textColor = if (message.isUser) palette.onInk else palette.textPrimary,
                        onOpenUrl = onOpenUrl
                    )
                }
            }
            if (!message.richWidgets.isNullOrEmpty() || !message.widgets.isNullOrEmpty()) {
                RichWidgetsSection(
                    richWidgets = message.richWidgets,
                    optionWidgets = message.widgets,
                    onSendOption = onSendOption,
                    onOpenUrl = onOpenUrl,
                    onPreviewArtifact = onPreviewRichArtifact
                )
            }
            if (!message.error.isNullOrEmpty()) {
                Text(tr(message.error!!), fontSize = 11.sp, fontFamily = ArkSansFamily, color = palette.rose)
            } else if (message.isUser && message.delivery == "sending") {
                Text(tr("发送中"), fontSize = 10.sp, fontFamily = ArkMonoFamily, color = palette.textTertiary)
            }
            if (!message.references.isNullOrEmpty()) {
                RoomMessageReferences(references = message.references!!)
            }
            if (onSendConclusion != null || conclusionSent) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (conclusionSent) palette.emerald.copy(alpha = 0.12f) else palette.subtleFill)
                        .then(if (onSendConclusion != null && !conclusionSent) Modifier.clickable { onSendConclusion() } else Modifier)
                        .padding(horizontal = 9.dp, vertical = 4.dp)
                ) {
                    Icon(
                        imageVector = if (conclusionSent) Icons.Rounded.Check else Icons.AutoMirrored.Rounded.Reply,
                        contentDescription = null,
                        tint = if (conclusionSent) palette.emerald else palette.textSecondary,
                        modifier = Modifier.size(12.dp)
                    )
                    Text(
                        text = if (conclusionSent) tr("已发送到主群") else tr("发送结论到主群"),
                        fontSize = 10.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = if (conclusionSent) palette.emerald else palette.textSecondary
                    )
                }
            }
        }
    }
}

@Composable
private fun RoomToolCallPill(tool: SyncedToolCall) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, CircleShape)
            .padding(horizontal = 9.dp, vertical = 4.5.dp)
    ) {
        when (tool.status) {
            "running" -> CircularProgressIndicator(
                strokeWidth = 1.6.dp,
                color = palette.accent,
                modifier = Modifier.size(11.dp)
            )
            "completed" -> Icon(
                Icons.Rounded.CheckCircle,
                contentDescription = null,
                tint = palette.emerald,
                modifier = Modifier.size(12.dp)
            )
            "errored", "failed" -> Icon(
                Icons.Rounded.Close,
                contentDescription = null,
                tint = palette.rose,
                modifier = Modifier.size(12.dp)
            )
            else -> Icon(
                Icons.Rounded.Terminal,
                contentDescription = null,
                tint = palette.textSecondary,
                modifier = Modifier.size(11.dp)
            )
        }
        Text(
            text = tool.name,
            fontSize = 10.5.sp,
            fontFamily = ArkMonoFamily,
            fontWeight = FontWeight.Medium,
            color = palette.textPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        tool.summary?.trim()?.takeIf { it.isNotEmpty() }?.let { summary ->
            Text(
                text = "· $summary",
                fontSize = 10.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun RoomMessageReferences(references: List<SyncedRoomReference>) {
    val palette = ArkColors.current
    var expanded by remember(references) { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.fillMaxWidth()) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier
                .clip(CircleShape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, CircleShape)
                .clickable { expanded = !expanded }
                .padding(horizontal = 9.dp, vertical = 4.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Link,
                contentDescription = null,
                tint = palette.accent,
                modifier = Modifier.size(12.dp)
            )
            Text(
                text = tr("引用（${references.size}）"),
                fontSize = 10.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary
            )
            Icon(
                imageVector = if (expanded) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                contentDescription = if (expanded) tr("关闭") else tr("引用"),
                tint = palette.textTertiary,
                modifier = Modifier.size(13.dp)
            )
        }
        if (expanded) {
            references.forEach { ref ->
                Column(
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(palette.surface)
                        .border(0.8.dp, palette.hairline, RoundedCornerShape(10.dp))
                        .padding(horizontal = 9.dp, vertical = 7.dp)
                ) {
                    if (ref.label.isNotBlank()) {
                        Text(
                            text = ref.label,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.accent,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    if (ref.text.isNotBlank()) {
                        Text(
                            text = ref.text,
                            fontSize = 11.5.sp,
                            lineHeight = 16.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary,
                            maxLines = 6,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        }
    }
}

private fun roomMemberStateLabel(state: String): String = when (state) {
    "working" -> tr("执行中")
    "waiting" -> tr("排队中")
    "done" -> tr("已完成")
    "failed" -> tr("失败")
    else -> tr("待命")
}

private fun formatShortTime(ms: Double): String {
    val date = Date(ms.toLong())
    val pattern = if (Calendar.getInstance().timeInMillis - ms.toLong() < 24 * 3600 * 1000 &&
        Calendar.getInstance().get(Calendar.DAY_OF_YEAR) == Calendar.getInstance().apply { time = date }.get(Calendar.DAY_OF_YEAR)
    ) "HH:mm" else "MM/dd"
    return SimpleDateFormat(pattern, Locale.getDefault()).format(date)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CreateRoomSheet(
    state: BotArkUiState,
    onCreate: (
        title: String,
        goal: String,
        memberIds: List<String>,
        mode: String,
        turnLimit: Int,
        pinned: Boolean,
        clientRequestId: String,
        onSuccess: (String) -> Unit,
        onError: (String) -> Unit
    ) -> Unit,
    onSaveDefaultSquad: (List<String>) -> Unit = {},
    onDismiss: () -> Unit
) {
    val palette = ArkColors.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val eligibleBots = state.eligibleRoomBots
    val creating = state.creatingRoom

    var title by remember { mutableStateOf("") }
    var goal by remember { mutableStateOf("") }
    var selectedIds by remember {
        val eligibleIdSet = eligibleBots.mapTo(hashSetOf()) { it.id }
        mutableStateOf(state.resolvedDefaultSquadIds.filter { it in eligibleIdSet })
    }
    var mode by remember { mutableStateOf(CreateRoomRequest.MODE_TEAM) }
    var turnLimit by remember { mutableStateOf(CreateRoomRequest.DEFAULT_TURN_LIMIT) }
    var pinAsProject by remember { mutableStateOf(false) }
    var saveAsMyTeam by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val requestTracker = remember { RoomCreateRequestTracker() }

    LaunchedEffect(eligibleBots.map { it.id }) {
        val available = eligibleBots.mapTo(hashSetOf()) { it.id }
        selectedIds = selectedIds.filter { it in available }
    }

    val selectedNames = selectedIds.mapNotNull { id -> eligibleBots.firstOrNull { it.id == id }?.name }
    val titlePlaceholder = if (selectedNames.size >= 2) {
        tr("群聊名称（默认：${selectedNames.joinToString(" · ")}）")
    } else {
        tr("群聊名称（选填）")
    }
    val canSubmit = !creating && selectedIds.size >= CreateRoomRequest.MIN_MEMBERS

    ModalBottomSheet(
        onDismissRequest = { if (!creating) onDismiss() },
        sheetState = sheetState,
        containerColor = palette.canvas
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(14.dp),
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp)
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = tr("新建协作群"),
                    fontSize = 20.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.4).sp,
                    color = palette.textPrimary
                )
                Text(
                    text = tr("在已配对的电脑端创建协作群，立即接续多智能体讨论。"),
                    fontSize = 12.5.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary
                )
            }

            OutlinedTextField(
                value = title,
                onValueChange = { title = it },
                enabled = !creating,
                singleLine = true,
                placeholder = { Text(titlePlaceholder, fontFamily = ArkSansFamily, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                shape = RoundedCornerShape(13.dp),
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = goal,
                onValueChange = { goal = it },
                enabled = !creating,
                minLines = 2,
                maxLines = 4,
                placeholder = { Text(tr("任务目标或首条消息（选填，填写后立即开始协作）"), fontFamily = ArkSansFamily) },
                shape = RoundedCornerShape(13.dp),
                modifier = Modifier.fillMaxWidth()
            )

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = tr("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员"),
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textSecondary
                    )
                    Spacer(Modifier.weight(1f))
                    Text(
                        text = "${selectedIds.size} / ${CreateRoomRequest.MAX_MEMBERS}",
                        fontSize = 11.5.sp,
                        fontFamily = ArkMonoFamily,
                        color = palette.textSecondary
                    )
                }

                if (eligibleBots.isEmpty()) {
                    Text(
                        text = tr("暂无可用成员，请先在电脑端 BotArk 连接至少两个智能体（Orca Bot 暂仅支持单聊）。"),
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(palette.surface)
                            .padding(14.dp)
                    )
                } else {
                    eligibleBots.forEach { bot ->
                        val orderIndex = selectedIds.indexOf(bot.id)
                        val checked = orderIndex >= 0
                        val maxReached = !checked && selectedIds.size >= CreateRoomRequest.MAX_MEMBERS
                        val account = state.snapshot.accounts[bot.activeAccountId]
                        val subtitle = buildList {
                            add(bot.platformId.shortLabel)
                            if (!account?.handle.isNullOrEmpty()) add(account!!.handle)
                            add(connectionStatusLabel(state.status(bot)))
                        }.joinToString(" · ")

                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .background(palette.surface)
                                .border(
                                    0.9.dp,
                                    if (checked) palette.accent.copy(alpha = 0.55f) else palette.hairline,
                                    RoundedCornerShape(14.dp)
                                )
                                .clickable(enabled = !creating && !maxReached) {
                                    errorMessage = null
                                    selectedIds = if (checked) {
                                        selectedIds.filterNot { it == bot.id }
                                    } else {
                                        selectedIds + bot.id
                                    }
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp)
                        ) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(bot.platformId.brandColor().copy(alpha = 0.12f))
                            ) {
                                PlatformIcon(platform = bot.platformId, size = 22.dp)
                            }
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = bot.name,
                                    fontSize = 13.5.sp,
                                    fontFamily = ArkSansFamily,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (maxReached) palette.textSecondary else palette.textPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Text(
                                    text = subtitle,
                                    fontSize = 11.sp,
                                    fontFamily = ArkSansFamily,
                                    color = palette.textSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            if (checked) {
                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier
                                        .size(22.dp)
                                        .clip(CircleShape)
                                        .background(palette.ink)
                                ) {
                                    Text(
                                        text = "${orderIndex + 1}",
                                        fontSize = 11.sp,
                                        fontFamily = ArkSansFamily,
                                        fontWeight = FontWeight.SemiBold,
                                        color = palette.onInk
                                    )
                                }
                            } else {
                                Box(
                                    modifier = Modifier
                                        .size(20.dp)
                                        .border(1.2.dp, palette.hairline, CircleShape)
                                )
                            }
                        }
                    }
                }
            }

            Column(
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, RoundedCornerShape(14.dp))
                    .padding(14.dp)
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                        listOf(
                            CreateRoomRequest.MODE_TEAM to tr("团队"),
                            CreateRoomRequest.MODE_AUTO to tr("自动接力"),
                            CreateRoomRequest.MODE_MANUAL to tr("手动 @")
                        ).forEach { (value, label) ->
                            val selected = mode == value
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(if (selected) palette.ink else palette.subtleFill)
                                    .clickable(enabled = !creating) { mode = value }
                                    .padding(vertical = 9.dp)
                            ) {
                                Text(
                                    text = label,
                                    fontSize = 12.5.sp,
                                    fontFamily = ArkSansFamily,
                                    fontWeight = FontWeight.Medium,
                                    color = if (selected) palette.onInk else palette.textPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                    Text(
                        text = when (mode) {
                            CreateRoomRequest.MODE_TEAM -> tr("并行波次协作 · 同伴推选主控 · 共享团队看板")
                            CreateRoomRequest.MODE_MANUAL -> tr("仅响应你手动 @ 提及的成员")
                            else -> tr("自动接力讨论，按 @ 依次发言")
                        },
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary
                    )
                }

                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = tr("轮数上限：$turnLimit 轮"),
                        fontSize = 13.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textPrimary
                    )
                    Spacer(Modifier.weight(1f))
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(palette.subtleFill)
                            .clickable(enabled = !creating && turnLimit > CreateRoomRequest.MIN_TURN_LIMIT) {
                                turnLimit = (turnLimit - 1).coerceAtLeast(CreateRoomRequest.MIN_TURN_LIMIT)
                            }
                    ) {
                        Text("−", fontSize = 16.sp, fontFamily = ArkSansFamily, color = palette.textPrimary)
                    }
                    Spacer(Modifier.width(10.dp))
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(palette.subtleFill)
                            .clickable(enabled = !creating && turnLimit < CreateRoomRequest.MAX_TURN_LIMIT) {
                                turnLimit = (turnLimit + 1).coerceAtMost(CreateRoomRequest.MAX_TURN_LIMIT)
                            }
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Add,
                            contentDescription = tr("增加轮数"),
                            tint = palette.textPrimary,
                            modifier = Modifier.size(15.dp)
                        )
                    }
                }

                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)

                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = tr("固定为项目"),
                            fontSize = 13.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.Medium,
                            color = palette.textPrimary
                        )
                        Text(
                            text = tr("置顶显示在协作群顶部「项目」区"),
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary
                        )
                    }
                    Switch(
                        checked = pinAsProject,
                        onCheckedChange = { pinAsProject = it },
                        enabled = !creating
                    )
                }

                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = tr("保存为默认团队"),
                            fontSize = 13.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.Medium,
                            color = palette.textPrimary
                        )
                        Text(
                            text = tr("下次点击「新团队会话」直接启用此阵容"),
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary
                        )
                    }
                    Switch(
                        checked = saveAsMyTeam,
                        onCheckedChange = { saveAsMyTeam = it },
                        enabled = !creating
                    )
                }
            }

            errorMessage?.takeIf { it.isNotEmpty() }?.let { message ->
                Text(
                    text = message,
                    fontSize = 12.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.rose
                )
            }

            Row(
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp)
                    .clip(CircleShape)
                    .background(if (canSubmit) palette.ink else palette.subtleFill)
                    .clickable(enabled = canSubmit) {
                        errorMessage = null
                        if (saveAsMyTeam && selectedIds.size >= CreateRoomRequest.MIN_MEMBERS) {
                            onSaveDefaultSquad(selectedIds)
                        }
                        val clientRequestId = requestTracker.clientRequestId(
                            title = title,
                            goal = goal,
                            memberIds = selectedIds,
                            mode = mode,
                            turnLimit = turnLimit,
                            pinned = pinAsProject
                        )
                        onCreate(
                            title,
                            goal,
                            selectedIds,
                            mode,
                            turnLimit,
                            pinAsProject,
                            clientRequestId,
                            { _ -> },
                            { message -> errorMessage = message }
                        )
                    }
            ) {
                if (creating) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = if (canSubmit) palette.onInk else palette.textSecondary
                    )
                } else {
                    Icon(
                        imageVector = Icons.Rounded.Groups,
                        contentDescription = null,
                        tint = if (canSubmit) palette.onInk else palette.textSecondary,
                        modifier = Modifier.size(16.dp)
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    text = if (creating) tr("创建中…") else tr("创建协作群"),
                    fontSize = 14.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = if (canSubmit) palette.onInk else palette.textSecondary
                )
            }
        }
    }
}

private fun connectionStatusLabel(status: ConnectionStatus): String = when (status) {
    ConnectionStatus.ONLINE -> tr("在线")
    ConnectionStatus.BUSY -> tr("运行中")
    ConnectionStatus.ATTENTION -> tr("待审批")
    ConnectionStatus.OFFLINE -> tr("离线")
    ConnectionStatus.ERROR -> tr("异常")
}
