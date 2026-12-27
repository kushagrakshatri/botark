package com.qybaihe.botark.ui.components

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.graphics.Color as AndroidColor
import android.util.Base64
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.Image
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedFilePreviewResponse
import com.qybaihe.botark.model.isSafeExternalUrl
import com.qybaihe.botark.model.sanitizeExportFilename
import com.qybaihe.botark.service.TranscriptShare
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.ui.theme.brandColor
import com.qybaihe.botark.viewmodel.ArtifactPreviewState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

@Composable
fun ArtifactPreviewSheet(
    state: ArtifactPreviewState,
    onDismiss: () -> Unit,
    onRetry: () -> Unit
) {
    val palette = ArkColors.current
    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    val preview = state.preview
    val isDark = palette.canvas.luminance() < 0.5f

    var showHtmlSource by remember(state.title, preview?.html) { mutableStateOf(false) }
    var copied by remember(state.title, preview) { mutableStateOf(false) }
    var shareMessage by remember(state.title, preview) { mutableStateOf<String?>(null) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1800)
            copied = false
        }
    }
    LaunchedEffect(shareMessage) {
        if (shareMessage != null) {
            delay(2600)
            shareMessage = null
        }
    }

    val copyableText = remember(preview) {
        when (preview?.kind) {
            "html" -> preview.html ?: preview.text
            "markdown", "text" -> preview.text ?: preview.html
            else -> null
        }?.takeIf { it.isNotBlank() }
    }

    val openSafeUrl: (String) -> Unit = remember(uriHandler) {
        { url -> if (isSafeExternalUrl(url)) runCatching { uriHandler.openUri(url) } }
    }

    val triggerShare: () -> Unit = {
        if (preview != null) {
            scope.launch {
                val res = withContext(Dispatchers.IO) {
                    sharePreviewArtifact(context, preview, state.title, state.path)
                }
                res.onFailure {
                    shareMessage = it.message ?: tr("无法打开系统分享面板")
                }
            }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = true
        )
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(palette.canvas)
        ) {
            // Top bar
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .background(palette.surface)
                    .padding(horizontal = 14.dp, vertical = 10.dp)
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        text = preview?.name?.takeIf { it.isNotBlank() } ?: state.title,
                        fontSize = 15.sp,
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
                        ArtifactProviderPill(provider = state.provider)
                        val metaPill = preview?.let { formatKindMimePill(it) }
                            ?: state.mimeType?.takeIf { it.isNotBlank() }
                        if (!metaPill.isNullOrBlank()) {
                            Text(
                                text = metaPill,
                                fontSize = 10.sp,
                                fontFamily = ArkMonoFamily,
                                color = palette.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(palette.subtleFill)
                                    .padding(horizontal = 7.dp, vertical = 2.dp)
                            )
                        }
                    }
                }

                if (copyableText != null) {
                    HeaderIconAction(
                        icon = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = if (copied) tr("已复制") else tr("复制"),
                        tint = if (copied) palette.emerald else palette.textPrimary,
                        bg = if (copied) palette.emerald.copy(alpha = 0.14f) else palette.subtleFill,
                        onClick = {
                            TranscriptShare.copyToClipboard(context, state.title, copyableText)
                            copied = true
                        }
                    )
                }

                if (preview != null) {
                    HeaderIconAction(
                        icon = Icons.Rounded.Share,
                        contentDescription = tr("分享"),
                        tint = palette.textPrimary,
                        bg = palette.subtleFill,
                        onClick = triggerShare
                    )
                }

                HeaderIconAction(
                    icon = Icons.Rounded.Close,
                    contentDescription = tr("关闭"),
                    tint = palette.textPrimary,
                    bg = palette.subtleFill,
                    onClick = onDismiss
                )
            }

            // HTML Preview / Source mode switch bar
            if (preview?.kind == "html" && !preview.html.isNullOrBlank()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(palette.surface)
                        .padding(start = 14.dp, end = 14.dp, bottom = 10.dp)
                ) {
                    ModeTogglePill(
                        label = tr("预览"),
                        icon = Icons.Rounded.Visibility,
                        active = !showHtmlSource,
                        onClick = { showHtmlSource = false }
                    )
                    ModeTogglePill(
                        label = tr("源码"),
                        icon = Icons.Rounded.Code,
                        active = showHtmlSource,
                        onClick = { showHtmlSource = true }
                    )
                }
            }

            HorizontalDivider(thickness = 0.8.dp, color = palette.hairline)

            if (preview?.truncated == true) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(palette.amber.copy(alpha = 0.10f))
                        .padding(horizontal = 14.dp, vertical = 6.dp)
                ) {
                    Text(
                        text = tr("文件较大，当前展示已截断预览"),
                        fontSize = 11.5.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.amber
                    )
                }
            }

            shareMessage?.let { msg ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(palette.rose.copy(alpha = 0.10f))
                        .padding(horizontal = 14.dp, vertical = 6.dp)
                ) {
                    Text(
                        text = msg,
                        fontSize = 11.5.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.rose
                    )
                }
            }

            // Body
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
            ) {
                when {
                    state.loading -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                            modifier = Modifier.align(Alignment.Center)
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(28.dp),
                                strokeWidth = 2.6.dp,
                                color = palette.accent
                            )
                            Text(
                                text = tr("正在加载预览…"),
                                fontSize = 13.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textSecondary
                            )
                        }
                    }

                    state.error != null -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                            modifier = Modifier
                                .align(Alignment.Center)
                                .padding(horizontal = 32.dp)
                        ) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(54.dp)
                                    .clip(CircleShape)
                                    .background(palette.rose.copy(alpha = 0.10f))
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ErrorOutline,
                                    contentDescription = null,
                                    tint = palette.rose,
                                    modifier = Modifier.size(26.dp)
                                )
                            }
                            Text(
                                text = state.error,
                                fontSize = 13.5.sp,
                                lineHeight = 19.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textPrimary
                            )
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(palette.ink)
                                    .clickable(onClick = onRetry)
                                    .padding(horizontal = 16.dp, vertical = 9.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = null,
                                    tint = palette.onInk,
                                    modifier = Modifier.size(15.dp)
                                )
                                Text(
                                    text = tr("重试"),
                                    fontSize = 12.5.sp,
                                    fontFamily = ArkSansFamily,
                                    fontWeight = FontWeight.SemiBold,
                                    color = palette.onInk
                                )
                            }
                        }
                    }

                    preview != null -> {
                        when (preview.kind.lowercase()) {
                            "html" -> {
                                val htmlContent = preview.html ?: preview.text.orEmpty()
                                if (showHtmlSource) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .verticalScroll(rememberScrollState())
                                            .padding(14.dp)
                                    ) {
                                        val fenced = "```html\n$htmlContent\n```"
                                        MarkdownMessageBody(
                                            raw = fenced,
                                            textColor = palette.textPrimary,
                                            onOpenUrl = openSafeUrl
                                        )
                                    }
                                } else {
                                    ArtifactHtmlWebView(
                                        html = htmlContent,
                                        isDark = isDark,
                                        onOpenHttpsUrl = openSafeUrl,
                                        modifier = Modifier.fillMaxSize()
                                    )
                                }
                            }

                            "markdown" -> {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .verticalScroll(rememberScrollState())
                                        .padding(16.dp)
                                ) {
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(16.dp))
                                            .background(palette.surface)
                                            .border(0.8.dp, palette.hairline, RoundedCornerShape(16.dp))
                                            .padding(16.dp)
                                    ) {
                                        MarkdownMessageBody(
                                            raw = preview.text.orEmpty(),
                                            textColor = palette.textPrimary,
                                            onOpenUrl = openSafeUrl
                                        )
                                    }
                                }
                            }

                            "text" -> {
                                val textBody = preview.text.orEmpty()
                                val lang = inferLanguageLabel(preview.name, preview.mimeType)
                                Column(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .verticalScroll(rememberScrollState())
                                        .padding(14.dp)
                                ) {
                                    val shape = RoundedCornerShape(14.dp)
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(shape)
                                            .background(palette.surface)
                                            .border(0.8.dp, palette.hairline, shape)
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .background(palette.subtleFill)
                                                .padding(horizontal = 12.dp, vertical = 7.dp)
                                        ) {
                                            Text(
                                                text = lang.uppercase(),
                                                fontSize = 10.sp,
                                                fontFamily = ArkMonoFamily,
                                                fontWeight = FontWeight.Medium,
                                                color = palette.textSecondary
                                            )
                                            Spacer(Modifier.weight(1f))
                                            Text(
                                                text = "${textBody.length} chars",
                                                fontSize = 10.sp,
                                                fontFamily = ArkMonoFamily,
                                                color = palette.textTertiary
                                            )
                                        }
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .horizontalScroll(rememberScrollState())
                                                .padding(12.dp)
                                        ) {
                                            Text(
                                                text = textBody,
                                                fontSize = 12.2.sp,
                                                lineHeight = 18.sp,
                                                fontFamily = ArkMonoFamily,
                                                color = palette.textPrimary
                                            )
                                        }
                                    }
                                }
                            }

                            "image" -> {
                                val bitmap = remember(preview.dataBase64) {
                                    decodeRawBase64Image(preview.dataBase64)
                                }
                                if (bitmap != null) {
                                    Box(
                                        contentAlignment = Alignment.Center,
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .verticalScroll(rememberScrollState())
                                            .padding(16.dp)
                                    ) {
                                        Image(
                                            bitmap = bitmap,
                                            contentDescription = preview.name,
                                            contentScale = ContentScale.Fit,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .clip(RoundedCornerShape(16.dp))
                                                .border(0.8.dp, palette.hairline, RoundedCornerShape(16.dp))
                                        )
                                    }
                                } else {
                                    BinaryArtifactCard(
                                        preview = preview,
                                        onShare = triggerShare,
                                        modifier = Modifier.align(Alignment.Center)
                                    )
                                }
                            }

                            else -> {
                                BinaryArtifactCard(
                                    preview = preview,
                                    onShare = triggerShare,
                                    modifier = Modifier.align(Alignment.Center)
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HeaderIconAction(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    contentDescription: String,
    tint: Color,
    bg: Color,
    onClick: () -> Unit
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(bg)
            .clickable(onClick = onClick)
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = tint,
            modifier = Modifier.size(16.dp)
        )
    }
}

@Composable
private fun ModeTogglePill(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    active: Boolean,
    onClick: () -> Unit
) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(if (active) palette.ink else palette.subtleFill)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp)
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (active) palette.onInk else palette.textSecondary,
            modifier = Modifier.size(13.dp)
        )
        Text(
            text = label,
            fontSize = 11.5.sp,
            fontFamily = ArkSansFamily,
            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
            color = if (active) palette.onInk else palette.textPrimary
        )
    }
}

@Composable
private fun ArtifactProviderPill(provider: String) {
    val palette = ArkColors.current
    val isDark = palette.canvas.luminance() < 0.5f
    val (label, color, platform) = when (provider.lowercase()) {
        "hark" -> Triple("Hark", PlatformId.HARK.brandColor(), PlatformId.HARK)
        "muse" -> Triple("Muse", PlatformId.META_MUSE.brandColor(), PlatformId.META_MUSE)
        "grok" -> Triple("Grok", if (isDark) Color(0xFF9AA3B8) else PlatformId.GROK.brandColor(), PlatformId.GROK)
        "dot" -> Triple("Dot", PlatformId.DOT.brandColor(), PlatformId.DOT)
        "antigravity" -> Triple("Antigravity", PlatformId.ANTIGRAVITY.brandColor(), PlatformId.ANTIGRAVITY)
        else -> Triple("BotArk", palette.accent, null)
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(color.copy(alpha = 0.11f))
            .padding(horizontal = 7.dp, vertical = 2.dp)
    ) {
        if (platform != null) {
            PlatformIcon(platform = platform, size = 11.dp)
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
private fun BinaryArtifactCard(
    preview: SyncedFilePreviewResponse,
    onShare: () -> Unit,
    modifier: Modifier = Modifier
) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(20.dp)
    val approxSize = remember(preview.dataBase64) {
        preview.dataBase64?.takeIf { it.isNotBlank() }?.let { b64 ->
            val bytes = (b64.length * 3L) / 4L
            formatByteLabel(bytes)
        }
    }

    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = modifier
            .padding(horizontal = 28.dp)
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, shape)
            .padding(24.dp)
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(56.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(palette.accent.copy(alpha = 0.10f))
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.InsertDriveFile,
                contentDescription = null,
                tint = palette.accent,
                modifier = Modifier.size(28.dp)
            )
        }
        Text(
            text = preview.name.ifBlank { tr("二进制文件") },
            fontSize = 15.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textPrimary,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis
        )
        val details = listOfNotNull(
            preview.mimeType.takeIf { it.isNotBlank() },
            approxSize
        ).joinToString(" · ")
        if (details.isNotEmpty()) {
            Text(
                text = details,
                fontSize = 11.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textSecondary
            )
        }
        Text(
            text = tr("此文件暂不支持内嵌预览，可分享或使用其他应用打开。"),
            fontSize = 12.sp,
            lineHeight = 17.sp,
            fontFamily = ArkSansFamily,
            color = palette.textSecondary
        )
        Spacer(Modifier.height(4.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .clip(CircleShape)
                .background(palette.ink)
                .clickable(onClick = onShare)
                .padding(horizontal = 18.dp, vertical = 10.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Share,
                contentDescription = null,
                tint = palette.onInk,
                modifier = Modifier.size(15.dp)
            )
            Text(
                text = tr("分享 / 打开方式…"),
                fontSize = 12.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.onInk
            )
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun ArtifactHtmlWebView(
    html: String,
    isDark: Boolean,
    onOpenHttpsUrl: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val wrapped = remember(html, isDark) { wrapArtifactHtml(html, isDark) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    DisposableEffect(Unit) {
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
            WebView(ctx).apply {
                setBackgroundColor(if (isDark) AndroidColor.parseColor("#0D0E12") else AndroidColor.parseColor("#FAF8F5"))
                settings.apply {
                    javaScriptEnabled = true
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
                    builtInZoomControls = true
                    displayZoomControls = false
                }
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView?,
                        request: WebResourceRequest?
                    ): Boolean {
                        val url = request?.url?.toString().orEmpty()
                        if (url == "about:blank") return false
                        if (url.startsWith("https://", ignoreCase = true) && isSafeExternalUrl(url)) {
                            onOpenHttpsUrl(url)
                        }
                        // Block all non-https external navigation inside the artifact previewer.
                        return true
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
        modifier = modifier
    )
}

internal fun wrapArtifactHtml(rawHtml: String, isDark: Boolean): String {
    val trimmed = rawHtml.trim()
    val hasFullDoc = trimmed.startsWith("<!doctype", ignoreCase = true) ||
        trimmed.startsWith("<html", ignoreCase = true)
    if (hasFullDoc) {
        if (trimmed.contains("name=\"viewport\"", ignoreCase = true) ||
            trimmed.contains("name='viewport'", ignoreCase = true)
        ) {
            return trimmed
        }
        val headIdx = trimmed.indexOf("<head>", ignoreCase = true)
        if (headIdx >= 0) {
            val insertAt = headIdx + "<head>".length
            return trimmed.substring(0, insertAt) +
                "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">" +
                trimmed.substring(insertAt)
        }
        return trimmed
    }

    val bg = if (isDark) "#0D0E12" else "#FAF8F5"
    val fg = if (isDark) "#F8F7F4" else "#14151A"
    val card = if (isDark) "#161820" else "#FFFFFF"
    val border = if (isDark) "rgba(255,255,255,0.12)" else "rgba(28,25,23,0.10)"
    val accent = if (isDark) "#5B7BFF" else "#3B5BFF"

    return """
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <style>
            :root { color-scheme: ${if (isDark) "dark" else "light"}; }
            * { box-sizing: border-box; }
            html, body {
              margin: 0;
              padding: 14px;
              background: $bg;
              color: $fg;
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              font-size: 14px;
              line-height: 1.55;
              word-wrap: break-word;
            }
            img, svg, canvas, video { max-width: 100%; height: auto; }
            table { border-collapse: collapse; width: 100%; overflow-x: auto; display: block; }
            th, td { border: 1px solid $border; padding: 6px 10px; text-align: left; }
            pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
            pre { background: $card; border: 1px solid $border; border-radius: 10px; padding: 10px; overflow-x: auto; }
            a { color: $accent; }
          </style>
        </head>
        <body>$rawHtml</body>
        </html>
    """.trimIndent()
}

private fun decodeRawBase64Image(raw: String?): ImageBitmap? {
    if (raw.isNullOrBlank()) return null
    val part = raw.substringAfter(",", raw)
    return runCatching {
        val bytes = Base64.decode(part, Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
    }.getOrNull()
}

private fun formatKindMimePill(preview: SyncedFilePreviewResponse): String {
    val kindLabel = when (preview.kind.lowercase()) {
        "html" -> "HTML"
        "markdown" -> "Markdown"
        "image" -> tr("图片")
        "binary" -> preview.mimeType.substringAfter('/').uppercase().ifBlank { "FILE" }
        else -> inferLanguageLabel(preview.name, preview.mimeType).uppercase()
    }
    return kindLabel
}

private fun inferLanguageLabel(name: String, mimeType: String): String {
    val ext = name.substringAfterLast('.', "").lowercase()
    return when {
        ext in setOf("json", "yaml", "yml", "xml", "csv", "sql", "py", "ts", "tsx", "js", "jsx", "kt", "java", "swift", "go", "rs", "sh", "css", "html", "md") -> ext
        mimeType.contains("json", ignoreCase = true) -> "json"
        mimeType.contains("csv", ignoreCase = true) -> "csv"
        mimeType.contains("xml", ignoreCase = true) -> "xml"
        mimeType.contains("javascript", ignoreCase = true) -> "js"
        mimeType.contains("typescript", ignoreCase = true) -> "ts"
        mimeType.contains("markdown", ignoreCase = true) -> "md"
        else -> "text"
    }
}

private fun formatByteLabel(bytes: Long): String = when {
    bytes < 1024L -> "$bytes B"
    bytes < 1024L * 1024L -> String.format(java.util.Locale.US, "%.1f KB", bytes / 1024.0)
    else -> String.format(java.util.Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

private fun sharePreviewArtifact(
    context: Context,
    preview: SyncedFilePreviewResponse,
    fallbackTitle: String,
    sourcePath: String?
): Result<Unit> = runCatching {
    val dir = File(context.cacheDir, "exports").apply { mkdirs() }
    val defaultExt = when (preview.kind.lowercase()) {
        "html" -> "html"
        "markdown" -> "md"
        "image" -> preview.mimeType.substringAfter('/', "png").substringBefore(';').ifBlank { "png" }
        "text" -> "txt"
        else -> "bin"
    }
    val rawName = preview.name.ifBlank { "$fallbackTitle.$defaultExt" }
    val safeName = sanitizeExportFilename(rawName, "artifact.$defaultExt")
    val mime = preview.mimeType.substringBefore(';').trim().ifBlank {
        when (preview.kind.lowercase()) {
            "html" -> "text/html"
            "markdown" -> "text/markdown"
            "image" -> "image/png"
            "text" -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    val bytes: ByteArray? = when {
        !preview.dataBase64.isNullOrBlank() ->
            runCatching { Base64.decode(preview.dataBase64.substringAfter(",", preview.dataBase64), Base64.DEFAULT) }.getOrNull()
        preview.kind.equals("html", ignoreCase = true) && !preview.html.isNullOrBlank() ->
            preview.html.toByteArray(Charsets.UTF_8)
        !preview.text.isNullOrBlank() ->
            preview.text.toByteArray(Charsets.UTF_8)
        !preview.html.isNullOrBlank() ->
            preview.html.toByteArray(Charsets.UTF_8)
        else -> null
    }

    if (bytes != null) {
        val file = File(dir, safeName)
        file.writeBytes(bytes)
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = mime
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, safeName)
            clipData = ClipData.newRawUri(safeName, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(send, tr("分享")).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(chooser)
    } else if (isSafeExternalUrl(sourcePath)) {
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_SUBJECT, safeName)
            putExtra(Intent.EXTRA_TEXT, sourcePath!!)
        }
        val chooser = Intent.createChooser(send, tr("分享")).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(chooser)
    } else {
        throw IllegalStateException(tr("此文件需要从电脑端打开"))
    }
}
