package com.qybaihe.botark.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.SyncedLiveRun
import com.qybaihe.botark.model.formatLiveRunElapsed
import com.qybaihe.botark.model.liveRunPhaseLabel
import com.qybaihe.botark.model.liveRunPhaseTone
import com.qybaihe.botark.model.sanitizeLiveRunSummary
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.ui.theme.brandColor
import com.qybaihe.botark.viewmodel.BotArkUiState
import kotlinx.coroutines.delay

/**
 * Live Runs overview card rendered at the top of the Chats and Rooms tabs when
 * the paired desktop reports active bot/room runs. Renders nothing when empty.
 */
@Composable
fun LiveRunsSection(
    state: BotArkUiState,
    onOpenBot: (String) -> Unit,
    onOpenRoom: (String) -> Unit,
    onStopRun: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val runs = state.liveRuns
    if (runs.isEmpty()) return
    val palette = ArkColors.current
    val cardShape = RoundedCornerShape(18.dp)
    var confirmStop by remember { mutableStateOf<SyncedLiveRun?>(null) }

    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1_000L)
        }
    }

    val botIds = remember(state.snapshot.bots) { state.snapshot.bots.mapTo(hashSetOf()) { it.id } }
    val roomIds = remember(state.snapshot.rooms) { state.snapshot.rooms.mapTo(hashSetOf()) { it.id } }
    val canStop = state.connectionState.isDesktopReachable

    Column(verticalArrangement = Arrangement.spacedBy(7.dp), modifier = modifier.fillMaxWidth()) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            modifier = Modifier.padding(horizontal = 2.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Bolt,
                contentDescription = null,
                tint = palette.accent,
                modifier = Modifier.size(13.dp)
            )
            Text(
                text = tr("实时运行"),
                fontSize = 11.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textSecondary
            )
            Text(
                text = runs.size.toString(),
                fontSize = 10.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textTertiary
            )
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .shadow(5.dp, cardShape, ambientColor = Color.Black.copy(alpha = 0.05f))
                .clip(cardShape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, cardShape)
        ) {
            runs.forEachIndexed { idx, run ->
                val targetId = if (run.isRoom) run.roomId else run.botId
                val jumpable = !targetId.isNullOrBlank() &&
                    (if (run.isRoom) targetId in roomIds else targetId in botIds)
                LiveRunRow(
                    run = run,
                    nowMs = nowMs,
                    stopping = run.runId in state.stoppingLiveRunIds,
                    canStop = canStop,
                    jumpable = jumpable,
                    onJump = {
                        if (targetId != null) {
                            if (run.isRoom) onOpenRoom(targetId) else onOpenBot(targetId)
                        }
                    },
                    onRequestStop = { confirmStop = run }
                )
                if (idx < runs.lastIndex) {
                    HorizontalDivider(
                        thickness = 0.6.dp,
                        color = palette.hairline,
                        modifier = Modifier.padding(start = 56.dp)
                    )
                }
            }
        }
    }

    confirmStop?.let { run ->
        AlertDialog(
            onDismissRequest = { confirmStop = null },
            title = { Text(tr("停止此运行？"), fontSize = 16.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                Text(
                    text = run.displayName,
                    fontSize = 13.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmStop = null
                    onStopRun(run.runId)
                }) { Text(tr("停止"), color = palette.rose) }
            },
            dismissButton = {
                TextButton(onClick = { confirmStop = null }) { Text(tr("取消")) }
            }
        )
    }
}

@Composable
private fun LiveRunRow(
    run: SyncedLiveRun,
    nowMs: Long,
    stopping: Boolean,
    canStop: Boolean,
    jumpable: Boolean,
    onJump: () -> Unit,
    onRequestStop: () -> Unit
) {
    val palette = ArkColors.current
    val summary = remember(run.lastSummary) { sanitizeLiveRunSummary(run.lastSummary) }
    val platform = run.platformId

    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .then(if (jumpable) Modifier.clickable(onClick = onJump) else Modifier)
            .padding(horizontal = 13.dp, vertical = 11.dp)
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(32.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(
                    if (platform != null) platform.brandColor().copy(alpha = 0.12f) else palette.subtleFill
                )
        ) {
            if (platform != null) {
                PlatformIcon(platform = platform, size = 19.dp)
            } else {
                Icon(
                    imageVector = Icons.Rounded.Groups,
                    contentDescription = null,
                    tint = palette.prismViolet,
                    modifier = Modifier.size(17.dp)
                )
            }
        }
        Spacer(Modifier.width(11.dp))
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(
                    text = run.displayName,
                    fontSize = 13.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                if (platform != null) {
                    PlatformBadgePill(platform)
                } else if (run.isRoom) {
                    Text(
                        text = tr("协作群"),
                        fontSize = 10.sp,
                        lineHeight = 13.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.prismViolet,
                        maxLines = 1,
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.prismViolet.copy(alpha = 0.10f))
                            .padding(horizontal = 6.5.dp, vertical = 2.5.dp)
                    )
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                LiveRunPhasePill(phase = run.phase)
                if (run.stuck) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.amber.copy(alpha = 0.16f))
                            .padding(horizontal = 6.5.dp, vertical = 2.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.WarningAmber,
                            contentDescription = null,
                            tint = palette.amber,
                            modifier = Modifier.size(10.dp)
                        )
                        Text(
                            text = tr("已卡住"),
                            fontSize = 10.sp,
                            lineHeight = 13.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.amber,
                            maxLines = 1
                        )
                    }
                }
                Text(
                    text = formatLiveRunElapsed(run.startedAt, nowMs),
                    fontSize = 10.5.sp,
                    fontFamily = ArkMonoFamily,
                    color = palette.textTertiary
                )
                if (!jumpable) {
                    Text(
                        text = tr("目标已移除"),
                        fontSize = 10.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textTertiary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            if (summary != null) {
                Text(
                    text = summary,
                    fontSize = 11.5.sp,
                    lineHeight = 15.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        Spacer(Modifier.width(8.dp))
        if (jumpable) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                contentDescription = null,
                tint = palette.textTertiary,
                modifier = Modifier.size(16.dp)
            )
            Spacer(Modifier.width(4.dp))
        }
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(30.dp)
                .clip(CircleShape)
                .background(if (canStop) palette.rose.copy(alpha = 0.12f) else palette.subtleFill)
                .clickable(enabled = canStop && !stopping, onClick = onRequestStop)
        ) {
            if (stopping) {
                CircularProgressIndicator(
                    strokeWidth = 1.8.dp,
                    color = palette.rose,
                    modifier = Modifier.size(14.dp)
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.Stop,
                    contentDescription = tr("停止"),
                    tint = if (canStop) palette.rose else palette.textTertiary,
                    modifier = Modifier.size(14.dp)
                )
            }
        }
    }
}

@Composable
private fun LiveRunPhasePill(phase: String) {
    val palette = ArkColors.current
    val color = when (liveRunPhaseTone(phase)) {
        "neutral" -> palette.textSecondary
        "online" -> palette.emerald
        "attention" -> palette.amber
        else -> palette.accent
    }
    Text(
        text = liveRunPhaseLabel(phase),
        fontSize = 10.sp,
        lineHeight = 13.sp,
        fontFamily = ArkSansFamily,
        fontWeight = FontWeight.SemiBold,
        color = color,
        maxLines = 1,
        modifier = Modifier
            .clip(CircleShape)
            .background(color.copy(alpha = 0.12f))
            .padding(horizontal = 6.5.dp, vertical = 2.dp)
    )
}
