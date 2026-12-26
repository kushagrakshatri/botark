package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Sensors
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedSurfaceGroup
import com.qybaihe.botark.model.SyncedSurfaceItem
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.components.PlatformIcon
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.ui.theme.LivingPulseDot
import com.qybaihe.botark.ui.theme.brandColor
import com.qybaihe.botark.viewmodel.BotArkUiState
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

private enum class HomeSurfaceSection(val apiSection: String, val labelZh: String) {
    HOME("home", "首页"),
    SCHEDULES("schedules", "定时"),
    FILES("files", "文件"),
    MEMORY("memory", "记忆")
}

@Composable
fun HomeScreen(
    state: BotArkUiState,
    onOpenBot: (String) -> Unit,
    onOpenScanner: () -> Unit,
    onOpenSync: () -> Unit,
    onReconnect: () -> Unit,
    onRefreshSurfaces: (String) -> Unit,
    onExecuteIdeaCard: (accountId: String, ideaCardId: String) -> Unit
) {
    val palette = ArkColors.current
    val uriHandler = LocalUriHandler.current
    var selectedSection by remember { mutableStateOf(HomeSurfaceSection.HOME) }

    LaunchedEffect(state.pairedDesktop?.deviceId, state.connectionState) {
        if (state.pairedDesktop != null && state.connectionState.isDesktopReachable) {
            onRefreshSurfaces("all")
        }
    }

    val surfaces = state.surfaces
    val activeGroups = remember(surfaces, selectedSection) {
        when (selectedSection) {
            HomeSurfaceSection.HOME -> surfaces?.home.orEmpty()
            HomeSurfaceSection.SCHEDULES -> surfaces?.schedules.orEmpty()
            HomeSurfaceSection.FILES -> surfaces?.files.orEmpty()
            HomeSurfaceSection.MEMORY -> surfaces?.memory.orEmpty()
        }
    }

    Box(modifier = Modifier.fillMaxSize().background(palette.canvas)) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(210.dp)
                .background(
                    Brush.linearGradient(
                        listOf(
                            palette.prismTeal.copy(alpha = 0.06f),
                            palette.prismBlue.copy(alpha = 0.03f),
                            Color.Transparent
                        )
                    )
                )
        )

        Column(modifier = Modifier.fillMaxSize()) {
            // Header
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 10.dp)
            ) {
                Text(
                    text = tr("首页"),
                    fontSize = 21.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Bold,
                    color = palette.textPrimary
                )
                Spacer(Modifier.width(10.dp))
                HomeConnectionPill(
                    state = state,
                    onReconnect = onReconnect,
                    onOpenScanner = onOpenScanner
                )
                Spacer(Modifier.weight(1f))
                if (state.pairedDesktop != null) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(palette.surface)
                            .border(0.8.dp, palette.hairline, CircleShape)
                            .clickable(enabled = !state.surfacesLoading) {
                                onRefreshSurfaces("all")
                            }
                    ) {
                        if (state.surfacesLoading) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(15.dp),
                                strokeWidth = 2.dp,
                                color = palette.accent
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = tr("刷新"),
                                tint = palette.textPrimary,
                                modifier = Modifier.size(17.dp)
                            )
                        }
                    }
                }
            }

            if (state.pairedDesktop == null) {
                HomeUnpairedState(
                    onOpenScanner = onOpenScanner,
                    onOpenSync = onOpenSync
                )
            } else {
                // 4-tab pill bar
                Row(
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 18.dp, vertical = 4.dp)
                ) {
                    HomeSurfaceSection.entries.forEach { section ->
                        val active = section == selectedSection
                        val count = when (section) {
                            HomeSurfaceSection.HOME -> surfaces?.home.orEmpty().sumOf { it.items.size }
                            HomeSurfaceSection.SCHEDULES -> surfaces?.schedules.orEmpty().sumOf { it.items.size }
                            HomeSurfaceSection.FILES -> surfaces?.files.orEmpty().sumOf { it.items.size }
                            HomeSurfaceSection.MEMORY -> surfaces?.memory.orEmpty().sumOf { it.items.size }
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(if (active) palette.ink else palette.surface)
                                .border(0.8.dp, if (active) Color.Transparent else palette.hairline, CircleShape)
                                .clickable { selectedSection = section }
                                .padding(horizontal = 13.dp, vertical = 7.dp)
                        ) {
                            Text(
                                text = tr(section.labelZh),
                                fontSize = 12.5.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                color = if (active) palette.onInk else palette.textPrimary
                            )
                            if (count > 0) {
                                Text(
                                    text = count.toString(),
                                    fontSize = 10.sp,
                                    fontFamily = ArkMonoFamily,
                                    color = if (active) palette.onInk.copy(alpha = 0.72f) else palette.textTertiary
                                )
                            }
                        }
                    }
                }

                Spacer(Modifier.height(6.dp))

                state.surfacesError?.takeIf { it.isNotBlank() }?.let { err ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 18.dp, vertical = 4.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(palette.rose.copy(alpha = 0.09f))
                            .border(0.8.dp, palette.rose.copy(alpha = 0.25f), RoundedCornerShape(14.dp))
                            .padding(horizontal = 12.dp, vertical = 9.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ErrorOutline,
                            contentDescription = null,
                            tint = palette.rose,
                            modifier = Modifier.size(16.dp)
                        )
                        Text(
                            text = err,
                            fontSize = 12.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textPrimary,
                            modifier = Modifier.weight(1f)
                        )
                        Text(
                            text = tr("重试"),
                            fontSize = 11.5.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.rose,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.surface)
                                .clickable { onRefreshSurfaces("all") }
                                .padding(horizontal = 9.dp, vertical = 4.dp)
                        )
                    }
                }

                if (state.surfacesLoading && surfaces == null) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier.fillMaxSize().padding(bottom = 88.dp)
                    ) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(24.dp),
                                strokeWidth = 2.4.dp,
                                color = palette.accent
                            )
                            Text(
                                text = tr("正在同步首页内容…"),
                                fontSize = 12.5.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textSecondary
                            )
                        }
                    }
                } else if (activeGroups.isEmpty()) {
                    HomeEmptySectionState(
                        section = selectedSection,
                        onRefresh = { onRefreshSurfaces("all") }
                    )
                } else {
                    LazyColumn(
                        contentPadding = PaddingValues(
                            start = 18.dp,
                            end = 18.dp,
                            top = 4.dp,
                            bottom = 96.dp
                        ),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                        modifier = Modifier.fillMaxSize()
                    ) {
                        items(
                            items = activeGroups,
                            key = { "${it.key}:${it.accountId.orEmpty()}:${it.botId.orEmpty()}" }
                        ) { group ->
                            SurfaceGroupCard(
                                group = group,
                                executingIdeaCardId = state.executingIdeaCardId,
                                onExecuteIdeaCard = onExecuteIdeaCard,
                                onOpenBot = onOpenBot,
                                onOpenUrl = { url -> runCatching { uriHandler.openUri(url) } }
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HomeConnectionPill(
    state: BotArkUiState,
    onReconnect: () -> Unit,
    onOpenScanner: () -> Unit
) {
    val palette = ArkColors.current
    val dotColor = when (state.connectionState) {
        is BridgeConnectionState.Connected -> palette.emerald
        is BridgeConnectionState.Connecting, is BridgeConnectionState.Syncing -> palette.amber
        else -> palette.textTertiary
    }
    val label = when (val cs = state.connectionState) {
        is BridgeConnectionState.Connected -> cs.hostName
        is BridgeConnectionState.Syncing -> tr("${cs.hostName} · 同步中")
        is BridgeConnectionState.Connecting -> tr("连接中")
        is BridgeConnectionState.Offline -> tr("${cs.hostName} 离线")
        is BridgeConnectionState.Unpaired -> tr("未配对")
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, CircleShape)
            .clickable {
                if (state.pairedDesktop != null && !state.connectionState.isBridgeConnected) {
                    onReconnect()
                } else if (state.pairedDesktop == null) {
                    onOpenScanner()
                }
            }
            .padding(start = 6.dp, end = 9.dp, top = 4.dp, bottom = 4.dp)
    ) {
        LivingPulseDot(
            color = dotColor,
            size = 6.dp,
            animated = state.connectionState.isDesktopReachable
        )
        Text(
            text = label,
            fontSize = 11.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.Medium,
            color = palette.textSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
private fun HomeUnpairedState(
    onOpenScanner: () -> Unit,
    onOpenSync: () -> Unit
) {
    val palette = ArkColors.current
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 32.dp)
            .padding(bottom = 96.dp)
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(72.dp)
                .clip(CircleShape)
                .background(palette.prismTeal.copy(alpha = 0.10f))
        ) {
            Icon(
                imageVector = Icons.Rounded.AutoAwesome,
                contentDescription = null,
                tint = palette.accent,
                modifier = Modifier.size(30.dp)
            )
        }
        Spacer(Modifier.height(14.dp))
        Text(
            text = tr("配对电脑端以查看统一首页"),
            fontSize = 18.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.Bold,
            color = palette.textPrimary
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = tr("扫描电脑端 BotArk 配对码后，即可在此浏览 Hark 首页与项目、Muse 灵感卡片与目标、定时任务、文件与记忆。"),
            fontSize = 13.sp,
            lineHeight = 19.sp,
            fontFamily = ArkSansFamily,
            color = palette.textSecondary
        )
        Spacer(Modifier.height(18.dp))
        Row(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.ink)
                    .clickable(onClick = onOpenScanner)
                    .padding(horizontal = 18.dp, vertical = 10.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.QrCodeScanner,
                    contentDescription = null,
                    tint = palette.onInk,
                    modifier = Modifier.size(15.dp)
                )
                Text(
                    text = tr("扫码配对"),
                    fontSize = 13.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.onInk
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, CircleShape)
                    .clickable(onClick = onOpenSync)
                    .padding(horizontal = 16.dp, vertical = 10.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.Sensors,
                    contentDescription = null,
                    tint = palette.textPrimary,
                    modifier = Modifier.size(15.dp)
                )
                Text(
                    text = tr("同步设置"),
                    fontSize = 13.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textPrimary
                )
            }
        }
    }
}

@Composable
private fun HomeEmptySectionState(
    section: HomeSurfaceSection,
    onRefresh: () -> Unit
) {
    val palette = ArkColors.current
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 32.dp)
            .padding(bottom = 96.dp)
    ) {
        Text(
            text = tr("暂无内容"),
            fontSize = 16.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textPrimary
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = when (section) {
                HomeSurfaceSection.HOME -> tr("当前未检测到 Hark 或 Muse 首页卡片，连接账号后将自动显示。")
                HomeSurfaceSection.SCHEDULES -> tr("当前暂无 BotArk、Hark 或 Muse 定时任务。")
                HomeSurfaceSection.FILES -> tr("当前暂无产出物、Hark 资料库或 Muse 文件。")
                HomeSurfaceSection.MEMORY -> tr("当前暂无 Muse 记忆、技能或连接器记录。")
            },
            fontSize = 12.5.sp,
            lineHeight = 18.sp,
            fontFamily = ArkSansFamily,
            color = palette.textSecondary
        )
        Spacer(Modifier.height(14.dp))
        Row(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .clip(CircleShape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, CircleShape)
                .clickable(onClick = onRefresh)
                .padding(horizontal = 16.dp, vertical = 8.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Refresh,
                contentDescription = null,
                tint = palette.textPrimary,
                modifier = Modifier.size(14.dp)
            )
            Text(
                text = tr("刷新"),
                fontSize = 12.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.Medium,
                color = palette.textPrimary
            )
        }
    }
}

@Composable
private fun SurfaceGroupCard(
    group: SyncedSurfaceGroup,
    executingIdeaCardId: String?,
    onExecuteIdeaCard: (accountId: String, ideaCardId: String) -> Unit,
    onOpenBot: (String) -> Unit,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(18.dp)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .shadow(5.dp, shape, ambientColor = Color.Black.copy(alpha = 0.05f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
    ) {
        // Card Header
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 12.dp)
        ) {
            SurfaceProviderBadge(provider = group.provider)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = group.title.ifBlank { group.key },
                    fontSize = 14.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                group.botName?.trim()?.takeIf { it.isNotEmpty() }?.let { botName ->
                    Text(
                        text = botName,
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            if (group.status == "ok" && group.items.isNotEmpty()) {
                Text(
                    text = group.items.size.toString(),
                    fontSize = 10.5.sp,
                    fontFamily = ArkMonoFamily,
                    color = palette.textTertiary,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.subtleFill)
                        .padding(horizontal = 7.dp, vertical = 2.dp)
                )
            }
        }

        if (group.status != "ok") {
            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
            val isError = group.status == "error"
            val hint = group.error?.trim()?.takeIf { it.isNotEmpty() }?.let { tr(it) }
                ?: if (isError) tr("加载失败") else tr("未连接此平台账号")
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .background((if (isError) palette.rose else palette.amber).copy(alpha = 0.06f))
                    .padding(horizontal = 14.dp, vertical = 10.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.ErrorOutline,
                    contentDescription = null,
                    tint = if (isError) palette.rose else palette.amber,
                    modifier = Modifier.size(14.dp)
                )
                Text(
                    text = hint,
                    fontSize = 12.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary
                )
            }
        } else if (group.items.isEmpty()) {
            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
            Text(
                text = tr("暂无内容"),
                fontSize = 12.sp,
                fontFamily = ArkSansFamily,
                color = palette.textTertiary,
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp)
            )
        } else {
            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
            group.items.forEachIndexed { index, item ->
                SurfaceItemRow(
                    item = item,
                    groupAccountId = group.accountId,
                    groupBotId = group.botId,
                    executingIdeaCardId = executingIdeaCardId,
                    onExecuteIdeaCard = onExecuteIdeaCard,
                    onOpenBot = onOpenBot,
                    onOpenUrl = onOpenUrl
                )
                if (index < group.items.lastIndex) {
                    HorizontalDivider(
                        thickness = 0.6.dp,
                        color = palette.hairline,
                        modifier = Modifier.padding(horizontal = 14.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun SurfaceProviderBadge(provider: String) {
    val palette = ArkColors.current
    val (label, color, platform) = when (provider.lowercase()) {
        "hark" -> Triple("Hark", PlatformId.HARK.brandColor(), PlatformId.HARK)
        "muse" -> Triple("Muse", PlatformId.META_MUSE.brandColor(), PlatformId.META_MUSE)
        else -> Triple("BotArk", palette.accent, null)
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(color.copy(alpha = 0.11f))
            .padding(horizontal = 7.dp, vertical = 3.dp)
    ) {
        if (platform != null) {
            PlatformIcon(platform = platform, size = 12.dp)
        }
        Text(
            text = label,
            fontSize = 10.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = color
        )
    }
}

@Composable
private fun SurfaceItemRow(
    item: SyncedSurfaceItem,
    groupAccountId: String?,
    groupBotId: String?,
    executingIdeaCardId: String?,
    onExecuteIdeaCard: (accountId: String, ideaCardId: String) -> Unit,
    onOpenBot: (String) -> Unit,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    val resolvedBotId = item.botId?.takeIf { it.isNotBlank() } ?: groupBotId?.takeIf { it.isNotBlank() }
    val resolvedAccountId = item.accountId?.takeIf { it.isNotBlank() } ?: groupAccountId?.takeIf { it.isNotBlank() }
    val resolvedUrl = item.url?.trim()?.takeIf {
        it.startsWith("https://", ignoreCase = true) || it.startsWith("http://", ignoreCase = true)
    }

    val isExecuteAction = item.actionKind == "execute_idea_card" && resolvedAccountId != null && item.id.isNotBlank()
    val isOpenBotAction = item.actionKind == "open_bot" && resolvedBotId != null
    val isOpenUrlAction = item.actionKind == "open_url" && resolvedUrl != null
    val isExecutingThis = executingIdeaCardId == item.id

    val rowClickable = when {
        isOpenBotAction -> Modifier.clickable { onOpenBot(resolvedBotId!!) }
        isOpenUrlAction -> Modifier.clickable { onOpenUrl(resolvedUrl!!) }
        else -> Modifier
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier
            .fillMaxWidth()
            .then(rowClickable)
            .padding(horizontal = 14.dp, vertical = 11.dp)
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(
                    text = item.title.ifBlank { item.id },
                    fontSize = 13.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textPrimary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                item.badge?.trim()?.takeIf { it.isNotEmpty() }?.let { badge ->
                    Text(
                        text = badge,
                        fontSize = 9.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.accent,
                        maxLines = 1,
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.accent.copy(alpha = 0.10f))
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    )
                }
                item.status?.trim()?.takeIf { it.isNotEmpty() }?.let { status ->
                    val toneColor = when (status.lowercase()) {
                        "active", "enabled", "connected", "online", "running", "done", "completed" -> palette.emerald
                        "paused", "pending", "scheduled", "waiting" -> palette.amber
                        "error", "failed", "disconnected" -> palette.rose
                        else -> palette.textSecondary
                    }
                    Text(
                        text = status,
                        fontSize = 9.5.sp,
                        fontFamily = ArkMonoFamily,
                        color = toneColor,
                        maxLines = 1,
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(toneColor.copy(alpha = 0.11f))
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    )
                }
            }

            item.subtitle?.trim()?.takeIf { it.isNotEmpty() }?.let { subtitle ->
                Text(
                    text = subtitle,
                    fontSize = 11.5.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }

            item.body?.trim()?.takeIf { it.isNotEmpty() }?.let { body ->
                Text(
                    text = body,
                    fontSize = 12.sp,
                    lineHeight = 16.5.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis
                )
            }

            val updatedAt = item.updatedAt
            if (updatedAt != null && updatedAt > 0L) {
                Text(
                    text = formatSurfaceTimestamp(updatedAt),
                    fontSize = 10.sp,
                    fontFamily = ArkMonoFamily,
                    color = palette.textTertiary
                )
            }
        }

        when {
            isExecuteAction -> {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (isExecutingThis) palette.subtleFill else palette.ink)
                        .clickable(enabled = executingIdeaCardId == null) {
                            onExecuteIdeaCard(resolvedAccountId!!, item.id)
                        }
                        .padding(horizontal = 10.dp, vertical = 6.dp)
                ) {
                    if (isExecutingThis) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(12.dp),
                            strokeWidth = 1.8.dp,
                            color = palette.accent
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Rounded.PlayArrow,
                            contentDescription = null,
                            tint = palette.onInk,
                            modifier = Modifier.size(13.dp)
                        )
                        Text(
                            text = tr("执行"),
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.onInk
                        )
                    }
                }
            }
            isOpenBotAction -> {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = tr("打开对话"),
                    tint = palette.textTertiary,
                    modifier = Modifier.size(18.dp)
                )
            }
            isOpenUrlAction -> {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                    contentDescription = tr("在外部浏览器打开"),
                    tint = palette.accent,
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }
}

private fun formatSurfaceTimestamp(ms: Long): String {
    val date = Date(ms)
    val nowCal = Calendar.getInstance()
    val cal = Calendar.getInstance().apply { time = date }
    val sameDay = nowCal.get(Calendar.YEAR) == cal.get(Calendar.YEAR) &&
        nowCal.get(Calendar.DAY_OF_YEAR) == cal.get(Calendar.DAY_OF_YEAR)
    val pattern = if (sameDay) "HH:mm" else "MM/dd HH:mm"
    return SimpleDateFormat(pattern, Locale.getDefault()).format(date)
}
