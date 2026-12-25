package com.qybaihe.botark.ui.screens

import com.qybaihe.botark.tr
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Extension
import androidx.compose.material.icons.rounded.Hub
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.DecisionCardFeedback
import com.qybaihe.botark.model.DecisionIconKind
import com.qybaihe.botark.model.PendingApprovalItem
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedDecision
import com.qybaihe.botark.model.SyncedDecisionOption
import com.qybaihe.botark.model.SyncedDecisionSecretInput
import com.qybaihe.botark.model.SyncedMiniAppDecision
import com.qybaihe.botark.model.iconKind
import com.qybaihe.botark.ui.components.PlatformBadgePill
import com.qybaihe.botark.ui.components.PlatformIcon
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkPalette
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.viewmodel.BotArkUiState

@Composable
fun ApprovalsScreen(
    state: BotArkUiState,
    onDecide: (PendingApprovalItem, String) -> Unit,
    onDecideDecision: (SyncedDecision, SyncedDecisionOption) -> Unit = { _, _ -> },
    onSubmitSecret: (SyncedDecision, SyncedDecisionOption, String, String?) -> Unit = { d, o, _, _ -> onDecideDecision(d, o) }
) {
    val palette = ArkColors.current
    val useDecisions = state.supportsDecisionInbox
    val standaloneItems = if (useDecisions) state.standalonePendingApprovals else emptyList()
    val visibleCount = if (useDecisions) state.inboxBadgeCount else state.pendingApprovals.size
    val feedbackOnly = if (useDecisions) {
        val pendingIds = state.pendingDecisions.mapTo(hashSetOf()) { it.id }
        state.decisionFeedback.entries.filter { it.key !in pendingIds }.sortedBy { it.key }
    } else {
        emptyList()
    }
    val hasContent = if (useDecisions) {
        state.pendingDecisions.isNotEmpty() || standaloneItems.isNotEmpty() || feedbackOnly.isNotEmpty()
    } else {
        state.pendingApprovals.isNotEmpty()
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.padding(horizontal = 18.dp, vertical = 12.dp)
        ) {
            Text(
                text = if (useDecisions) tr("决策收件箱") else tr("审批"),
                fontSize = 19.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.4).sp,
                color = palette.textPrimary
            )
            if (visibleCount > 0) {
                Text(
                    text = visibleCount.toString(),
                    fontSize = 11.sp,
                    fontFamily = ArkMonoFamily,
                    color = Color.White,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.amber)
                        .padding(horizontal = 7.dp, vertical = 2.dp)
                )
            }
        }

        if (!hasContent) {
            Box(Modifier.fillMaxSize().padding(bottom = 72.dp), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(
                        imageVector = Icons.Rounded.VerifiedUser,
                        contentDescription = null,
                        tint = palette.textTertiary,
                        modifier = Modifier.size(34.dp)
                    )
                    Text(
                        if (useDecisions) tr("暂无待处理决策") else tr("暂无待审批"),
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium,
                        color = palette.textSecondary
                    )
                }
            }
        } else {
            LazyColumn(
                contentPadding = PaddingValues(start = 18.dp, end = 18.dp, top = 2.dp, bottom = 88.dp),
                verticalArrangement = Arrangement.spacedBy(11.dp),
                modifier = Modifier.fillMaxSize()
            ) {
                if (useDecisions) {
                    items(state.pendingDecisions, key = { it.id }) { decision ->
                        if (decision.secretInput != null) {
                            SecretDecisionInputCard(
                                decision = decision,
                                isBusy = decision.id in state.decidingDecisionIds,
                                supportsSecretInput = state.supportsSecretInput,
                                feedback = state.decisionFeedback[decision.id],
                                palette = palette,
                                onChoose = { option -> onDecideDecision(decision, option) },
                                onSubmitSecret = { option, value, scope ->
                                    onSubmitSecret(decision, option, value, scope)
                                }
                            )
                        } else {
                            DecisionCard(
                                decision = decision,
                                botName = state.botName(decision),
                                hasMatchedAccount = state.hasMatchedBotOrAccount(decision),
                                isBusy = decision.id in state.decidingDecisionIds,
                                submittingOptionId = state.decidingOptionByDecisionId[decision.id],
                                feedback = state.decisionFeedback[decision.id],
                                palette = palette,
                                onChoose = { option -> onDecideDecision(decision, option) }
                            )
                        }
                    }
                    items(feedbackOnly, key = { "feedback:${it.key}" }) { entry ->
                        DecisionFeedbackBanner(entry.value, palette)
                    }
                    items(standaloneItems, key = { it.id }) { item ->
                        LegacyApprovalCard(item, palette) { decision -> onDecide(item, decision) }
                    }
                } else {
                    items(state.pendingApprovals, key = { it.id }) { item ->
                        LegacyApprovalCard(item, palette) { decision -> onDecide(item, decision) }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DecisionCard(
    decision: SyncedDecision,
    botName: String,
    hasMatchedAccount: Boolean,
    isBusy: Boolean,
    submittingOptionId: String?,
    feedback: DecisionCardFeedback?,
    palette: ArkPalette,
    onChoose: (SyncedDecisionOption) -> Unit
) {
    val shape = RoundedCornerShape(18.dp)
    Column(
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier
            .fillMaxWidth()
            .shadow(5.dp, shape, ambientColor = Color.Black.copy(alpha = 0.05f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
            .padding(14.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            DecisionSourceIcon(decision = decision, hasMatchedAccount = hasMatchedAccount, palette = palette)
            Text(
                text = botName,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false)
            )
            Text(
                text = decision.sourceBadge,
                fontSize = 10.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = 1,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .padding(horizontal = 6.dp, vertical = 2.dp)
            )
            Spacer(Modifier.weight(1f))
            Text(
                text = elapsedDecisionLabel(decision.createdAt),
                fontSize = 10.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textTertiary
            )
        }

        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = tr(decision.title),
                fontSize = 14.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary
            )
            decision.callerLabel?.trim()?.takeIf { it.isNotEmpty() }?.let { caller ->
                Text(
                    text = tr("来自 $caller"),
                    fontSize = 11.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 1,
                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis
                )
            }
        }

        if (!decision.detail.isNullOrBlank()) {
            Text(
                text = tr(decision.detail),
                fontSize = 11.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textSecondary,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(palette.subtleFill)
                    .padding(10.dp)
            )
        }

        decision.miniApp?.let { miniApp ->
            MiniAppDecisionBlock(miniApp = miniApp, palette = palette)
        }

        if (feedback != null) {
            DecisionFeedbackBanner(feedback, palette)
        }

        if (decision.options.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                decision.options.forEach { option ->
                    DecisionOptionPill(
                        option = option,
                        enabled = !isBusy,
                        showSpinner = isBusy && submittingOptionId == option.id,
                        palette = palette,
                        onClick = { if (!isBusy) onChoose(option) }
                    )
                }
            }
        }
    }
}

/**
 * Platform mark only when the decision resolves to a synced bot/account; internal
 * sources (Mini App / Password Vault / Dispatch MCP / Peer Sync) carry a wire
 * placeholder `platformId: "grok"` and get a neutral per-source Material icon.
 */
@Composable
internal fun DecisionSourceIcon(decision: SyncedDecision, hasMatchedAccount: Boolean, palette: ArkPalette) {
    val kind = decision.iconKind(hasMatchedAccount)
    if (kind == DecisionIconKind.PLATFORM) {
        decision.platform?.let { platform ->
            PlatformIcon(platform, size = 17.dp)
            return
        }
    }
    val (icon, tint) = when (kind) {
        DecisionIconKind.MINI_APP -> Icons.Rounded.Extension to palette.prismViolet
        DecisionIconKind.VAULT_KEY -> Icons.Rounded.Key to palette.amber
        DecisionIconKind.HUB -> Icons.Rounded.Hub to palette.accent
        DecisionIconKind.PLATFORM, DecisionIconKind.SHIELD -> Icons.Rounded.Shield to palette.textSecondary
    }
    Icon(
        imageVector = icon,
        contentDescription = decision.sourceBadge,
        tint = tint,
        modifier = Modifier.size(17.dp)
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MiniAppDecisionBlock(miniApp: SyncedMiniAppDecision, palette: ArkPalette) {
    var showCode by remember(miniApp.appId, miniApp.digest) { mutableStateOf(false) }
    val preview = miniApp.boundedCodePreview
    Column(
        verticalArrangement = Arrangement.spacedBy(7.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(palette.subtleFill)
            .border(0.8.dp, palette.hairline, RoundedCornerShape(12.dp))
            .padding(10.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(
                imageVector = Icons.Rounded.Extension,
                contentDescription = null,
                tint = palette.prismViolet,
                modifier = Modifier.size(14.dp)
            )
            Text(
                text = miniApp.name.ifBlank { miniApp.appId },
                fontSize = 12.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            if (miniApp.isUpdate) {
                Text(
                    text = tr("更新"),
                    fontSize = 9.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.accent,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.accent.copy(alpha = 0.12f))
                        .padding(horizontal = 6.dp, vertical = 2.dp)
                )
            }
        }
        if (miniApp.description.isNotBlank()) {
            Text(
                text = miniApp.description,
                fontSize = 11.5.sp,
                lineHeight = 16.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = 4,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis
            )
        }
        if (miniApp.digest.isNotBlank()) {
            Text(
                text = "${tr("摘要")} · ${miniApp.shortDigest}",
                fontSize = 10.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textTertiary
            )
        }
        if (miniApp.permissions.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                miniApp.permissions.forEach { permission ->
                    Text(
                        text = permission,
                        fontSize = 10.sp,
                        fontFamily = ArkMonoFamily,
                        color = palette.textPrimary,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(palette.surface)
                            .border(0.6.dp, palette.hairline, RoundedCornerShape(6.dp))
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    )
                }
            }
        }
        if (preview != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable { showCode = !showCode }
                    .padding(vertical = 2.dp)
            ) {
                Text(
                    text = if (showCode) tr("收起代码预览") else tr("查看代码预览"),
                    fontSize = 11.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent
                )
                Icon(
                    imageVector = if (showCode) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                    contentDescription = null,
                    tint = palette.accent,
                    modifier = Modifier.size(14.dp)
                )
            }
            if (showCode) {
                Text(
                    text = preview,
                    fontSize = 10.5.sp,
                    lineHeight = 14.sp,
                    fontFamily = ArkMonoFamily,
                    color = palette.textPrimary,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 220.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(palette.surface)
                        .border(0.6.dp, palette.hairline, RoundedCornerShape(8.dp))
                        .verticalScroll(rememberScrollState())
                        .padding(8.dp)
                )
            }
        }
    }
}

@Composable
private fun DecisionOptionPill(
    option: SyncedDecisionOption,
    enabled: Boolean,
    showSpinner: Boolean,
    palette: ArkPalette,
    onClick: () -> Unit
) {
    val style = option.style ?: "default"
    val fill = when (style) {
        "primary" -> palette.ink
        "danger" -> palette.rose.copy(alpha = 0.10f)
        else -> palette.subtleFill
    }
    val fg = when (style) {
        "primary" -> palette.onInk
        "danger" -> palette.rose
        else -> palette.textPrimary
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .clip(CircleShape)
            .background(fill)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 5.5.dp)
    ) {
        if (showSpinner) {
            CircularProgressIndicator(
                modifier = Modifier.size(12.dp),
                strokeWidth = 1.6.dp,
                color = fg
            )
            Spacer(Modifier.width(5.dp))
        }
        Text(
            text = tr(option.displayLabel),
            fontSize = 11.5.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = fg.copy(alpha = if (!enabled && !showSpinner) 0.55f else 1f),
            maxLines = 2
        )
    }
}

@Composable
private fun DecisionFeedbackBanner(feedback: DecisionCardFeedback, palette: ArkPalette) {
    val (text, color) = when (feedback) {
        is DecisionCardFeedback.Resolved -> tr("已处理 · ${feedback.optionLabel}") to palette.emerald
        DecisionCardFeedback.AlreadyResolved -> tr("已被处理") to palette.textSecondary
        DecisionCardFeedback.Expired -> tr("已过期") to palette.textSecondary
        is DecisionCardFeedback.Failed -> tr(feedback.message) to palette.rose
    }
    Text(
        text = text,
        fontSize = 11.5.sp,
        fontFamily = ArkSansFamily,
        fontWeight = FontWeight.Medium,
        color = color
    )
}

private fun elapsedDecisionLabel(createdAtMs: Double): String {
    if (createdAtMs <= 0.0) return ""
    val seconds = ((System.currentTimeMillis() - createdAtMs) / 1000.0).coerceAtLeast(0.0)
    return when {
        seconds < 45 -> tr("刚刚")
        seconds < 3600 -> tr("${(seconds / 60).toLong()} 分钟前")
        seconds < 86_400 -> tr("${(seconds / 3600).toLong()} 小时前")
        else -> tr("${(seconds / 86_400).toLong()} 天前")
    }
}

@Composable
private fun LegacyApprovalCard(
    item: PendingApprovalItem,
    palette: ArkPalette,
    onDecide: (String) -> Unit
) {
    val shape = RoundedCornerShape(18.dp)
    Column(
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier
            .fillMaxWidth()
            .shadow(5.dp, shape, ambientColor = Color.Black.copy(alpha = 0.05f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
            .padding(14.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            PlatformIcon(item.platformId, size = 17.dp)
            Text(item.botName, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
            PlatformBadgePill(item.platformId)
            Spacer(Modifier.weight(1f))
            if (!item.approval.host.isNullOrBlank()) {
                Text(
                    text = item.approval.host,
                    fontSize = 10.5.sp,
                    fontFamily = ArkMonoFamily,
                    color = palette.textTertiary
                )
            }
        }

        Text(
            text = tr(item.approval.title),
            fontSize = 14.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textPrimary
        )

        if (!item.approval.detail.isNullOrBlank()) {
            Text(
                text = tr(item.approval.detail),
                fontSize = 11.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textSecondary,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(palette.subtleFill)
                    .padding(10.dp)
            )
        }

        Row(horizontalArrangement = Arrangement.spacedBy(7.dp), modifier = Modifier.fillMaxWidth()) {
            ApprovalActionPill(tr("允许"), palette.ink, palette.onInk) { onDecide("allow_once") }
            ApprovalActionPill(tr("本次会话"), palette.subtleFill, palette.textPrimary) { onDecide("allow_session") }
            ApprovalActionPill(tr("始终"), palette.subtleFill, palette.textPrimary) { onDecide("allow_always") }
            Spacer(Modifier.weight(1f))
            ApprovalActionPill(tr("拒绝"), palette.rose.copy(alpha = 0.10f), palette.rose) { onDecide("deny") }
        }
    }
}


/**
 * Masked write-only DS Bot `request_secret` card. The typed value lives only in local
 * `remember` state, is sent once to the authenticated desktop `/decisions/:id/decide`
 * endpoint, and is cleared on submit or dispose — never saved to disk or sent as chat.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SecretDecisionInputCard(
    decision: SyncedDecision,
    isBusy: Boolean,
    supportsSecretInput: Boolean = true,
    feedback: DecisionCardFeedback?,
    palette: ArkPalette,
    onChoose: (SyncedDecisionOption) -> Unit,
    onSubmitSecret: (SyncedDecisionOption, String, String?) -> Unit
) {
    val meta: SyncedDecisionSecretInput = decision.secretInput!!
    val shape = RoundedCornerShape(18.dp)
    val platform = decision.platform ?: PlatformId.DS_BOT
    var draft by remember(decision.id) { mutableStateOf("") }
    var scope by remember(decision.id) { mutableStateOf("all") }
    var replacing by remember(decision.id) { mutableStateOf(false) }
    var localSubmitting by remember(decision.id) { mutableStateOf(false) }
    val busy = isBusy || localSubmitting
    val canWrite = supportsSecretInput && meta.canFillOrAllow
    val filling = (meta.kind == "fill" || replacing) && canWrite
    val ready = canWrite && draft.trim().length >= meta.minLength.coerceAtLeast(1)
    val title = if (meta.kind == "allow") {
        tr("允许 ${meta.botName} 使用 ${meta.name}？")
    } else {
        tr("${meta.botName} 需要一个密钥")
    }
    val deliveryNote = when (meta.delivery) {
        "ref" -> tr("一次性引用：首次使用后即删除，24 小时后过期。绝不会作为聊天消息发送。")
        "file" -> tr("保存到 24 小时后自动删除的私有临时文件。${meta.botName} 只能拿到文件路径。")
        else -> tr("${meta.botName} 永远看不到明文。密钥会直接送入 DS Bot 保险库。")
    }
    val fillOption = if (meta.kind == "allow") {
        decision.options.firstOrNull { it.id == "replace" }
    } else {
        decision.options.firstOrNull { it.id == "fill" }
    }
    val cancelOption = decision.options.firstOrNull { it.id == "cancel" }
    val allowOption = decision.options.firstOrNull { it.id == "allow" }
    val submitLabel = when (meta.delivery) {
        "ref" -> tr("单次提供")
        "file" -> tr("保存到文件")
        else -> tr("保存")
    }

    DisposableEffect(decision.id) {
        onDispose { draft = "" }
    }

    Column(
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier
            .fillMaxWidth()
            .shadow(5.dp, shape, ambientColor = Color.Black.copy(alpha = 0.05f))
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
            .padding(14.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            PlatformIcon(platform, size = 17.dp)
            Text(meta.botName, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
            Text(
                text = decision.sourceBadge,
                fontSize = 10.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .padding(horizontal = 6.dp, vertical = 2.dp)
            )
            Spacer(Modifier.weight(1f))
            Icon(Icons.Rounded.Lock, contentDescription = null, tint = palette.textTertiary, modifier = Modifier.size(15.dp))
        }

        Text(
            text = title,
            fontSize = 14.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textPrimary
        )

        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = meta.name,
                fontSize = 11.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textPrimary,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(palette.subtleFill)
                    .padding(horizontal = 7.dp, vertical = 3.dp)
            )
            if (!meta.purpose.isNullOrBlank()) {
                Text(
                    text = meta.purpose,
                    fontSize = 11.5.sp,
                    color = palette.textSecondary,
                    maxLines = 3
                )
            }
        }

        if (!supportsSecretInput) {
            Text(
                text = tr("请在电脑端 BotArk 或 DS Bot 客户端中安全填写；密钥不会作为聊天消息发送。"),
                fontSize = 11.sp,
                color = palette.amber
            )
        } else if (meta.readOnly == true) {
            Text(
                text = tr("DS Bot 当前为只读模式，请在 DS Bot 原生客户端中处理此卡片。"),
                fontSize = 11.sp,
                color = palette.amber
            )
        } else if (meta.locked == true) {
            Text(
                text = tr("DS Bot 密钥库已锁定，请先在电脑端解锁。"),
                fontSize = 11.sp,
                color = palette.amber
            )
        }

        if (filling) {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                enabled = !busy,
                singleLine = false,
                minLines = 2,
                maxLines = 6,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                label = { Text(tr("${meta.name} 的值"), fontSize = 11.5.sp) },
                textStyle = androidx.compose.ui.text.TextStyle(fontFamily = ArkMonoFamily, fontSize = 13.sp),
                modifier = Modifier.fillMaxWidth()
            )
            if (meta.allowsScope) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(tr("谁可以使用"), fontSize = 11.sp, color = palette.textSecondary)
                    FilterChip(
                        selected = scope == "all",
                        enabled = !busy,
                        onClick = { scope = "all" },
                        label = { Text(tr("所有 Bot"), fontSize = 11.sp) }
                    )
                    FilterChip(
                        selected = scope == "bot",
                        enabled = !busy,
                        onClick = { scope = "bot" },
                        label = { Text(tr("仅限 ${meta.botName}"), fontSize = 11.sp) }
                    )
                }
            }
        }

        Text(
            text = deliveryNote,
            fontSize = 11.sp,
            color = palette.textSecondary
        )

        if (filling && draft.isNotEmpty() && draft.trim().length < meta.minLength) {
            Text(
                text = tr("至少需要 ${meta.minLength} 个字符。"),
                fontSize = 11.sp,
                color = palette.amber
            )
        }

        if (feedback != null) {
            DecisionFeedbackBanner(feedback, palette)
        }

        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            if (meta.kind == "allow" && !replacing && canWrite) {
                DecisionOptionPill(
                    option = SyncedDecisionOption(id = "replace", label = tr("替换值")),
                    enabled = !busy,
                    showSpinner = false,
                    palette = palette,
                    onClick = { replacing = true }
                )
            }
            if (cancelOption != null) {
                DecisionOptionPill(
                    option = cancelOption,
                    enabled = !busy && meta.canCancel,
                    showSpinner = false,
                    palette = palette,
                    onClick = {
                        draft = ""
                        onChoose(cancelOption)
                    }
                )
            }
            if (filling && fillOption != null) {
                DecisionOptionPill(
                    option = fillOption.copy(label = submitLabel),
                    enabled = ready && !busy,
                    showSpinner = busy,
                    palette = palette,
                    onClick = {
                        if (!ready || busy) return@DecisionOptionPill
                        val toSend = draft
                        val scopeToSend = if (meta.allowsScope) scope else null
                        localSubmitting = true
                        draft = ""
                        onSubmitSecret(fillOption, toSend, scopeToSend)
                        localSubmitting = false
                    }
                )
            } else if (!filling && meta.kind == "allow" && allowOption != null) {
                DecisionOptionPill(
                    option = allowOption,
                    enabled = !busy && canWrite,
                    showSpinner = busy,
                    palette = palette,
                    onClick = { onChoose(allowOption) }
                )
            }
        }
    }
}
