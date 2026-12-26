package com.qybaihe.botark.ui.components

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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.DynamicForm
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Hotel
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.ShoppingBag
import androidx.compose.material.icons.rounded.ShoppingCart
import androidx.compose.material.icons.rounded.Slideshow
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.Storefront
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.Widgets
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.ParsedRichWidget
import com.qybaihe.botark.model.SyncedOptionWidget
import com.qybaihe.botark.model.extractSafeHtmlLinks
import com.qybaihe.botark.model.isSafeExternalUrl
import com.qybaihe.botark.model.parseSyncedRichWidgets
import com.qybaihe.botark.model.stripHtmlToPreviewText
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonObject
import java.net.URLEncoder
import java.util.Locale

data class RichArtifactPreviewRequest(
    val title: String,
    val path: String? = null,
    val mimeType: String? = null,
    val inlineText: String? = null,
    val inlineHtml: String? = null
)

@Composable
fun RichWidgetsSection(
    richWidgets: List<JsonObject>?,
    optionWidgets: List<SyncedOptionWidget>?,
    onSendOption: (String) -> Unit,
    onOpenUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
    onPreviewArtifact: ((RichArtifactPreviewRequest) -> Unit)? = null
) {
    val parsed = remember(richWidgets) { parseSyncedRichWidgets(richWidgets) }
    val options = remember(optionWidgets) {
        optionWidgets.orEmpty().filter { it.options.isNotEmpty() }
    }
    if (parsed.isEmpty() && options.isEmpty()) return

    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = modifier.fillMaxWidth()
    ) {
        parsed.forEach { widget ->
            when (widget) {
                is ParsedRichWidget.Markdown -> MarkdownWidgetCard(widget, onOpenUrl, onPreviewArtifact)
                is ParsedRichWidget.TextWithButton -> TextWithButtonWidgetCard(widget, onSendOption, onOpenUrl)
                is ParsedRichWidget.ShoppingResults -> ShoppingResultsWidgetCard(widget, onOpenUrl)
                is ParsedRichWidget.ShoppingCart -> ShoppingCartWidgetCard(widget)
                is ParsedRichWidget.HotelResults -> HotelResultsWidgetCard(widget, onOpenUrl)
                is ParsedRichWidget.LocalMap -> LocalMapWidgetCard(widget, onOpenUrl)
                is ParsedRichWidget.MarketplaceMap -> MarketplaceMapWidgetCard(widget, onOpenUrl)
                is ParsedRichWidget.GenericList -> GenericListWidgetCard(widget, onSendOption, onOpenUrl)
                is ParsedRichWidget.IdeaCards -> IdeaCardsWidgetCard(widget, onSendOption)
                is ParsedRichWidget.Slides -> SlidesWidgetCard(widget, onPreviewArtifact)
                is ParsedRichWidget.SessionCard -> SessionCardWidgetCard(widget, onOpenUrl)
                is ParsedRichWidget.GrokForm -> GrokFormWidgetCard(widget)
                is ParsedRichWidget.VoiceOptions -> VoiceOptionsWidgetCard(widget, onSendOption)
                is ParsedRichWidget.ImageOptions -> ImageOptionsWidgetCard(widget, onSendOption)
                is ParsedRichWidget.Html -> HtmlPreviewWidgetCard(
                    title = tr("HTML 预览"),
                    icon = Icons.Rounded.Code,
                    html = widget.html,
                    onOpenUrl = onOpenUrl,
                    onPreviewArtifact = onPreviewArtifact?.let { opener ->
                        {
                            opener(
                                RichArtifactPreviewRequest(
                                    title = tr("HTML 预览"),
                                    mimeType = "text/html",
                                    inlineHtml = widget.html
                                )
                            )
                        }
                    }
                )
                is ParsedRichWidget.GoogleSearch -> HtmlPreviewWidgetCard(
                    title = tr("Google 搜索"),
                    icon = Icons.Rounded.Search,
                    html = widget.html,
                    onOpenUrl = onOpenUrl,
                    onPreviewArtifact = null
                )
                is ParsedRichWidget.Unknown -> UnknownWidgetCard(widget, onOpenUrl)
            }
        }

        options.forEach { optionWidget ->
            OptionWidgetSection(widget = optionWidget, onSendOption = onSendOption)
        }
    }
}

@Composable
private fun WidgetCardSurface(
    modifier: Modifier = Modifier,
    borderColor: Color? = null,
    content: @Composable () -> Unit
) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(14.dp)
    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surface)
            .border(0.85.dp, borderColor ?: palette.hairline, shape)
            .padding(11.dp)
    ) {
        content()
    }
}

@Composable
private fun WidgetCardHeader(
    icon: ImageVector,
    title: String,
    iconTint: Color? = null,
    trailing: (@Composable () -> Unit)? = null
) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier.fillMaxWidth()
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = iconTint ?: palette.accent,
            modifier = Modifier.size(15.dp)
        )
        Text(
            text = title,
            fontSize = 12.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
        )
        trailing?.invoke()
    }
}

@Composable
private fun CopyPillButton(textToCopy: String) {
    val palette = ArkColors.current
    val clipboard = LocalClipboardManager.current
    var copied by remember(textToCopy) { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1800)
            copied = false
        }
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(if (copied) palette.emerald.copy(alpha = 0.14f) else palette.subtleFill)
            .clickable {
                clipboard.setText(AnnotatedString(textToCopy))
                copied = true
            }
            .padding(horizontal = 8.dp, vertical = 3.5.dp)
    ) {
        Icon(
            imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
            contentDescription = tr("复制"),
            tint = if (copied) palette.emerald else palette.textSecondary,
            modifier = Modifier.size(12.dp)
        )
        Text(
            text = if (copied) tr("已复制") else tr("复制"),
            fontSize = 10.5.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.Medium,
            color = if (copied) palette.emerald else palette.textSecondary
        )
    }
}

@Composable
private fun BadgePill(text: String, bg: Color, fg: Color) {
    Text(
        text = text,
        fontSize = 10.sp,
        fontFamily = ArkSansFamily,
        fontWeight = FontWeight.SemiBold,
        color = fg,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier
            .clip(CircleShape)
            .background(bg)
            .padding(horizontal = 7.dp, vertical = 2.5.dp)
    )
}

@Composable
private fun PreviewPillButton(onClick: () -> Unit) {
    val palette = ArkColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.5.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(palette.accent.copy(alpha = 0.11f))
            .clickable(onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 3.5.dp)
    ) {
        Icon(
            imageVector = Icons.Rounded.Visibility,
            contentDescription = tr("预览"),
            tint = palette.accent,
            modifier = Modifier.size(12.dp)
        )
        Text(
            text = tr("预览"),
            fontSize = 10.5.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.accent
        )
    }
}

@Composable
private fun MarkdownWidgetCard(
    widget: ParsedRichWidget.Markdown,
    onOpenUrl: (String) -> Unit,
    onPreviewArtifact: ((RichArtifactPreviewRequest) -> Unit)? = null
) {
    val palette = ArkColors.current
    val docTitle = widget.title?.takeIf { it.isNotBlank() }
        ?: widget.path?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
        ?: tr("Markdown 文档")
    val canPreview = onPreviewArtifact != null && (widget.markdown.isNotBlank() || !widget.path.isNullOrBlank())

    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.Description,
            title = docTitle,
            trailing = {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    if (canPreview) {
                        PreviewPillButton {
                            onPreviewArtifact?.invoke(
                                RichArtifactPreviewRequest(
                                    title = docTitle,
                                    path = widget.path,
                                    mimeType = "text/markdown",
                                    inlineText = widget.markdown.takeIf { it.isNotBlank() }
                                )
                            )
                        }
                    }
                    if (widget.markdown.isNotBlank()) {
                        CopyPillButton(textToCopy = widget.markdown)
                    }
                }
            }
        )
        if (!widget.path.isNullOrBlank()) {
            Text(
                text = widget.path,
                fontSize = 10.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textTertiary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
        if (widget.markdown.isNotBlank()) {
            HorizontalDivider(color = palette.hairline)
            MarkdownMessageBody(
                raw = widget.markdown,
                textColor = palette.textPrimary,
                onOpenUrl = onOpenUrl
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TextWithButtonWidgetCard(
    widget: ParsedRichWidget.TextWithButton,
    onSendOption: (String) -> Unit,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    WidgetCardSurface {
        if (widget.text.isNotBlank()) {
            MarkdownMessageBody(
                raw = widget.text,
                textColor = palette.textPrimary,
                onOpenUrl = onOpenUrl
            )
        }
        if (widget.buttons.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                widget.buttons.forEach { btn ->
                    val isUrl = isSafeExternalUrl(btn.url)
                    val isHarkConnect = btn.command?.startsWith("hark:connect:") == true
                    val primary = isUrl || isHarkConnect
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(if (primary) palette.accent else palette.subtleFill)
                            .border(
                                0.8.dp,
                                if (primary) palette.accent else palette.hairline,
                                CircleShape
                            )
                            .clickable {
                                when {
                                    isUrl -> onOpenUrl(btn.url!!.trim())
                                    isHarkConnect -> onOpenUrl("https://app.hark.com/settings/connected-accounts")
                                    else -> onSendOption(btn.actionText?.takeIf { it.isNotBlank() } ?: btn.label)
                                }
                            }
                            .padding(horizontal = 11.dp, vertical = 6.dp)
                    ) {
                        Text(
                            text = btn.label,
                            fontSize = 12.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.Medium,
                            color = if (primary) Color.White else palette.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        if (primary) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(12.dp)
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ShoppingResultsWidgetCard(
    widget: ParsedRichWidget.ShoppingResults,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    if (widget.products.isEmpty()) return
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.ShoppingBag,
            title = tr("商品推荐"),
            iconTint = palette.prismAmber
        )
        widget.products.take(12).forEachIndexed { idx, product ->
            if (idx > 0) HorizontalDivider(color = palette.hairline)
            val safeUrl = product.url?.takeIf { isSafeExternalUrl(it) }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .then(if (safeUrl != null) Modifier.clickable { onOpenUrl(safeUrl) } else Modifier)
                    .padding(vertical = 3.dp)
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = product.name,
                        fontSize = 12.8.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (!product.retailer.isNullOrBlank()) {
                        Text(
                            text = product.retailer,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                if (!product.price.isNullOrBlank()) {
                    BadgePill(
                        text = product.price,
                        bg = palette.emerald.copy(alpha = 0.12f),
                        fg = palette.emerald
                    )
                }
                if (safeUrl != null) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                        contentDescription = tr("打开链接"),
                        tint = palette.accent,
                        modifier = Modifier.size(14.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun ShoppingCartWidgetCard(widget: ParsedRichWidget.ShoppingCart) {
    val palette = ArkColors.current
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.ShoppingCart,
            title = widget.retailerName?.takeIf { it.isNotBlank() } ?: tr("购物车"),
            iconTint = palette.prismAmber
        )
        widget.items.forEachIndexed { idx, item ->
            if (idx > 0) HorizontalDivider(color = palette.hairline)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = "${item.quantity} × ${item.name}",
                    fontSize = 12.5.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textPrimary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                if (!item.linePrice.isNullOrBlank()) {
                    Text(
                        text = item.linePrice,
                        fontSize = 12.sp,
                        fontFamily = ArkMonoFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textSecondary
                    )
                }
            }
        }
        if (!widget.subtotal.isNullOrBlank()) {
            HorizontalDivider(color = palette.hairline)
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = tr("小计"),
                    fontSize = 12.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textSecondary,
                    modifier = Modifier.weight(1f)
                )
                Text(
                    text = widget.subtotal,
                    fontSize = 13.sp,
                    fontFamily = ArkMonoFamily,
                    fontWeight = FontWeight.Bold,
                    color = palette.textPrimary
                )
            }
        }
    }
}

@Composable
private fun HotelResultsWidgetCard(
    widget: ParsedRichWidget.HotelResults,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    if (widget.hotels.isEmpty()) return
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.Hotel,
            title = tr("酒店推荐"),
            iconTint = palette.prismBlue
        )
        widget.hotels.take(12).forEachIndexed { idx, hotel ->
            if (idx > 0) HorizontalDivider(color = palette.hairline)
            val safeUrl = hotel.url?.takeIf { isSafeExternalUrl(it) }
            Column(
                verticalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .then(if (safeUrl != null) Modifier.clickable { onOpenUrl(safeUrl) } else Modifier)
                    .padding(vertical = 2.dp)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = hotel.name,
                        fontSize = 12.8.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    if (!hotel.rating.isNullOrBlank()) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.amber.copy(alpha = 0.14f))
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Star,
                                contentDescription = null,
                                tint = palette.amber,
                                modifier = Modifier.size(11.dp)
                            )
                            Text(
                                text = hotel.rating,
                                fontSize = 10.sp,
                                fontFamily = ArkMonoFamily,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.amber
                            )
                        }
                    }
                    if (!hotel.price.isNullOrBlank()) {
                        BadgePill(
                            text = hotel.price,
                            bg = palette.emerald.copy(alpha = 0.12f),
                            fg = palette.emerald
                        )
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (!hotel.location.isNullOrBlank()) {
                        Text(
                            text = hotel.location,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                    } else {
                        Spacer(Modifier.weight(1f))
                    }
                    if (safeUrl != null) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(3.dp)
                        ) {
                            Text(
                                text = tr("打开链接"),
                                fontSize = 10.5.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = FontWeight.Medium,
                                color = palette.accent
                            )
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                contentDescription = null,
                                tint = palette.accent,
                                modifier = Modifier.size(11.dp)
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun buildGoogleMapsUrl(name: String, latitude: Double?, longitude: Double?): String {
    val query = if (latitude != null && longitude != null) {
        String.format(Locale.US, "%.6f,%.6f", latitude, longitude)
    } else {
        URLEncoder.encode(name, "UTF-8")
    }
    return "https://www.google.com/maps/search/?api=1&query=$query"
}

@Composable
private fun LocalMapWidgetCard(
    widget: ParsedRichWidget.LocalMap,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.LocationOn,
            title = tr("地点列表"),
            iconTint = palette.prismTeal
        )
        widget.places.take(12).forEachIndexed { idx, place ->
            if (idx > 0) HorizontalDivider(color = palette.hairline)
            val mapsUrl = buildGoogleMapsUrl(place.name, place.latitude, place.longitude)
            val coordsText = if (place.latitude != null && place.longitude != null) {
                String.format(Locale.US, "%.4f, %.4f", place.latitude, place.longitude)
            } else {
                null
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .clickable { onOpenUrl(mapsUrl) }
                    .padding(vertical = 3.dp)
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = place.name,
                        fontSize = 12.8.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    val meta = listOfNotNull(place.category, coordsText).joinToString(" · ")
                    if (meta.isNotEmpty()) {
                        Text(
                            text = meta,
                            fontSize = 10.5.sp,
                            fontFamily = if (place.category == null) ArkMonoFamily else ArkSansFamily,
                            color = palette.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                BadgePill(
                    text = tr("在地图中查看"),
                    bg = palette.accent.copy(alpha = 0.10f),
                    fg = palette.accent
                )
            }
        }
        if (widget.places.isEmpty() && !widget.html.isNullOrBlank()) {
            val preview = remember(widget.html) { stripHtmlToPreviewText(widget.html, maxChars = 400) }
            if (preview.isNotEmpty()) {
                Text(
                    text = preview,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary
                )
            }
        }
    }
}

@Composable
private fun MarketplaceMapWidgetCard(
    widget: ParsedRichWidget.MarketplaceMap,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    if (widget.listings.isEmpty()) return
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.Storefront,
            title = tr("市集列表"),
            iconTint = palette.prismTeal
        )
        widget.listings.take(12).forEachIndexed { idx, listing ->
            if (idx > 0) HorizontalDivider(color = palette.hairline)
            val targetUrl = listing.url?.takeIf { isSafeExternalUrl(it) }
                ?: if (listing.latitude != null && listing.longitude != null) {
                    buildGoogleMapsUrl(listing.name, listing.latitude, listing.longitude)
                } else {
                    null
                }
            val coordsText = if (listing.latitude != null && listing.longitude != null) {
                String.format(Locale.US, "%.4f, %.4f", listing.latitude, listing.longitude)
            } else {
                null
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .then(if (targetUrl != null) Modifier.clickable { onOpenUrl(targetUrl) } else Modifier)
                    .padding(vertical = 3.dp)
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = listing.name,
                        fontSize = 12.8.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (coordsText != null) {
                        Text(
                            text = coordsText,
                            fontSize = 10.5.sp,
                            fontFamily = ArkMonoFamily,
                            color = palette.textSecondary
                        )
                    }
                }
                if (!listing.price.isNullOrBlank()) {
                    BadgePill(
                        text = listing.price,
                        bg = palette.emerald.copy(alpha = 0.12f),
                        fg = palette.emerald
                    )
                }
                if (targetUrl != null) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                        contentDescription = tr("打开链接"),
                        tint = palette.accent,
                        modifier = Modifier.size(14.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun GenericListWidgetCard(
    widget: ParsedRichWidget.GenericList,
    onSendOption: (String) -> Unit,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    if (widget.items.isEmpty()) return
    WidgetCardSurface {
        if (!widget.title.isNullOrBlank()) {
            WidgetCardHeader(icon = Icons.Rounded.Widgets, title = widget.title)
        }
        widget.items.forEachIndexed { idx, item ->
            if (idx > 0) HorizontalDivider(color = palette.hairline)
            val safeUrl = item.url?.takeIf { isSafeExternalUrl(it) }
            val sendText = item.sendText?.takeIf { it.isNotBlank() }
            val onRowClick: (() -> Unit)? = when {
                safeUrl != null -> ({ onOpenUrl(safeUrl) })
                sendText != null -> ({ onSendOption(sendText) })
                else -> null
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .then(if (onRowClick != null) Modifier.clickable(onClick = onRowClick) else Modifier)
                    .padding(vertical = 3.dp)
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = item.title,
                        fontSize = 12.8.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textPrimary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (!item.subtitle.isNullOrBlank()) {
                        Text(
                            text = item.subtitle,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                if (safeUrl != null) {
                    BadgePill(
                        text = tr("打开"),
                        bg = palette.accent.copy(alpha = 0.10f),
                        fg = palette.accent
                    )
                } else if (sendText != null) {
                    BadgePill(
                        text = tr("发送"),
                        bg = palette.subtleFill,
                        fg = palette.textPrimary
                    )
                }
            }
        }
    }
}

@Composable
private fun IdeaCardsWidgetCard(
    widget: ParsedRichWidget.IdeaCards,
    onSendOption: (String) -> Unit
) {
    val palette = ArkColors.current
    if (widget.cards.isEmpty()) return
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.AutoAwesome,
            title = tr("推荐任务"),
            iconTint = palette.prismViolet
        )
        widget.cards.forEachIndexed { idx, card ->
            if (idx > 0) HorizontalDivider(color = palette.hairline)
            val promptToSend = card.prompt?.takeIf { it.isNotBlank() } ?: card.title
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = card.title,
                        fontSize = 12.8.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (!card.subtitle.isNullOrBlank()) {
                        Text(
                            text = card.subtitle,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.ink)
                        .clickable { onSendOption(promptToSend) }
                        .padding(horizontal = 10.dp, vertical = 5.5.dp)
                ) {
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
    }
}

@Composable
private fun SlidesWidgetCard(
    widget: ParsedRichWidget.Slides,
    onPreviewArtifact: ((RichArtifactPreviewRequest) -> Unit)? = null
) {
    val palette = ArkColors.current
    val canPreview = onPreviewArtifact != null && (!widget.path.isNullOrBlank() || widget.slug.isNotBlank())
    val openPreview: () -> Unit = {
        onPreviewArtifact?.invoke(
            RichArtifactPreviewRequest(
                title = widget.label,
                path = widget.path?.takeIf { it.isNotBlank() } ?: widget.slug.takeIf { it.isNotBlank() },
                mimeType = "text/html"
            )
        )
    }
    WidgetCardSurface(
        modifier = if (canPreview) Modifier.clickable(onClick = openPreview) else Modifier
    ) {
        WidgetCardHeader(
            icon = Icons.Rounded.Slideshow,
            title = widget.label,
            iconTint = palette.prismViolet,
            trailing = {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    if (canPreview) {
                        PreviewPillButton(onClick = openPreview)
                    }
                    BadgePill(
                        text = tr("幻灯片"),
                        bg = palette.prismViolet.copy(alpha = 0.12f),
                        fg = palette.prismViolet
                    )
                }
            }
        )
        val meta = listOfNotNull(
            widget.slug.takeIf { it.isNotBlank() },
            widget.path?.takeIf { it.isNotBlank() }
        ).joinToString(" · ")
        if (meta.isNotEmpty()) {
            Text(
                text = meta,
                fontSize = 10.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun SessionCardWidgetCard(
    widget: ParsedRichWidget.SessionCard,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    val (icon, typeLabel, tint) = when (widget.cardType) {
        "computer" -> Triple(Icons.Rounded.Computer, tr("电脑会话"), palette.prismViolet)
        "vault" -> Triple(Icons.Rounded.Key, tr("保险库"), palette.amber)
        else -> Triple(Icons.Rounded.Language, tr("浏览器会话"), palette.prismBlue)
    }
    val safeUrl = widget.url?.takeIf { isSafeExternalUrl(it) }

    WidgetCardSurface {
        WidgetCardHeader(
            icon = icon,
            title = widget.title,
            iconTint = tint,
            trailing = {
                val badge = widget.status?.takeIf { it.isNotBlank() } ?: typeLabel
                BadgePill(text = badge, bg = tint.copy(alpha = 0.12f), fg = tint)
            }
        )
        if (!widget.subtitle.isNullOrBlank()) {
            Text(
                text = widget.subtitle,
                fontSize = 12.sp,
                lineHeight = 17.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary
            )
        }
        if (safeUrl != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.accent.copy(alpha = 0.10f))
                    .clickable { onOpenUrl(safeUrl) }
                    .padding(horizontal = 10.dp, vertical = 5.dp)
            ) {
                Text(
                    text = widget.actionLabel?.takeIf { it.isNotBlank() } ?: tr("打开链接"),
                    fontSize = 11.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.accent
                )
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                    contentDescription = null,
                    tint = palette.accent,
                    modifier = Modifier.size(12.dp)
                )
            }
        }
    }
}

@Composable
private fun GrokFormWidgetCard(widget: ParsedRichWidget.GrokForm) {
    val palette = ArkColors.current
    val statusBg = if (widget.submitted) palette.emerald.copy(alpha = 0.12f) else palette.amber.copy(alpha = 0.14f)
    val statusFg = if (widget.submitted) palette.emerald else palette.amber
    val statusText = if (widget.submitted) tr("已提交") else tr("请在电脑端填写")

    WidgetCardSurface(borderColor = if (!widget.submitted) palette.amber.copy(alpha = 0.35f) else null) {
        WidgetCardHeader(
            icon = Icons.Rounded.DynamicForm,
            title = widget.title?.takeIf { it.isNotBlank() } ?: tr("表单"),
            iconTint = statusFg,
            trailing = { BadgePill(text = statusText, bg = statusBg, fg = statusFg) }
        )
        if (!widget.subtitle.isNullOrBlank()) {
            Text(
                text = widget.subtitle,
                fontSize = 11.5.sp,
                lineHeight = 16.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary
            )
        }
        if (widget.fields.isNotEmpty()) {
            HorizontalDivider(color = palette.hairline)
            Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                widget.fields.forEach { field ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = if (field.required) "${field.label} *" else field.label,
                                fontSize = 12.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = FontWeight.Medium,
                                color = palette.textPrimary
                            )
                            val detail = buildList {
                                field.placeholder?.takeIf { it.isNotBlank() }?.let { add(it) }
                                if (field.options.isNotEmpty()) add(field.options.joinToString(" / "))
                            }.joinToString(" · ")
                            if (detail.isNotEmpty()) {
                                Text(
                                    text = detail,
                                    fontSize = 10.5.sp,
                                    fontFamily = ArkSansFamily,
                                    color = palette.textTertiary,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                        if (field.secret) {
                            BadgePill(
                                text = tr("密钥字段"),
                                bg = palette.amber.copy(alpha = 0.12f),
                                fg = palette.amber
                            )
                        } else if (field.required) {
                            BadgePill(
                                text = tr("必填"),
                                bg = palette.subtleFill,
                                fg = palette.textSecondary
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VoiceOptionsWidgetCard(
    widget: ParsedRichWidget.VoiceOptions,
    onSendOption: (String) -> Unit
) {
    val palette = ArkColors.current
    if (widget.voices.isEmpty()) return
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.GraphicEq,
            title = tr("语音选项"),
            iconTint = palette.prismViolet
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            widget.voices.forEach { voice ->
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (voice.selected) palette.accent.copy(alpha = 0.12f) else palette.subtleFill)
                        .border(
                            0.85.dp,
                            if (voice.selected) palette.accent else palette.hairline,
                            CircleShape
                        )
                        .clickable { onSendOption(voice.name) }
                        .padding(horizontal = 10.dp, vertical = 5.5.dp)
                ) {
                    if (voice.selected) {
                        Icon(
                            imageVector = Icons.Rounded.Check,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(12.dp)
                        )
                    }
                    Text(
                        text = voice.name,
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = if (voice.selected) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (voice.selected) palette.accent else palette.textPrimary
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ImageOptionsWidgetCard(
    widget: ParsedRichWidget.ImageOptions,
    onSendOption: (String) -> Unit
) {
    val palette = ArkColors.current
    if (widget.images.isEmpty()) return
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.Image,
            title = tr("图片选项"),
            iconTint = palette.prismBlue,
            trailing = if (widget.multiSelect) {
                { BadgePill(text = tr("多选"), bg = palette.subtleFill, fg = palette.textSecondary) }
            } else null
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            widget.images.take(12).forEachIndexed { idx, img ->
                val picked = (widget.selectedPath != null && widget.selectedPath == img.path) ||
                    idx in widget.selectedIndices
                val label = img.path.substringAfterLast('/').ifBlank { "#${idx + 1}" }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (picked) palette.accent.copy(alpha = 0.12f) else palette.subtleFill)
                        .border(
                            0.85.dp,
                            if (picked) palette.accent else palette.hairline,
                            RoundedCornerShape(10.dp)
                        )
                        .clickable { onSendOption(label) }
                        .padding(horizontal = 9.dp, vertical = 5.5.dp)
                ) {
                    if (picked) {
                        Icon(
                            imageVector = Icons.Rounded.Check,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(12.dp)
                        )
                    }
                    Text(
                        text = label,
                        fontSize = 11.5.sp,
                        fontFamily = ArkMonoFamily,
                        fontWeight = if (picked) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (picked) palette.accent else palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HtmlPreviewWidgetCard(
    title: String,
    icon: ImageVector,
    html: String,
    onOpenUrl: (String) -> Unit,
    onPreviewArtifact: (() -> Unit)? = null
) {
    val palette = ArkColors.current
    val previewText = remember(html) { stripHtmlToPreviewText(html, maxChars = 1600) }
    val links = remember(html) { extractSafeHtmlLinks(html, limit = 8) }
    var expanded by remember(html) { mutableStateOf(false) }

    WidgetCardSurface {
        WidgetCardHeader(
            icon = icon,
            title = title,
            trailing = {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    if (onPreviewArtifact != null && html.isNotBlank()) {
                        PreviewPillButton(onClick = onPreviewArtifact)
                    }
                    val copySource = previewText.ifBlank { html }
                    if (copySource.isNotBlank()) {
                        CopyPillButton(textToCopy = copySource)
                    }
                }
            }
        )
        if (previewText.isNotEmpty()) {
            Text(
                text = previewText,
                fontSize = 12.2.sp,
                lineHeight = 17.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = if (expanded) Int.MAX_VALUE else 6,
                overflow = TextOverflow.Ellipsis
            )
            if (previewText.length > 260 || previewText.count { it == '\n' } >= 5) {
                Text(
                    text = if (expanded) tr("收起") else tr("展开更多"),
                    fontSize = 11.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent,
                    modifier = Modifier.clickable { expanded = !expanded }
                )
            }
        } else if (links.isEmpty()) {
            Text(
                text = tr("无纯文本预览"),
                fontSize = 11.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textTertiary
            )
        }
        if (links.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                links.forEach { link ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.accent.copy(alpha = 0.09f))
                            .border(0.7.dp, palette.accent.copy(alpha = 0.25f), CircleShape)
                            .clickable { onOpenUrl(link.url) }
                            .padding(horizontal = 9.dp, vertical = 4.5.dp)
                    ) {
                        Text(
                            text = link.label,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.Medium,
                            color = palette.accent,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(11.dp)
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun UnknownWidgetCard(
    widget: ParsedRichWidget.Unknown,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    val safeUrl = widget.url?.takeIf { isSafeExternalUrl(it) }
    WidgetCardSurface {
        WidgetCardHeader(
            icon = Icons.Rounded.Widgets,
            title = widget.title?.takeIf { it.isNotBlank() } ?: widget.kind,
            iconTint = palette.textSecondary,
            trailing = {
                BadgePill(text = widget.kind, bg = palette.subtleFill, fg = palette.textSecondary)
            }
        )
        if (widget.summary.isNotBlank() && widget.summary != widget.title) {
            Text(
                text = widget.summary,
                fontSize = 12.2.sp,
                lineHeight = 17.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary
            )
        }
        if (safeUrl != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.accent.copy(alpha = 0.10f))
                    .clickable { onOpenUrl(safeUrl) }
                    .padding(horizontal = 9.dp, vertical = 4.5.dp)
            ) {
                Text(
                    text = tr("打开链接"),
                    fontSize = 11.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent
                )
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                    contentDescription = null,
                    tint = palette.accent,
                    modifier = Modifier.size(11.dp)
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OptionWidgetSection(
    widget: SyncedOptionWidget,
    onSendOption: (String) -> Unit
) {
    val palette = ArkColors.current
    val selected = widget.selectedText?.trim()?.takeIf { it.isNotEmpty() }

    Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.fillMaxWidth()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            widget.options.forEachIndexed { idx, label ->
                val wireValue = widget.optionValues?.getOrNull(idx)?.takeIf { it.isNotBlank() } ?: label
                val isSelected = selected != null && (selected == label || selected == wireValue)
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (isSelected) palette.accent.copy(alpha = 0.14f) else palette.surface)
                        .border(
                            width = if (isSelected) 1.1.dp else 0.85.dp,
                            color = if (isSelected) palette.accent else palette.hairline,
                            shape = CircleShape
                        )
                        .clickable { onSendOption(wireValue) }
                        .padding(horizontal = 12.dp, vertical = 7.dp)
                ) {
                    if (isSelected) {
                        Icon(
                            imageVector = Icons.Rounded.Check,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(13.dp)
                        )
                    }
                    Text(
                        text = label,
                        fontSize = 12.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (isSelected) palette.accent else palette.textPrimary
                    )
                }
            }
        }
        if (!widget.customInputPlaceholder.isNullOrBlank()) {
            Spacer(Modifier.width(2.dp))
            Text(
                text = widget.customInputPlaceholder,
                fontSize = 10.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textTertiary
            )
        }
    }
}
