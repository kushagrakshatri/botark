package com.qybaihe.botark.ui.screens

import android.content.Context
import android.graphics.Color as AndroidColor
import android.view.MotionEvent
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Flag
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.NotificationsActive
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Sensors
import androidx.compose.material.icons.rounded.Slideshow
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedSurfaceAction
import com.qybaihe.botark.model.SyncedSurfaceGroup
import com.qybaihe.botark.model.SyncedSurfaceItem
import com.qybaihe.botark.model.isSafeExternalUrl
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.components.MarkdownMessageBody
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

private data class ResolvedSurfaceEntry(
    val item: SyncedSurfaceItem,
    val group: SyncedSurfaceGroup
) {
    val accountId: String?
        get() = item.accountId?.takeIf { it.isNotBlank() } ?: group.accountId?.takeIf { it.isNotBlank() }
    val botId: String?
        get() = item.botId?.takeIf { it.isNotBlank() } ?: group.botId?.takeIf { it.isNotBlank() }
}

private const val DEFAULT_VISIBLE_GOALS_PROJECTS = 5

@Composable
fun HomeScreen(
    state: BotArkUiState,
    onOpenBot: (String) -> Unit,
    onOpenApprovals: () -> Unit = {},
    onOpenLiveRuns: () -> Unit = {},
    onOpenScanner: () -> Unit,
    onOpenSync: () -> Unit,
    onReconnect: () -> Unit,
    onRefreshSurfaces: (String) -> Unit,
    onExecuteIdeaCard: (accountId: String, ideaCardId: String) -> Unit,
    onHarkCardAction: (accountId: String, botId: String?, cardId: String, kind: String, prompt: String?) -> Unit = { _, _, _, _, _ -> },
    onPreviewArtifact: (item: SyncedSurfaceItem, fallbackAccountId: String?) -> Unit = { _, _ -> }
) {
    val palette = ArkColors.current
    val uriHandler = LocalUriHandler.current
    val openExternalUrl: (String) -> Unit = remember(uriHandler) {
        { url ->
            val trimmed = url.trim()
            if (isSafeExternalUrl(trimmed) || trimmed.startsWith("mailto:", ignoreCase = true)) {
                runCatching { uriHandler.openUri(trimmed) }
            }
        }
    }
    var selectedSection by remember { mutableStateOf(HomeSurfaceSection.HOME) }
    var expandGoalsProjects by remember { mutableStateOf(false) }

    LaunchedEffect(state.pairedDesktop?.deviceId, state.connectionState) {
        if (state.pairedDesktop != null && state.connectionState.isDesktopReachable) {
            onRefreshSurfaces("all")
        }
    }

    val surfaces = state.surfaces
    val homeGroups = surfaces?.home.orEmpty()
    val scheduleGroups = surfaces?.schedules.orEmpty()
    val fileGroups = surfaces?.files.orEmpty()
    val memoryGroups = surfaces?.memory.orEmpty()

    val visibleHomeEntries = remember(homeGroups) {
        homeGroups
            .filter { it.status == "ok" && it.items.isNotEmpty() }
            .flatMap { group -> group.items.map { item -> ResolvedSurfaceEntry(item, group) } }
    }
    val harkWidgets = remember(visibleHomeEntries) {
        visibleHomeEntries.filter { it.item.cardKind == "widget" }
    }
    val suggestions = remember(visibleHomeEntries) {
        visibleHomeEntries.filter {
            it.item.cardKind == "suggestion" || it.item.actionKind == "execute_idea_card"
        }
    }
    val goalsAndProjects = remember(visibleHomeEntries) {
        visibleHomeEntries.filter {
            it.item.cardKind == "goal" || it.item.cardKind == "project"
        }
    }
    val otherHomeEntries = remember(visibleHomeEntries, harkWidgets, suggestions, goalsAndProjects) {
        val categorized = buildSet {
            harkWidgets.forEach { add(it) }
            suggestions.forEach { add(it) }
            goalsAndProjects.forEach { add(it) }
        }
        visibleHomeEntries.filterNot { it in categorized }
    }
    val fileEntries = remember(fileGroups) {
        fileGroups
            .filter { it.status == "ok" && it.items.isNotEmpty() }
            .flatMap { group -> group.items.map { item -> ResolvedSurfaceEntry(item, group) } }
    }
    val visibleScheduleGroups = remember(scheduleGroups) {
        val populated = scheduleGroups.filter { it.status == "ok" && it.items.isNotEmpty() }
        if (populated.isNotEmpty()) populated else scheduleGroups.filter { it.status == "error" }
    }
    val visibleMemoryGroups = remember(memoryGroups) {
        val populated = memoryGroups.filter { it.status == "ok" && it.items.isNotEmpty() }
        if (populated.isNotEmpty()) populated else memoryGroups.filter { it.status == "error" }
    }

    val hasActionStrip = state.inboxBadgeCount > 0 || state.liveRuns.isNotEmpty()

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
                            HomeSurfaceSection.HOME -> visibleHomeEntries.size
                            HomeSurfaceSection.SCHEDULES -> scheduleGroups.sumOf { it.items.size }
                            HomeSurfaceSection.FILES -> fileEntries.size
                            HomeSurfaceSection.MEMORY -> memoryGroups.sumOf { it.items.size }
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

                if (state.surfacesLoading && surfaces == null && !hasActionStrip) {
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
                } else {
                    when (selectedSection) {
                        HomeSurfaceSection.HOME -> {
                            val hasHomeContent = hasActionStrip || visibleHomeEntries.isNotEmpty()
                            if (!hasHomeContent) {
                                HomeEmptySectionState(
                                    section = HomeSurfaceSection.HOME,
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
                                    verticalArrangement = Arrangement.spacedBy(14.dp),
                                    modifier = Modifier.fillMaxSize()
                                ) {
                                    // 1. Top Action Strip (Needs You + Active Live Runs)
                                    if (hasActionStrip) {
                                        item(key = "home_action_strip") {
                                            HomeTopActionStrip(
                                                pendingInboxCount = state.inboxBadgeCount,
                                                liveRunCount = state.liveRuns.size,
                                                onOpenApprovals = onOpenApprovals,
                                                onOpenLiveRuns = onOpenLiveRuns
                                            )
                                        }
                                    }

                                    // 2. Hark Live Widgets (front and center!)
                                    if (harkWidgets.isNotEmpty()) {
                                        item(key = "sec_widgets_hdr") {
                                            HomeSectionHeading(
                                                title = tr("Hark 实时卡片"),
                                                count = harkWidgets.size
                                            )
                                        }
                                        items(
                                            items = harkWidgets,
                                            key = { "widget:${it.accountId.orEmpty()}:${it.item.id}" }
                                        ) { entry ->
                                            HarkLiveWidgetCard(
                                                entry = entry,
                                                busy = state.busyHarkCardId == entry.item.id,
                                                anyBusy = state.busyHarkCardId != null,
                                                onAction = { kind, prompt ->
                                                    val accId = entry.accountId ?: return@HarkLiveWidgetCard
                                                    onHarkCardAction(accId, entry.botId, entry.item.id, kind, prompt)
                                                },
                                                onOpenUrl = openExternalUrl,
                                                onOpenBot = onOpenBot
                                            )
                                        }
                                    }

                                    // 3. Actionable Suggestions (Hark suggestions + Muse Idea Cards)
                                    if (suggestions.isNotEmpty()) {
                                        item(key = "sec_suggestions_hdr") {
                                            HomeSectionHeading(
                                                title = tr("建议与灵感"),
                                                count = suggestions.size
                                            )
                                        }
                                        items(
                                            items = suggestions,
                                            key = { "sugg:${it.item.provider}:${it.accountId.orEmpty()}:${it.item.id}" }
                                        ) { entry ->
                                            ActionableSuggestionCard(
                                                entry = entry,
                                                executingIdeaCardId = state.executingIdeaCardId,
                                                busyHarkCardId = state.busyHarkCardId,
                                                onExecuteIdeaCard = onExecuteIdeaCard,
                                                onHarkCardAction = onHarkCardAction,
                                                onOpenBot = onOpenBot,
                                                onOpenUrl = openExternalUrl
                                            )
                                        }
                                    }

                                    // 4. Active Goals & Projects (Muse Goals + Clean Hark Projects, capped at 5 with Show All toggle)
                                    if (goalsAndProjects.isNotEmpty()) {
                                        item(key = "sec_goals_projects") {
                                            GoalsAndProjectsSection(
                                                entries = goalsAndProjects,
                                                expanded = expandGoalsProjects,
                                                onToggleExpand = { expandGoalsProjects = !expandGoalsProjects },
                                                onOpenBot = onOpenBot,
                                                onOpenUrl = openExternalUrl
                                            )
                                        }
                                    }

                                    // 5. Fallback for any uncategorized home items (backwards compatibility)
                                    if (otherHomeEntries.isNotEmpty()) {
                                        item(key = "sec_other_home") {
                                            CompactEntriesCard(
                                                entries = otherHomeEntries,
                                                onOpenBot = onOpenBot,
                                                onOpenUrl = openExternalUrl,
                                                onPreviewArtifact = onPreviewArtifact
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        HomeSurfaceSection.FILES -> {
                            if (fileEntries.isEmpty()) {
                                HomeEmptySectionState(
                                    section = HomeSurfaceSection.FILES,
                                    onRefresh = { onRefreshSurfaces("files") }
                                )
                            } else {
                                LazyColumn(
                                    contentPadding = PaddingValues(
                                        start = 18.dp,
                                        end = 18.dp,
                                        top = 4.dp,
                                        bottom = 96.dp
                                    ),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                    modifier = Modifier.fillMaxSize()
                                ) {
                                    items(
                                        items = fileEntries,
                                        key = { "file:${it.group.key}:${it.item.id}" }
                                    ) { entry ->
                                        ArtifactFileCard(
                                            entry = entry,
                                            onClick = { onPreviewArtifact(entry.item, entry.accountId) }
                                        )
                                    }
                                }
                            }
                        }

                        HomeSurfaceSection.SCHEDULES -> {
                            if (visibleScheduleGroups.isEmpty()) {
                                HomeEmptySectionState(
                                    section = HomeSurfaceSection.SCHEDULES,
                                    onRefresh = { onRefreshSurfaces("schedules") }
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
                                        items = visibleScheduleGroups,
                                        key = { "${it.key}:${it.accountId.orEmpty()}:${it.botId.orEmpty()}" }
                                    ) { group ->
                                        SurfaceGroupCard(
                                            group = group,
                                            executingIdeaCardId = state.executingIdeaCardId,
                                            onExecuteIdeaCard = onExecuteIdeaCard,
                                            onOpenBot = onOpenBot,
                                            onOpenUrl = openExternalUrl,
                                            onPreviewArtifact = onPreviewArtifact
                                        )
                                    }
                                }
                            }
                        }

                        HomeSurfaceSection.MEMORY -> {
                            if (visibleMemoryGroups.isEmpty()) {
                                HomeEmptySectionState(
                                    section = HomeSurfaceSection.MEMORY,
                                    onRefresh = { onRefreshSurfaces("memory") }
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
                                        items = visibleMemoryGroups,
                                        key = { "${it.key}:${it.accountId.orEmpty()}:${it.botId.orEmpty()}" }
                                    ) { group ->
                                        SurfaceGroupCard(
                                            group = group,
                                            executingIdeaCardId = state.executingIdeaCardId,
                                            onExecuteIdeaCard = onExecuteIdeaCard,
                                            onOpenBot = onOpenBot,
                                            onOpenUrl = openExternalUrl,
                                            onPreviewArtifact = onPreviewArtifact
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HomeTopActionStrip(
    pendingInboxCount: Int,
    liveRunCount: Int,
    onOpenApprovals: () -> Unit,
    onOpenLiveRuns: () -> Unit
) {
    val palette = ArkColors.current
    Row(
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier.fillMaxWidth()
    ) {
        if (pendingInboxCount > 0) {
            val shape = RoundedCornerShape(16.dp)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(9.dp),
                modifier = Modifier
                    .weight(1f)
                    .shadow(4.dp, shape, ambientColor = palette.amber.copy(alpha = 0.14f))
                    .clip(shape)
                    .background(palette.surface)
                    .border(0.9.dp, palette.amber.copy(alpha = 0.42f), shape)
                    .clickable(onClick = onOpenApprovals)
                    .padding(horizontal = 12.dp, vertical = 11.dp)
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(30.dp)
                        .clip(CircleShape)
                        .background(palette.amber.copy(alpha = 0.14f))
                ) {
                    Icon(
                        imageVector = Icons.Rounded.NotificationsActive,
                        contentDescription = null,
                        tint = palette.amber,
                        modifier = Modifier.size(16.dp)
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = tr("待你处理"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = tr("$pendingInboxCount 项待确认"),
                        fontSize = 13.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = null,
                    tint = palette.amber,
                    modifier = Modifier.size(16.dp)
                )
            }
        }

        if (liveRunCount > 0) {
            val shape = RoundedCornerShape(16.dp)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(9.dp),
                modifier = Modifier
                    .weight(1f)
                    .shadow(4.dp, shape, ambientColor = palette.accent.copy(alpha = 0.14f))
                    .clip(shape)
                    .background(palette.surface)
                    .border(0.9.dp, palette.accent.copy(alpha = 0.36f), shape)
                    .clickable(onClick = onOpenLiveRuns)
                    .padding(horizontal = 12.dp, vertical = 11.dp)
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(30.dp)
                        .clip(CircleShape)
                        .background(palette.accent.copy(alpha = 0.12f))
                ) {
                    LivingPulseDot(color = palette.accent, size = 7.dp, animated = true)
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = tr("实时运行"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = tr("$liveRunCount 个运行中"),
                        fontSize = 13.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = null,
                    tint = palette.accent,
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }
}

@Composable
private fun HomeSectionHeading(title: String, count: Int) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 2.dp, start = 2.dp, end = 2.dp)
    ) {
        Text(
            text = title,
            fontSize = 13.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textSecondary
        )
        Text(
            text = count.toString(),
            fontSize = 10.sp,
            fontFamily = ArkMonoFamily,
            color = palette.textTertiary,
            modifier = Modifier
                .clip(CircleShape)
                .background(palette.subtleFill)
                .padding(horizontal = 6.5.dp, vertical = 1.5.dp)
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HarkLiveWidgetCard(
    entry: ResolvedSurfaceEntry,
    busy: Boolean,
    anyBusy: Boolean,
    onAction: (kind: String, prompt: String?) -> Unit,
    onOpenUrl: (String) -> Unit,
    onOpenBot: (String) -> Unit
) {
    val palette = ArkColors.current
    val item = entry.item
    val isDark = palette.canvas.luminance() < 0.5f
    val shape = RoundedCornerShape(18.dp)
    val canRunCardActions = entry.accountId != null && item.id.isNotBlank()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .shadow(6.dp, shape, ambientColor = Color.Black.copy(alpha = 0.06f))
            .clip(shape)
            .background(palette.surface)
            .border(0.85.dp, palette.hairline, shape)
    ) {
        // Crisp widget header
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 14.dp, end = 10.dp, top = 12.dp, bottom = 9.dp)
        ) {
            PlatformIcon(platform = PlatformId.HARK, size = 16.dp)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = item.title.ifBlank { item.id },
                    fontSize = 14.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                val metaLine = listOfNotNull(
                    item.badge?.trim()?.takeIf { it.isNotEmpty() },
                    item.subtitle?.trim()?.takeIf { it.isNotEmpty() && it != item.title }
                ).joinToString(" · ")
                if (metaLine.isNotEmpty()) {
                    Text(
                        text = metaLine,
                        fontSize = 10.5.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }

            if (busy) {
                CircularProgressIndicator(
                    modifier = Modifier.size(15.dp),
                    strokeWidth = 1.8.dp,
                    color = palette.accent
                )
            } else if (canRunCardActions && item.refreshable) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(28.dp)
                        .clip(CircleShape)
                        .background(palette.subtleFill)
                        .clickable(enabled = !anyBusy) { onAction("refresh", null) }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = tr("刷新"),
                        tint = palette.textSecondary,
                        modifier = Modifier.size(14.dp)
                    )
                }
            }

            if (canRunCardActions) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(28.dp)
                        .clip(CircleShape)
                        .clickable(enabled = !anyBusy) { onAction("dismiss", null) }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("忽略"),
                        tint = palette.textTertiary,
                        modifier = Modifier.size(14.dp)
                    )
                }
            }
        }

        // Sandboxed HTML widget body OR crisp Markdown fallback
        val widgetHtml = item.widgetHtml?.trim()?.takeIf { it.isNotEmpty() }
        if (widgetHtml != null) {
            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
            HarkSandboxedWidgetWebView(
                cardId = item.id,
                html = widgetHtml,
                isDark = isDark,
                onOpenUrl = onOpenUrl
            )
        } else {
            val fallbackBody = item.body?.trim()?.takeIf { it.isNotEmpty() }
                ?: item.subtitle?.trim()?.takeIf { it.isNotEmpty() }
            if (fallbackBody != null) {
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .then(
                            if (entry.botId != null) Modifier.clickable { onOpenBot(entry.botId!!) } else Modifier
                        )
                        .padding(horizontal = 14.dp, vertical = 11.dp)
                ) {
                    MarkdownMessageBody(
                        raw = fallbackBody,
                        textColor = palette.textPrimary,
                        onOpenUrl = onOpenUrl
                    )
                }
            }
        }

        // Interactive action pills at bottom of widget card
        if (item.actions.isNotEmpty()) {
            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 10.dp)
            ) {
                item.actions.forEachIndexed { idx, action ->
                    HarkWidgetActionPill(
                        action = action,
                        primary = idx == 0 && action.type == "prompt",
                        enabled = !anyBusy && (action.type == "open_url" || canRunCardActions),
                        onClick = {
                            when (action.type) {
                                "open_url" -> action.url?.let(onOpenUrl)
                                else -> {
                                    val prompt = action.prompt?.trim()?.takeIf { it.isNotEmpty() } ?: action.label
                                    onAction("prompt", prompt)
                                }
                            }
                        }
                    )
                }
            }
        }
    }
}

@Composable
private fun HarkWidgetActionPill(
    action: SyncedSurfaceAction,
    primary: Boolean,
    enabled: Boolean,
    onClick: () -> Unit
) {
    val palette = ArkColors.current
    val isUrl = action.type == "open_url"
    val bg = when {
        primary -> palette.ink
        isUrl -> palette.accent.copy(alpha = 0.10f)
        else -> palette.subtleFill
    }
    val fg = when {
        primary -> palette.onInk
        isUrl -> palette.accent
        else -> palette.textPrimary
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(bg)
            .border(
                0.7.dp,
                if (primary) Color.Transparent else if (isUrl) palette.accent.copy(alpha = 0.25f) else palette.hairline,
                CircleShape
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.5.dp)
    ) {
        Text(
            text = action.label,
            fontSize = 11.5.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        if (isUrl) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                contentDescription = null,
                tint = fg,
                modifier = Modifier.size(11.5.dp)
            )
        }
    }
}

/**
 * Sandboxed, non-scroll-trapping WebView used exclusively for Hark HTML widgets.
 * `javaScriptEnabled = false`, `allowFileAccess = false`, height bounded to 120..260dp.
 */
private class NonScrollingWidgetWebView(context: Context) : WebView(context) {
    override fun scrollTo(x: Int, y: Int) {
        super.scrollTo(0, 0)
    }

    override fun overScrollBy(
        deltaX: Int,
        deltaY: Int,
        scrollX: Int,
        scrollY: Int,
        scrollRangeX: Int,
        scrollRangeY: Int,
        maxOverScrollX: Int,
        maxOverScrollY: Int,
        isTouchEvent: Boolean
    ): Boolean = false

    override fun onTouchEvent(event: MotionEvent?): Boolean {
        // Never trap vertical LazyColumn scroll; allow tap clicks through.
        parent?.requestDisallowInterceptTouchEvent(false)
        if (event?.action == MotionEvent.ACTION_MOVE) return false
        return super.onTouchEvent(event)
    }
}

@Composable
private fun HarkSandboxedWidgetWebView(
    cardId: String,
    html: String,
    isDark: Boolean,
    onOpenUrl: (String) -> Unit
) {
    val wrapped = remember(html, isDark) { wrapHarkWidgetHtml(html, isDark) }
    var heightDp by remember(cardId, html) { mutableIntStateOf(152) }
    var webViewRef by remember(cardId) { mutableStateOf<WebView?>(null) }

    DisposableEffect(cardId) {
        onDispose {
            webViewRef?.apply {
                stopLoading()
                loadUrl("about:blank")
                destroy()
            }
            webViewRef = null
        }
    }

    AndroidView(
        factory = { ctx ->
            NonScrollingWidgetWebView(ctx).apply {
                setBackgroundColor(if (isDark) AndroidColor.parseColor("#161820") else AndroidColor.WHITE)
                isVerticalScrollBarEnabled = false
                isHorizontalScrollBarEnabled = false
                overScrollMode = View.OVER_SCROLL_NEVER
                isNestedScrollingEnabled = false
                settings.apply {
                    javaScriptEnabled = false
                    allowFileAccess = false
                    allowContentAccess = false
                    @Suppress("DEPRECATION")
                    allowFileAccessFromFileURLs = false
                    @Suppress("DEPRECATION")
                    allowUniversalAccessFromFileURLs = false
                    domStorageEnabled = false
                    @Suppress("DEPRECATION")
                    databaseEnabled = false
                    cacheMode = WebSettings.LOAD_NO_CACHE
                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    useWideViewPort = true
                    loadWithOverviewMode = true
                }
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView?,
                        request: WebResourceRequest?
                    ): Boolean {
                        val url = request?.url?.toString().orEmpty()
                        if (url == "about:blank") return false
                        if (url.startsWith("https://", ignoreCase = true) && isSafeExternalUrl(url)) {
                            onOpenUrl(url)
                        }
                        return true
                    }

                    override fun onPageFinished(view: WebView?, url: String?) {
                        view?.post {
                            val measured = view.contentHeight
                            if (measured > 0) {
                                heightDp = (measured + 12).coerceIn(120, 260)
                            }
                        }
                    }
                }
                tag = wrapped
                loadDataWithBaseURL("about:blank", wrapped, "text/html", "utf-8", null)
                webViewRef = this
            }
        },
        update = { view ->
            if (view.tag != wrapped) {
                view.tag = wrapped
                view.loadDataWithBaseURL("about:blank", wrapped, "text/html", "utf-8", null)
            }
        },
        modifier = Modifier
            .fillMaxWidth()
            .height(heightDp.dp)
    )
}

internal fun wrapHarkWidgetHtml(rawHtml: String, isDark: Boolean): String {
    val bg = if (isDark) "#161820" else "#FFFFFF"
    val fg = if (isDark) "#F8F7F4" else "#14151A"
    val muted = if (isDark) "#9CA3AF" else "#6B7280"
    val subtle = if (isDark) "rgba(255,255,255,0.06)" else "rgba(28,25,23,0.04)"
    val border = if (isDark) "rgba(255,255,255,0.10)" else "rgba(28,25,23,0.08)"
    val accent = if (isDark) "#5B7BFF" else "#3B5BFF"

    return """
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
          <style>
            :root { color-scheme: ${if (isDark) "dark" else "light"}; }
            * { box-sizing: border-box; }
            html, body {
              margin: 0;
              padding: 12px 14px;
              background: $bg;
              color: $fg;
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              font-size: 13.5px;
              line-height: 1.45;
              overflow: hidden;
              word-wrap: break-word;
            }
            h1, h2, h3, h4 { margin: 0 0 6px 0; font-weight: 600; color: $fg; }
            p { margin: 0 0 6px 0; }
            p:last-child { margin-bottom: 0; }
            small, .muted, .subtitle { color: $muted; }
            img, svg { max-width: 100%; height: auto; border-radius: 8px; }
            table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
            th, td { border-bottom: 1px solid $border; padding: 5px 6px; text-align: left; }
            progress { width: 100%; height: 8px; border-radius: 999px; accent-color: $accent; }
            .card, .box, .stat { background: $subtle; border: 1px solid $border; border-radius: 10px; padding: 8px 10px; }
            a { color: $accent; text-decoration: none; }
          </style>
        </head>
        <body>$rawHtml</body>
        </html>
    """.trimIndent()
}

@Composable
private fun ActionableSuggestionCard(
    entry: ResolvedSurfaceEntry,
    executingIdeaCardId: String?,
    busyHarkCardId: String?,
    onExecuteIdeaCard: (accountId: String, ideaCardId: String) -> Unit,
    onHarkCardAction: (accountId: String, botId: String?, cardId: String, kind: String, prompt: String?) -> Unit,
    onOpenBot: (String) -> Unit,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    val item = entry.item
    val accountId = entry.accountId
    val botId = entry.botId
    val shape = RoundedCornerShape(18.dp)

    val isMuseIdea = item.actionKind == "execute_idea_card" && accountId != null && item.id.isNotBlank()
    val isHarkSuggestion = item.provider.equals("hark", ignoreCase = true) && accountId != null && item.id.isNotBlank()
    val harkPromptAction = item.actions.firstOrNull { it.type == "prompt" }
    val harkUrlAction = item.actions.firstOrNull { it.type == "open_url" && !it.url.isNullOrBlank() }

    val isRunning = (isMuseIdea && executingIdeaCardId == item.id) || (isHarkSuggestion && busyHarkCardId == item.id)
    val anyBusy = executingIdeaCardId != null || busyHarkCardId != null

    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .shadow(4.dp, shape, ambientColor = Color.Black.copy(alpha = 0.04f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
            .padding(14.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            SurfaceProviderBadge(provider = item.provider)
            item.badge?.trim()?.takeIf { it.isNotEmpty() }?.let { badge ->
                Text(
                    text = badge,
                    fontSize = 10.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
            }
            Spacer(Modifier.weight(1f))
            if (isHarkSuggestion) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(26.dp)
                        .clip(CircleShape)
                        .clickable(enabled = !anyBusy) {
                            onHarkCardAction(accountId!!, botId, item.id, "dismiss", null)
                        }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("忽略"),
                        tint = palette.textTertiary,
                        modifier = Modifier.size(14.dp)
                    )
                }
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = item.title.ifBlank { item.id },
                fontSize = 14.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
            val reason = item.subtitle?.trim()?.takeIf { it.isNotEmpty() }
                ?: item.body?.trim()?.takeIf { it.isNotEmpty() }
            if (reason != null) {
                Text(
                    text = reason,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            when {
                isMuseIdea -> {
                    RunActionButton(
                        label = tr("执行"),
                        busy = isRunning,
                        enabled = !anyBusy,
                        onClick = { onExecuteIdeaCard(accountId!!, item.id) }
                    )
                }
                isHarkSuggestion -> {
                    val promptText = harkPromptAction?.prompt?.takeIf { it.isNotBlank() }
                        ?: item.body?.takeIf { it.isNotBlank() }
                        ?: item.title
                    val runLabel = harkPromptAction?.label?.takeIf { it.isNotBlank() } ?: tr("执行")
                    RunActionButton(
                        label = runLabel,
                        busy = isRunning,
                        enabled = !anyBusy,
                        onClick = { onHarkCardAction(accountId!!, botId, item.id, "prompt", promptText) }
                    )
                    if (harkUrlAction?.url != null) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.subtleFill)
                                .clickable { onOpenUrl(harkUrlAction.url) }
                                .padding(horizontal = 11.dp, vertical = 6.dp)
                        ) {
                            Text(
                                text = harkUrlAction.label.ifBlank { tr("打开") },
                                fontSize = 11.5.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = FontWeight.Medium,
                                color = palette.textPrimary
                            )
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                contentDescription = null,
                                tint = palette.textSecondary,
                                modifier = Modifier.size(12.dp)
                            )
                        }
                    }
                }
                botId != null -> {
                    RunActionButton(
                        label = tr("打开对话"),
                        busy = false,
                        enabled = true,
                        onClick = { onOpenBot(botId) }
                    )
                }
            }
        }
    }
}

@Composable
private fun RunActionButton(
    label: String,
    busy: Boolean,
    enabled: Boolean,
    onClick: () -> Unit
) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(if (busy) palette.subtleFill else palette.ink)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 6.5.dp)
    ) {
        if (busy) {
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
                text = label,
                fontSize = 11.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.onInk
            )
        }
    }
}

@Composable
private fun GoalsAndProjectsSection(
    entries: List<ResolvedSurfaceEntry>,
    expanded: Boolean,
    onToggleExpand: () -> Unit,
    onOpenBot: (String) -> Unit,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(18.dp)
    val shown = if (expanded) entries else entries.take(DEFAULT_VISIBLE_GOALS_PROJECTS)

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        HomeSectionHeading(title = tr("进行中的目标与项目"), count = entries.size)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .shadow(4.dp, shape, ambientColor = Color.Black.copy(alpha = 0.04f))
                .clip(shape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, shape)
        ) {
            shown.forEachIndexed { idx, entry ->
                val item = entry.item
                val isGoal = item.cardKind == "goal"
                val safeUrl = item.url?.takeIf { isSafeExternalUrl(it) }
                val onClick: (() -> Unit)? = when {
                    entry.botId != null -> ({ onOpenBot(entry.botId!!) })
                    safeUrl != null -> ({ onOpenUrl(safeUrl) })
                    else -> null
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
                        .padding(horizontal = 14.dp, vertical = 11.dp)
                ) {
                    val iconTint = if (isGoal) PlatformId.META_MUSE.brandColor() else PlatformId.HARK.brandColor()
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(30.dp)
                            .clip(RoundedCornerShape(9.dp))
                            .background(iconTint.copy(alpha = 0.11f))
                    ) {
                        Icon(
                            imageVector = if (isGoal) Icons.Rounded.Flag else Icons.Rounded.Folder,
                            contentDescription = null,
                            tint = iconTint,
                            modifier = Modifier.size(15.dp)
                        )
                    }
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = item.title.ifBlank { item.id },
                            fontSize = 13.5.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        val sub = item.subtitle?.trim()?.takeIf { it.isNotEmpty() }
                            ?: entry.group.botName?.trim()?.takeIf { it.isNotEmpty() }
                        if (sub != null) {
                            Text(
                                text = sub,
                                fontSize = 11.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                    SurfaceStatusOrBadge(status = item.status, badge = item.badge)
                    if (onClick != null) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                            contentDescription = null,
                            tint = palette.textTertiary,
                            modifier = Modifier.size(16.dp)
                        )
                    }
                }

                if (idx < shown.lastIndex) {
                    HorizontalDivider(
                        thickness = 0.6.dp,
                        color = palette.hairline,
                        modifier = Modifier.padding(horizontal = 14.dp)
                    )
                }
            }

            if (entries.size > DEFAULT_VISIBLE_GOALS_PROJECTS) {
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                Row(
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable(onClick = onToggleExpand)
                        .padding(vertical = 10.dp)
                ) {
                    Text(
                        text = if (expanded) tr("收起") else tr("显示全部 ${entries.size} 项"),
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.accent
                    )
                    Spacer(Modifier.width(3.dp))
                    Icon(
                        imageVector = if (expanded) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(15.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun CompactEntriesCard(
    entries: List<ResolvedSurfaceEntry>,
    onOpenBot: (String) -> Unit,
    onOpenUrl: (String) -> Unit,
    onPreviewArtifact: (item: SyncedSurfaceItem, fallbackAccountId: String?) -> Unit
) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(18.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .shadow(4.dp, shape, ambientColor = Color.Black.copy(alpha = 0.04f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
    ) {
        entries.forEachIndexed { idx, entry ->
            SurfaceItemRow(
                item = entry.item,
                groupAccountId = entry.group.accountId,
                groupBotId = entry.group.botId,
                executingIdeaCardId = null,
                onExecuteIdeaCard = { _, _ -> },
                onOpenBot = onOpenBot,
                onOpenUrl = onOpenUrl,
                onPreviewArtifact = onPreviewArtifact
            )
            if (idx < entries.lastIndex) {
                HorizontalDivider(
                    thickness = 0.6.dp,
                    color = palette.hairline,
                    modifier = Modifier.padding(horizontal = 14.dp)
                )
            }
        }
    }
}

@Composable
private fun ArtifactFileCard(
    entry: ResolvedSurfaceEntry,
    onClick: () -> Unit
) {
    val palette = ArkColors.current
    val item = entry.item
    val shape = RoundedCornerShape(16.dp)
    val (icon, iconTint, typeLabel) = classifyArtifactVisual(item, palette)

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .shadow(4.dp, shape, ambientColor = Color.Black.copy(alpha = 0.04f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 12.dp)
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(40.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(iconTint.copy(alpha = 0.12f))
        ) {
            Icon(
                imageVector = icon,
                contentDescription = typeLabel,
                tint = iconTint,
                modifier = Modifier.size(20.dp)
            )
        }

        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = item.title.ifBlank { item.fileRef?.name ?: item.id },
                fontSize = 13.8.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                SurfaceProviderBadge(provider = item.provider)
                Text(
                    text = typeLabel,
                    fontSize = 10.sp,
                    fontFamily = ArkMonoFamily,
                    color = iconTint,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(iconTint.copy(alpha = 0.10f))
                        .padding(horizontal = 6.dp, vertical = 1.5.dp)
                )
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
            val meta = item.subtitle?.trim()?.takeIf { it.isNotEmpty() }
                ?: item.fileRef?.mimeType?.trim()?.takeIf { it.isNotEmpty() }
                ?: item.body?.trim()?.takeIf { it.isNotEmpty() }
            if (meta != null) {
                Text(
                    text = meta,
                    fontSize = 11.5.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }

        Icon(
            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
            contentDescription = tr("预览"),
            tint = palette.textTertiary,
            modifier = Modifier.size(18.dp)
        )
    }
}

private fun classifyArtifactVisual(
    item: SyncedSurfaceItem,
    palette: com.qybaihe.botark.ui.theme.ArkPalette
): Triple<ImageVector, Color, String> {
    val mime = item.fileRef?.mimeType?.lowercase().orEmpty()
    val name = (item.fileRef?.name ?: item.title).lowercase()
    val badge = item.badge?.lowercase().orEmpty()

    return when {
        !item.fileRef?.inlineHtml.isNullOrBlank() || mime.contains("html") || name.endsWith(".html") || name.endsWith(".htm") || badge == "html" ->
            Triple(Icons.Rounded.Language, palette.prismBlue, "HTML")
        name.contains("slide") || name.endsWith(".pptx") || name.endsWith(".key") || badge.contains("slide") ->
            Triple(Icons.Rounded.Slideshow, palette.prismViolet, tr("幻灯片"))
        mime.startsWith("image/") || name.endsWith(".png") || name.endsWith(".jpg") || name.endsWith(".jpeg") || name.endsWith(".webp") || name.endsWith(".gif") ->
            Triple(Icons.Rounded.Image, palette.prismTeal, tr("图片"))
        mime.contains("markdown") || name.endsWith(".md") || name.endsWith(".markdown") || badge == "document" || badge == "final" ->
            Triple(Icons.Rounded.Description, palette.accent, "MD")
        badge == "code" || mime.contains("json") || mime.contains("javascript") || mime.contains("typescript") ||
            name.endsWith(".kt") || name.endsWith(".py") || name.endsWith(".ts") || name.endsWith(".tsx") ||
            name.endsWith(".js") || name.endsWith(".json") || name.endsWith(".swift") || name.endsWith(".go") ||
            name.endsWith(".rs") || name.endsWith(".sh") || name.endsWith(".yaml") || name.endsWith(".yml") ->
            Triple(Icons.Rounded.Code, palette.prismAmber, "CODE")
        else ->
            Triple(Icons.AutoMirrored.Rounded.InsertDriveFile, palette.textSecondary, "FILE")
    }
}

@Composable
private fun SurfaceStatusOrBadge(status: String?, badge: String?) {
    val palette = ArkColors.current
    val trimmedStatus = status?.trim()?.takeIf { it.isNotEmpty() }
    val trimmedBadge = badge?.trim()?.takeIf { it.isNotEmpty() }
    if (trimmedBadge != null) {
        Text(
            text = trimmedBadge,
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
    if (trimmedStatus != null && !trimmedStatus.equals(trimmedBadge, ignoreCase = true)) {
        val toneColor = when (trimmedStatus.lowercase()) {
            "active", "enabled", "connected", "online", "running", "done", "completed", "main" -> palette.emerald
            "paused", "pending", "scheduled", "waiting" -> palette.amber
            "error", "failed", "disconnected" -> palette.rose
            else -> palette.textSecondary
        }
        Text(
            text = trimmedStatus,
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
    onOpenUrl: (String) -> Unit,
    onPreviewArtifact: (item: SyncedSurfaceItem, fallbackAccountId: String?) -> Unit
) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(18.dp)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .shadow(4.dp, shape, ambientColor = Color.Black.copy(alpha = 0.04f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
    ) {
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
                    onOpenUrl = onOpenUrl,
                    onPreviewArtifact = onPreviewArtifact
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
    onOpenUrl: (String) -> Unit,
    onPreviewArtifact: (item: SyncedSurfaceItem, fallbackAccountId: String?) -> Unit
) {
    val palette = ArkColors.current
    val resolvedBotId = item.botId?.takeIf { it.isNotBlank() } ?: groupBotId?.takeIf { it.isNotBlank() }
    val resolvedAccountId = item.accountId?.takeIf { it.isNotBlank() } ?: groupAccountId?.takeIf { it.isNotBlank() }
    val resolvedUrl = item.url?.trim()?.takeIf { isSafeExternalUrl(it) }

    val isPreviewAction = item.actionKind == "preview_file" || item.fileRef != null
    val isExecuteAction = item.actionKind == "execute_idea_card" && resolvedAccountId != null && item.id.isNotBlank()
    val isOpenBotAction = item.actionKind == "open_bot" && resolvedBotId != null
    val isOpenUrlAction = item.actionKind == "open_url" && resolvedUrl != null
    val isExecutingThis = executingIdeaCardId == item.id

    val rowClickable = when {
        isPreviewAction -> Modifier.clickable { onPreviewArtifact(item, resolvedAccountId) }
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
                SurfaceStatusOrBadge(status = item.status, badge = item.badge)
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
                RunActionButton(
                    label = tr("执行"),
                    busy = isExecutingThis,
                    enabled = executingIdeaCardId == null,
                    onClick = { onExecuteIdeaCard(resolvedAccountId!!, item.id) }
                )
            }
            isPreviewAction || isOpenBotAction -> {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                    contentDescription = if (isPreviewAction) tr("预览") else tr("打开对话"),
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
