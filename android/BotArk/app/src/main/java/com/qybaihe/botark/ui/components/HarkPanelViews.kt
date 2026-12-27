package com.qybaihe.botark.ui.components

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AcUnit
import androidx.compose.material.icons.rounded.Air
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material.icons.rounded.NightsStay
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Thermostat
import androidx.compose.material.icons.rounded.Thunderstorm
import androidx.compose.material.icons.rounded.WaterDrop
import androidx.compose.material.icons.rounded.WbSunny
import androidx.compose.material.icons.rounded.WbTwilight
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedHarkPanel
import com.qybaihe.botark.model.SyncedHarkWeather
import com.qybaihe.botark.model.SyncedSurfaceAction
import com.qybaihe.botark.model.SyncedSurfaceItem
import com.qybaihe.botark.model.isSafeExternalUrl
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkPalette
import com.qybaihe.botark.ui.theme.ArkSansFamily
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.net.URI
import kotlin.math.ceil

private const val PANEL_FRAME_KIND = "hark.panelFrame"
private const val PANEL_MIN_HEIGHT_DP = 72
private const val PANEL_MAX_HEIGHT_DP = 560
private const val PANEL_DEFAULT_HEIGHT_DP = 140
private const val PANEL_READY_TIMEOUT_MS = 12_000L
private const val JS_BRIDGE_NAME = "HarkPanelNative"
private const val DEFAULT_PANEL_SURFACE_HEX = "#FFFFFF"
private val HEX_COLOR_REGEX = Regex("^#[0-9a-fA-F]{6}$")
private val HARK_SUBDOMAIN_REGEX = Regex("^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+hark\\.com$")

private val panelProtocolJson = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
}

/**
 * Native Material 3 weather card for Hark Home (`cardKind == "weather"`).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HarkNativeWeatherCard(
    weather: SyncedHarkWeather,
    modifier: Modifier = Modifier
) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(18.dp)
    val (glyphIcon, glyphTint) = remember(weather.icon, weather.condition, palette) {
        resolveWeatherGlyph(weather.icon, weather.condition, palette)
    }
    val locationText = weather.location.trim().ifEmpty { tr("天气") }
    val tempText = weather.temp.trim()
    val conditionText = weather.condition.trim()
    val feelsLike = weather.feelsLike?.trim()?.takeIf { it.isNotEmpty() }
    val sunset = weather.sunset?.trim()?.takeIf { it.isNotEmpty() }
    val wind = weather.wind?.trim()?.takeIf { it.isNotEmpty() }
    val humidity = weather.humidity?.trim()?.takeIf { it.isNotEmpty() }
    val advice = weather.advice?.trim()?.takeIf { it.isNotEmpty() }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .shadow(6.dp, shape, ambientColor = glyphTint.copy(alpha = 0.14f))
            .clip(shape)
            .background(palette.surface)
            .background(
                Brush.linearGradient(
                    listOf(
                        glyphTint.copy(alpha = 0.11f),
                        glyphTint.copy(alpha = 0.03f),
                        Color.Transparent
                    )
                )
            )
            .border(0.85.dp, palette.hairline, shape)
            .padding(horizontal = 15.dp, vertical = 13.dp)
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            // Location header + weather glyph
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(42.dp)
                        .clip(CircleShape)
                        .background(glyphTint.copy(alpha = 0.14f))
                        .border(0.75.dp, glyphTint.copy(alpha = 0.25f), CircleShape)
                ) {
                    Icon(
                        imageVector = glyphIcon,
                        contentDescription = conditionText.ifEmpty { tr("天气") },
                        tint = glyphTint,
                        modifier = Modifier.size(22.dp)
                    )
                }

                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.LocationOn,
                            contentDescription = null,
                            tint = palette.textTertiary,
                            modifier = Modifier.size(12.dp)
                        )
                        Text(
                            text = locationText,
                            fontSize = 11.5.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.Medium,
                            color = palette.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    Row(
                        verticalAlignment = Alignment.Bottom,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (tempText.isNotEmpty()) {
                            Text(
                                text = tempText,
                                fontSize = 26.sp,
                                lineHeight = 28.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = FontWeight.Bold,
                                color = palette.textPrimary,
                                maxLines = 1
                            )
                        }
                        if (conditionText.isNotEmpty()) {
                            Text(
                                text = conditionText,
                                fontSize = 13.5.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = FontWeight.Medium,
                                color = palette.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(bottom = 2.dp)
                            )
                        }
                    }
                }
            }

            // Compact stat pills
            val hasStats = feelsLike != null || sunset != null || wind != null || humidity != null
            if (hasStats) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (feelsLike != null) {
                        WeatherStatPill(
                            icon = Icons.Rounded.Thermostat,
                            label = tr("体感"),
                            value = feelsLike
                        )
                    }
                    if (sunset != null) {
                        WeatherStatPill(
                            icon = Icons.Rounded.WbTwilight,
                            label = tr("日落"),
                            value = sunset
                        )
                    }
                    if (wind != null) {
                        WeatherStatPill(
                            icon = Icons.Rounded.Air,
                            label = tr("风速"),
                            value = wind
                        )
                    }
                    if (humidity != null) {
                        WeatherStatPill(
                            icon = Icons.Rounded.WaterDrop,
                            label = tr("湿度"),
                            value = humidity
                        )
                    }
                }
            }

            // Subtle advice line
            if (advice != null) {
                Text(
                    text = advice,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
private fun WeatherStatPill(
    icon: ImageVector,
    label: String,
    value: String
) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(palette.subtleFill)
            .border(0.6.dp, palette.hairline, CircleShape)
            .padding(horizontal = 9.dp, vertical = 4.5.dp)
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = palette.textSecondary,
            modifier = Modifier.size(12.dp)
        )
        Text(
            text = "$label $value",
            fontSize = 11.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.Medium,
            color = palette.textPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

private fun resolveWeatherGlyph(
    icon: String?,
    condition: String?,
    palette: ArkPalette
): Pair<ImageVector, Color> {
    val combined = "${icon.orEmpty()} ${condition.orEmpty()}".lowercase()
    return when {
        combined.contains("thunder") || combined.contains("storm") || combined.contains("lightning") ->
            Icons.Rounded.Thunderstorm to palette.prismViolet
        combined.contains("snow") || combined.contains("sleet") || combined.contains("blizzard") || combined.contains("ice") ->
            Icons.Rounded.AcUnit to palette.prismTeal
        combined.contains("rain") || combined.contains("drizzle") || combined.contains("shower") ->
            Icons.Rounded.WaterDrop to palette.prismBlue
        combined.contains("wind") || combined.contains("breez") || combined.contains("gust") ->
            Icons.Rounded.Air to palette.prismTeal
        combined.contains("night") || combined.contains("moon") ->
            Icons.Rounded.NightsStay to palette.prismViolet
        combined.contains("sun") || combined.contains("clear") ->
            Icons.Rounded.WbSunny to palette.prismAmber
        combined.contains("cloud") || combined.contains("overcast") || combined.contains("fog") ||
            combined.contains("mist") || combined.contains("haze") ->
            Icons.Rounded.Cloud to palette.prismBlue
        else -> Icons.Rounded.WbSunny to palette.prismAmber
    }
}

/**
 * Interactive Hark Home panel card hosting the `panel-frame` WebView runtime
 * with live `app` / `styleSheet` / `layout` / `action` bridging and graceful fallback.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HarkInteractivePanelCard(
    item: SyncedSurfaceItem,
    onRunPanelApp: suspend (accountId: String, cardId: String, action: String?, input: JsonElement?) -> JsonObject,
    onFetchStyleSheet: suspend (url: String) -> String?,
    onCardAction: (action: SyncedSurfaceAction) -> Unit,
    onRefresh: () -> Unit,
    onDismiss: () -> Unit,
    busy: Boolean,
    modifier: Modifier = Modifier,
    accountIdOverride: String? = null,
    anyBusy: Boolean = busy,
    onOpenUrl: ((String) -> Unit)? = null,
    onOpenFallbackBody: (() -> Unit)? = null
) {
    val palette = ArkColors.current
    val isDark = palette.canvas.luminance() < 0.5f
    val colorScheme = if (isDark) "dark" else "light"
    val surfaceArgb = palette.surface.copy(alpha = 1f).toArgb()
    val surfaceHex = remember(surfaceArgb) { colorToOpaqueHex(surfaceArgb) }
    val shape = RoundedCornerShape(18.dp)
    val effectiveAccountId = accountIdOverride?.takeIf { it.isNotBlank() }
        ?: item.accountId?.takeIf { it.isNotBlank() }
        ?: ""
    val canRunCardActions = effectiveAccountId.isNotBlank() && item.id.isNotBlank()

    val panel = item.panel
    val hasInteractivePanel = panel != null &&
        panel.body.isNotBlank() &&
        panel.styleSheet != null &&
        panel.styleSheet.url.isNotBlank()

    var fallbackMode by remember(item.id, panel?.renderId) { mutableStateOf(false) }
    var hasReady by remember(item.id, panel?.renderId) { mutableStateOf(false) }
    var hasLayout by remember(item.id, panel?.renderId) { mutableStateOf(false) }
    var panelHeightDp by remember(item.id, panel?.renderId) { mutableIntStateOf(PANEL_DEFAULT_HEIGHT_DP) }

    LaunchedEffect(item.id, panel?.renderId, hasInteractivePanel, fallbackMode, hasReady) {
        if (hasInteractivePanel && !fallbackMode && !hasReady) {
            delay(PANEL_READY_TIMEOUT_MS)
            if (!hasReady) {
                fallbackMode = true
            }
        }
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surface)
            .border(0.85.dp, palette.hairline, shape)
    ) {
        // Card header
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 14.dp, end = 10.dp, top = 12.dp, bottom = 9.dp)
        ) {
            PlatformIcon(platform = PlatformId.HARK, size = 16.dp)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = item.title.ifBlank { item.id },
                        fontSize = 14.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    val attribution = item.badge?.trim()?.takeIf { it.isNotEmpty() }
                    if (attribution != null) {
                        Text(
                            text = attribution,
                            fontSize = 10.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.Medium,
                            color = palette.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.subtleFill)
                                .padding(horizontal = 7.dp, vertical = 1.5.dp)
                        )
                    }
                }
                val subtitle = item.subtitle?.trim()?.takeIf {
                    it.isNotEmpty() && it != item.title && it != item.badge
                }
                if (subtitle != null) {
                    Text(
                        text = subtitle,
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
                        .clickable(enabled = !anyBusy) { onRefresh() }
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
                        .clickable(enabled = !anyBusy) { onDismiss() }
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

        // Body: live interactive panel-frame WebView OR clean Markdown fallback
        if (hasInteractivePanel && !fallbackMode) {
            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 8.dp)
            ) {
                HarkPanelFrameWebView(
                    item = item,
                    panel = panel,
                    accountId = effectiveAccountId,
                    colorScheme = colorScheme,
                    surfaceArgb = surfaceArgb,
                    surfaceHex = surfaceHex,
                    panelHeightDp = panelHeightDp,
                    hasReady = hasReady,
                    onReady = { hasReady = true },
                    onLayoutHeight = { nextHeight ->
                        panelHeightDp = nextHeight
                        hasLayout = true
                    },
                    onFailed = { fallbackMode = true },
                    onRunPanelApp = onRunPanelApp,
                    onFetchStyleSheet = onFetchStyleSheet,
                    onCardAction = onCardAction,
                    onOpenUrl = onOpenUrl
                )
                if (!hasLayout) {
                    HarkPanelShimmerPlaceholder(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(panelHeightDp.dp)
                    )
                }
            }
        } else {
            val fallbackBody = item.body?.trim()?.takeIf { it.isNotEmpty() }
                ?: item.subtitle?.trim()?.takeIf { it.isNotEmpty() }
            if (fallbackBody != null) {
                HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .then(
                            if (onOpenFallbackBody != null) Modifier.clickable(onClick = onOpenFallbackBody)
                            else Modifier
                        )
                        .padding(horizontal = 14.dp, vertical = 11.dp)
                ) {
                    MarkdownMessageBody(
                        raw = fallbackBody,
                        textColor = palette.textPrimary,
                        onOpenUrl = { url -> onOpenUrl?.invoke(url) }
                    )
                }
            }
        }

        // Action pills (hide duplicate "Fix panel" action while live interactive panel is active)
        val visibleActions = remember(item.actions, hasInteractivePanel, fallbackMode) {
            visibleHarkPanelActions(
                actions = item.actions,
                livePanelActive = hasInteractivePanel && !fallbackMode
            )
        }
        if (visibleActions.isNotEmpty()) {
            HorizontalDivider(thickness = 0.6.dp, color = palette.hairline)
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 10.dp)
            ) {
                visibleActions.forEachIndexed { idx, action ->
                    HarkPanelActionPill(
                        action = action,
                        primary = idx == 0 && action.type == "prompt",
                        enabled = !anyBusy && (action.type == "open_url" || canRunCardActions),
                        onClick = { onCardAction(action) }
                    )
                }
            }
        }
    }
}

@Composable
private fun HarkPanelShimmerPlaceholder(modifier: Modifier = Modifier) {
    val palette = ArkColors.current
    val transition = rememberInfiniteTransition(label = "panelShimmer")
    val alpha by transition.animateFloat(
        initialValue = 0.35f,
        targetValue = 0.75f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 850),
            repeatMode = RepeatMode.Reverse
        ),
        label = "shimmerAlpha"
    )
    Column(
        verticalArrangement = Arrangement.spacedBy(9.dp),
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .background(palette.surface)
            .padding(horizontal = 6.dp, vertical = 8.dp)
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth(0.55f)
                .height(14.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(palette.subtleFill.copy(alpha = alpha))
        )
        Box(
            modifier = Modifier
                .fillMaxWidth(0.88f)
                .height(12.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(palette.subtleFill.copy(alpha = alpha * 0.85f))
        )
        Spacer(Modifier.height(2.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(34.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(palette.subtleFill.copy(alpha = alpha * 0.9f))
            )
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(34.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(palette.subtleFill.copy(alpha = alpha * 0.7f))
            )
        }
    }
}

@Composable
private fun HarkPanelActionPill(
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
 * Interactive WebView host that stays fixed-height (driven by `layout` messages) so
 * vertical drags scroll the parent `LazyColumn` while taps/clicks pass through to buttons and checkboxes.
 */
private class InteractivePanelHostWebView(context: Context) : WebView(context) {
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
        parent?.requestDisallowInterceptTouchEvent(false)
        return super.onTouchEvent(event)
    }
}

private class HarkPanelJsBridge(
    private val onProtocolMessage: (String) -> Unit
) {
    @JavascriptInterface
    fun onMessage(jsonStr: String?) {
        if (jsonStr.isNullOrBlank()) return
        onProtocolMessage(jsonStr)
    }
}

private data class PanelWebViewState(
    val hostHtml: String,
    val heightDp: Int,
    val surfaceArgb: Int
)

@SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
@Composable
private fun HarkPanelFrameWebView(
    item: SyncedSurfaceItem,
    panel: SyncedHarkPanel,
    accountId: String,
    colorScheme: String,
    surfaceArgb: Int,
    surfaceHex: String,
    panelHeightDp: Int,
    hasReady: Boolean,
    onReady: () -> Unit,
    onLayoutHeight: (Int) -> Unit,
    onFailed: () -> Unit,
    onRunPanelApp: suspend (accountId: String, cardId: String, action: String?, input: JsonElement?) -> JsonObject,
    onFetchStyleSheet: suspend (url: String) -> String?,
    onCardAction: (SyncedSurfaceAction) -> Unit,
    onOpenUrl: ((String) -> Unit)?
) {
    val coroutineScope = rememberCoroutineScope()
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val hostHtml = remember(panel.frameScriptUrl, surfaceHex) {
        buildHarkPanelHostHtml(panel.frameScriptUrl, surfaceHex)
    }

    val latestItem by rememberUpdatedState(item)
    val latestPanel by rememberUpdatedState(panel)
    val latestAccountId by rememberUpdatedState(accountId)
    val latestColorScheme by rememberUpdatedState(colorScheme)
    val latestOnReady by rememberUpdatedState(onReady)
    val latestOnLayoutHeight by rememberUpdatedState(onLayoutHeight)
    val latestOnFailed by rememberUpdatedState(onFailed)
    val latestOnRunPanelApp by rememberUpdatedState(onRunPanelApp)
    val latestOnFetchStyleSheet by rememberUpdatedState(onFetchStyleSheet)
    val latestOnCardAction by rememberUpdatedState(onCardAction)
    val latestOnOpenUrl by rememberUpdatedState(onOpenUrl)

    val webViewHolder = remember(item.id) { arrayOfNulls<WebView>(1) }
    val disposedFlag = remember(item.id) { booleanArrayOf(false) }

    fun deliverToIframe(payload: JsonObject) {
        val raw = safeJsJsonLiteral(panelProtocolJson.encodeToString(JsonObject.serializer(), payload))
        mainHandler.post {
            if (disposedFlag[0]) return@post
            webViewHolder[0]?.evaluateJavascript("window.__harkDeliver($raw);", null)
        }
    }

    fun sendRenderPayload() {
        val currentPanel = latestPanel
        deliverToIframe(buildPanelRenderEnvelope(currentPanel, latestColorScheme))
    }

    // Re-send render payload if body/renderId/styleSheet/colorScheme updates after ready.
    LaunchedEffect(hasReady, panel.body, panel.renderId, panel.styleSheet, colorScheme) {
        if (hasReady) {
            sendRenderPayload()
        }
    }

    DisposableEffect(item.id) {
        disposedFlag[0] = false
        onDispose {
            disposedFlag[0] = true
            webViewHolder[0]?.apply {
                removeJavascriptInterface(JS_BRIDGE_NAME)
                stopLoading()
                loadUrl("about:blank")
                destroy()
            }
            webViewHolder[0] = null
        }
    }

    val bridge = remember(item.id) {
        HarkPanelJsBridge { jsonStr ->
            if (disposedFlag[0]) return@HarkPanelJsBridge
            val msg = runCatching {
                panelProtocolJson.parseToJsonElement(jsonStr).jsonObject
            }.getOrNull() ?: return@HarkPanelJsBridge
            if (msg["kind"]?.jsonPrimitive?.contentOrNull != PANEL_FRAME_KIND) {
                return@HarkPanelJsBridge
            }
            when (msg["type"]?.jsonPrimitive?.contentOrNull) {
                "ready" -> {
                    mainHandler.post {
                        if (disposedFlag[0]) return@post
                        latestOnReady()
                        sendRenderPayload()
                    }
                }
                "layout" -> {
                    val rawHeight = msg["height"]?.jsonPrimitive?.doubleOrNull
                    if (rawHeight != null && rawHeight.isFinite() && rawHeight > 0.0) {
                        val clamped = ceil(rawHeight).toInt().coerceIn(PANEL_MIN_HEIGHT_DP, PANEL_MAX_HEIGHT_DP)
                        mainHandler.post {
                            if (disposedFlag[0]) return@post
                            webViewHolder[0]?.evaluateJavascript("window.__harkSetHeight($clamped);", null)
                            latestOnLayoutHeight(clamped)
                        }
                    }
                }
                "styleSheet" -> {
                    val reqId = msg["id"] ?: JsonNull
                    val requestedUrl = msg["url"]?.jsonPrimitive?.contentOrNull?.trim()
                        ?.takeIf { it.isNotEmpty() }
                        ?: latestPanel.styleSheet?.url.orEmpty()
                    coroutineScope.launch(Dispatchers.IO) {
                        val cssText = try {
                            latestOnFetchStyleSheet(requestedUrl)?.takeIf { it.isNotBlank() }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            null
                        }
                        if (disposedFlag[0]) return@launch
                        deliverToIframe(buildPanelStyleSheetEnvelope(reqId, cssText))
                    }
                }
                "app" -> {
                    val reqId = msg["id"] ?: JsonNull
                    val actionName = msg["action"]?.jsonPrimitive?.contentOrNull
                    val inputPayload = msg["input"]?.takeUnless { it is JsonNull }
                    val accId = latestAccountId
                    val cardId = latestPanel.cardId.ifBlank { latestItem.id }
                    coroutineScope.launch(Dispatchers.IO) {
                        val result = if (accId.isBlank() || cardId.isBlank()) {
                            unreachableAppResult()
                        } else {
                            try {
                                latestOnRunPanelApp(accId, cardId, actionName, inputPayload)
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                unreachableAppResult()
                            }
                        }
                        if (disposedFlag[0]) return@launch
                        deliverToIframe(
                            buildJsonObject {
                                put("kind", PANEL_FRAME_KIND)
                                put("type", "appResult")
                                put("id", reqId)
                                put("result", result)
                                put("offline", false)
                            }
                        )
                    }
                }
                "action" -> {
                    val actionId = msg["id"]?.jsonPrimitive?.contentOrNull ?: return@HarkPanelJsBridge
                    mainHandler.post {
                        if (disposedFlag[0]) return@post
                        val matched = latestItem.actions.find { it.id == actionId } ?: return@post
                        latestOnCardAction(matched)
                    }
                }
                "brandMark" -> {
                    deliverToIframe(
                        buildJsonObject {
                            put("kind", PANEL_FRAME_KIND)
                            put("type", "brandMark")
                            put("id", msg["id"] ?: JsonNull)
                            put("image", JsonNull)
                        }
                    )
                }
                "photo" -> {
                    deliverToIframe(
                        buildJsonObject {
                            put("kind", PANEL_FRAME_KIND)
                            put("type", "photo")
                            put("id", msg["id"] ?: JsonNull)
                            put("image", JsonNull)
                        }
                    )
                }
                "failed" -> {
                    mainHandler.post {
                        if (disposedFlag[0]) return@post
                        latestOnFailed()
                    }
                }
            }
        }
    }

    AndroidView(
        factory = { ctx ->
            InteractivePanelHostWebView(ctx).apply {
                layoutParams = ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
                setBackgroundColor(surfaceArgb)
                isVerticalScrollBarEnabled = false
                isHorizontalScrollBarEnabled = false
                overScrollMode = View.OVER_SCROLL_NEVER
                isNestedScrollingEnabled = false
                settings.apply {
                    javaScriptEnabled = true
                    allowFileAccess = false
                    allowContentAccess = false
                    domStorageEnabled = false
                    @Suppress("DEPRECATION")
                    databaseEnabled = false
                    @Suppress("DEPRECATION")
                    allowFileAccessFromFileURLs = false
                    @Suppress("DEPRECATION")
                    allowUniversalAccessFromFileURLs = false
                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    useWideViewPort = false
                    loadWithOverviewMode = false
                }
                addJavascriptInterface(bridge, JS_BRIDGE_NAME)
                webChromeClient = object : WebChromeClient() {
                    override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean = true
                }
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView?,
                        request: WebResourceRequest?
                    ): Boolean {
                        val url = request?.url?.toString().orEmpty()
                        if (url == "about:blank" || url == "about:srcdoc") return false
                        if (url.startsWith("https://", ignoreCase = true) && isSafeExternalUrl(url)) {
                            latestOnOpenUrl?.invoke(url)
                        }
                        return true
                    }

                    override fun onRenderProcessGone(
                        view: WebView?,
                        detail: RenderProcessGoneDetail?
                    ): Boolean {
                        if (!disposedFlag[0]) {
                            mainHandler.post {
                                if (!disposedFlag[0]) {
                                    latestOnFailed()
                                }
                            }
                        }
                        return true
                    }
                }
                tag = PanelWebViewState(hostHtml, panelHeightDp, surfaceArgb)
                loadDataWithBaseURL("https://assets.hark.com/", hostHtml, "text/html", "utf-8", null)
                webViewHolder[0] = this
            }
        },
        update = { view ->
            val prev = view.tag as? PanelWebViewState
            val htmlChanged = prev == null || prev.hostHtml != hostHtml
            val heightChanged = prev == null || prev.heightDp != panelHeightDp
            val surfaceChanged = prev == null || prev.surfaceArgb != surfaceArgb
            if (surfaceChanged) {
                view.setBackgroundColor(surfaceArgb)
            }
            if (htmlChanged) {
                view.loadDataWithBaseURL("https://assets.hark.com/", hostHtml, "text/html", "utf-8", null)
            } else if (heightChanged) {
                view.evaluateJavascript("window.__harkSetHeight($panelHeightDp);", null)
            }
            if (heightChanged || surfaceChanged) {
                view.requestLayout()
                view.invalidate()
            }
            if (htmlChanged || heightChanged || surfaceChanged) {
                view.tag = PanelWebViewState(hostHtml, panelHeightDp, surfaceArgb)
            }
        },
        modifier = Modifier
            .fillMaxWidth()
            .height(panelHeightDp.dp)
    )
}

private fun unreachableAppResult(): JsonObject = buildJsonObject {
    put("ok", false)
    put("reason", "unreachable")
}

internal fun colorToOpaqueHex(argb: Int): String =
    String.format("#%06X", argb and 0x00FFFFFF)

internal fun sanitizePanelSurfaceHex(raw: String?): String {
    val trimmed = raw?.trim().orEmpty()
    return if (HEX_COLOR_REGEX.matches(trimmed)) trimmed else DEFAULT_PANEL_SURFACE_HEX
}

internal fun isFixPanelAction(action: SyncedSurfaceAction): Boolean {
    val id = action.id.trim().lowercase()
    val label = action.label.trim().lowercase()
    return id == "fix" ||
        id == "fix_panel" ||
        id == "fix-panel" ||
        label == "fix panel" ||
        label.startsWith("fix panel ")
}

internal fun visibleHarkPanelActions(
    actions: List<SyncedSurfaceAction>,
    livePanelActive: Boolean
): List<SyncedSurfaceAction> =
    if (livePanelActive) actions.filterNot(::isFixPanelAction) else actions

internal fun buildPanelStyleSheetEnvelope(
    reqId: JsonElement,
    cssText: String?
): JsonObject = buildJsonObject {
    put("kind", PANEL_FRAME_KIND)
    put("type", "styleSheet")
    put("id", reqId)
    val clean = cssText?.takeIf { it.isNotBlank() }
    if (clean != null) {
        put("text", clean)
    } else {
        put("text", JsonNull)
    }
}

internal fun buildPanelRenderEnvelope(
    panel: SyncedHarkPanel,
    colorScheme: String,
    nowMs: Long = System.currentTimeMillis()
): JsonObject = buildJsonObject {
    put("kind", PANEL_FRAME_KIND)
    put("type", "render")
    put(
        "render",
        buildJsonObject {
            put("body", panel.body)
            put("renderId", panel.renderId)
            put("colorScheme", colorScheme)
            put("variables", JsonObject(emptyMap()))
            panel.styleSheet?.let { ss ->
                put(
                    "styleSheet",
                    buildJsonObject {
                        put("sha", ss.sha)
                        put("url", ss.url)
                    }
                )
            }
            put("contentHorizontalPadding", 0)
            put("nowMs", nowMs)
            put("pendingActionIds", JsonArray(emptyList()))
            put("offline", false)
        }
    )
}

internal fun isAllowedHarkPanelHost(host: String?): Boolean {
    val lower = host?.lowercase() ?: return false
    return lower == "hark.com" || HARK_SUBDOMAIN_REGEX.matches(lower)
}

internal fun validateHarkPanelAssetUrl(raw: String?): String {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed.length > 2_048) return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    if (!parsed.scheme.equals("https", ignoreCase = true)) return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    if (!isAllowedHarkPanelHost(parsed.host)) return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    if (parsed.port != -1 && parsed.port != 443) return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    if (parsed.userInfo != null) return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    val path = parsed.rawPath.orEmpty()
    if (path.isEmpty() || path == "/") return SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL
    return trimmed
}

private fun escapeHtmlAttr(value: String): String = buildString(value.length + 16) {
    for (ch in value) {
        when (ch) {
            '&' -> append("&amp;")
            '"' -> append("&quot;")
            '\'' -> append("&#39;")
            '<' -> append("&lt;")
            '>' -> append("&gt;")
            else -> append(ch)
        }
    }
}

private fun safeJsJsonLiteral(jsonStr: String): String =
    jsonStr.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

internal fun buildHarkPanelHostHtml(
    frameScriptUrl: String?,
    surfaceHex: String = DEFAULT_PANEL_SURFACE_HEX
): String {
    val safeScriptUrl = validateHarkPanelAssetUrl(frameScriptUrl)
    val safeSurfaceHex = sanitizePanelSurfaceHex(surfaceHex)
    val escapedScriptUrl = escapeHtmlAttr(safeScriptUrl)
    val innerSrcDoc =
        "<!doctype html><html><head><meta charset=\"utf-8\"/>" +
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>" +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src https://assets.hark.com https://hark.com https://*.hark.com 'unsafe-eval'; style-src 'unsafe-inline'; img-src https: data:; connect-src 'none'; frame-src 'none';\"/>" +
            "<style>html,body{margin:0;padding:0;background:$safeSurfaceHex;overflow-x:hidden;}</style>" +
            "</head><body><div id=\"root\"></div><script src=\"$escapedScriptUrl\"></script></body></html>"
    val escapedSrcDoc = escapeHtmlAttr(innerSrcDoc)

    return """
        <!doctype html>
        <html>
        <head>
          <meta charset="utf-8"/>
          <meta name="viewport" content="width=device-width,initial-scale=1"/>
          <style>html,body{margin:0;padding:0;width:100%;height:100%;background:$safeSurfaceHex;overflow:hidden;}</style>
        </head>
        <body>
          <iframe id="pf" sandbox="allow-scripts" referrerpolicy="no-referrer" style="width:100%;height:100%;border:0;display:block;background:$safeSurfaceHex" srcdoc="$escapedSrcDoc"></iframe>
          <script>
          (function(){
            var KIND = "hark.panelFrame";
            window.__harkSetHeight = function(px) {
              var n = Number(px);
              if (!isFinite(n) || n <= 0) return;
              var h = Math.ceil(n) + "px";
              document.documentElement.style.height = h;
              document.body.style.height = h;
              var pf = document.getElementById("pf");
              if (pf) {
                pf.style.height = h;
              }
            };
            window.addEventListener("message", function(ev) {
              var pf = document.getElementById("pf");
              if (!pf || !pf.contentWindow || ev.source !== pf.contentWindow) return;
              var msg = ev.data;
              if (!msg || typeof msg !== "object" || msg.kind !== KIND) return;
              if (window.$JS_BRIDGE_NAME && typeof window.$JS_BRIDGE_NAME.onMessage === "function") {
                try { window.$JS_BRIDGE_NAME.onMessage(JSON.stringify(msg)); } catch (_) {}
              }
            });
            window.__harkDeliver = function(msg) {
              var pf = document.getElementById("pf");
              if (!pf || !pf.contentWindow) return;
              pf.contentWindow.postMessage(msg, "*");
            };
          })();
          </script>
        </body>
        </html>
    """.trimIndent()
}
