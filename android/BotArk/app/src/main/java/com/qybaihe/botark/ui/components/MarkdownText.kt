package com.qybaihe.botark.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ContentCopy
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
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.isSafeExternalUrl
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import kotlinx.coroutines.delay

/** Lightweight Markdown -> AnnotatedString renderer kept exported for backwards compatibility. */
private val legacyInlineRegex =
    Regex("(\\*\\*[^*\\n]+\\*\\*|~~[^~\\n]+~~|`[^`\\n]+`|\\*[^*\\n]+\\*|\\[[^\\]\\n]+\\]\\([^)\\n]+\\))")

fun renderMarkdown(raw: String): AnnotatedString = buildAnnotatedString {
    val lines = raw.replace("\r\n", "\n").split('\n')
    var inCode = false
    var codeLines = mutableListOf<String>()
    fun flushCode() {
        if (codeLines.isEmpty()) return
        val block = codeLines.joinToString("\n")
        withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(block) }
        codeLines = mutableListOf()
        append('\n')
    }
    fun appendInline(text: String) {
        var last = 0
        for (m in legacyInlineRegex.findAll(text)) {
            if (m.range.first > last) append(text.substring(last, m.range.first))
            val tok = m.value
            when {
                tok.startsWith("**") && tok.endsWith("**") ->
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(tok.substring(2, tok.length - 2)) }
                tok.startsWith("~~") && tok.endsWith("~~") ->
                    withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { append(tok.substring(2, tok.length - 2)) }
                tok.startsWith("`") && tok.endsWith("`") ->
                    withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(tok.substring(1, tok.length - 1)) }
                tok.startsWith("*") && tok.endsWith("*") ->
                    withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(tok.substring(1, tok.length - 1)) }
                tok.startsWith("[") && tok.contains("](") -> {
                    val close = tok.indexOf("](")
                    val label = tok.substring(1, close)
                    val url = tok.substring(close + 2, tok.length - 1)
                    withStyle(SpanStyle(textDecoration = TextDecoration.Underline)) { append(label) }
                    if (label != url) append(" ($url)")
                }
                else -> append(tok)
            }
            last = m.range.last + 1
        }
        if (last < text.length) append(text.substring(last))
    }

    for (line in lines) {
        val trimmed = line.trimStart()
        if (trimmed.startsWith("```")) {
            if (inCode) {
                flushCode()
                inCode = false
            } else {
                inCode = true
            }
            continue
        }
        if (inCode) {
            codeLines.add(line)
            continue
        }
        if (trimmed.startsWith("#")) {
            val heading = trimmed.trimStart('#').trimStart()
            withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { appendInline(heading) }
            append('\n')
            continue
        }
        val bullet = trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("+ ")
        if (bullet) {
            append("• ")
            appendInline(trimmed.substring(2))
        } else {
            appendInline(line)
        }
        append('\n')
    }
    if (inCode) flushCode()
}

// --- Pure Kotlin Block-Level Markdown Parser ---

data class MarkdownListItem(
    val marker: String,
    val text: String,
    val indentLevel: Int = 0
)

sealed interface MarkdownBlock {
    data class Heading(val level: Int, val text: String) : MarkdownBlock
    data class Paragraph(val text: String) : MarkdownBlock
    data class CodeBlock(val language: String?, val code: String) : MarkdownBlock
    data class BlockQuote(val lines: List<String>) : MarkdownBlock
    data class Table(val headers: List<String>, val rows: List<List<String>>) : MarkdownBlock
    data class ListBlock(val ordered: Boolean, val items: List<MarkdownListItem>) : MarkdownBlock
    data object HorizontalRule : MarkdownBlock
}

private val FENCE_START_REGEX = Regex("^\\s*(`{3,}|~{3,})\\s*([^\\s`~]*)\\s*$")
private val HEADING_REGEX = Regex("^\\s*(#{1,6})\\s+(.+?)\\s*#*$")
private val HORIZONTAL_RULE_REGEX = Regex("^\\s*(?:(?:-\\s*){3,}|(?:\\*\\s*){3,}|(?:_\\s*){3,})$")
private val BLOCKQUOTE_REGEX = Regex("^\\s*> ?(.*)$")
private val UNORDERED_LIST_REGEX = Regex("^(\\s*)[-*+]\\s+(.*)$")
private val ORDERED_LIST_REGEX = Regex("^(\\s*)(\\d+)[.)]\\s+(.*)$")
private val TABLE_SEP_CELL_REGEX = Regex("^:?-{1,}:?$")

private fun splitTableCells(line: String): List<String> {
    var s = line.trim()
    if (s.startsWith("|")) s = s.substring(1)
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.dropLast(1)
    val cells = mutableListOf<String>()
    val cur = StringBuilder()
    var i = 0
    while (i < s.length) {
        val ch = s[i]
        if (ch == '\\' && i + 1 < s.length && s[i + 1] == '|') {
            cur.append('|')
            i += 2
        } else if (ch == '|') {
            cells.add(cur.toString().trim())
            cur.clear()
            i += 1
        } else {
            cur.append(ch)
            i += 1
        }
    }
    cells.add(cur.toString().trim())
    return cells
}

private fun isTableSeparatorLine(line: String, expectedCols: Int): Boolean {
    if (!line.contains('-')) return false
    val trimmed = line.trim()
    if (!trimmed.contains('|') && expectedCols > 1) return false
    val cells = splitTableCells(trimmed)
    if (cells.isEmpty()) return false
    if (expectedCols > 1 && cells.size < 2) return false
    return cells.all { it.isNotEmpty() && TABLE_SEP_CELL_REGEX.matches(it) }
}

private fun isTableStart(lines: List<String>, index: Int): Boolean {
    if (index + 1 >= lines.size) return false
    val headerLine = lines[index]
    if (!headerLine.contains('|')) return false
    val headers = splitTableCells(headerLine)
    if (headers.size < 2 && !headerLine.trim().startsWith("|")) return false
    if (headers.all { it.isEmpty() }) return false
    return isTableSeparatorLine(lines[index + 1], headers.size)
}

/**
 * Parses a Markdown string into structured block-level elements:
 * tables, fenced code blocks, blockquotes, headings, lists, horizontal rules, and paragraphs.
 */
fun parseMarkdownBlocks(raw: String): List<MarkdownBlock> {
    val normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    val lines = normalized.split('\n')
    val blocks = mutableListOf<MarkdownBlock>()
    var i = 0

    while (i < lines.size) {
        val line = lines[i]
        if (line.isBlank()) {
            i++
            continue
        }

        // 1. Fenced code block (```lang ... ``` or ~~~lang ... ~~~)
        val fenceMatch = FENCE_START_REGEX.matchEntire(line)
        if (fenceMatch != null) {
            val fence = fenceMatch.groupValues[1]
            val fenceChar = fence[0]
            val fenceLen = fence.length
            val lang = fenceMatch.groupValues[2].trim().takeIf { it.isNotEmpty() }
            val codeLines = mutableListOf<String>()
            i++
            while (i < lines.size) {
                val closeTrimmed = lines[i].trim()
                if (closeTrimmed.length >= fenceLen && closeTrimmed.all { it == fenceChar }) {
                    i++
                    break
                }
                codeLines.add(lines[i])
                i++
            }
            blocks.add(MarkdownBlock.CodeBlock(language = lang, code = codeLines.joinToString("\n")))
            continue
        }

        // 2. Markdown table (header + separator + rows)
        if (isTableStart(lines, i)) {
            val headers = splitTableCells(lines[i])
            i += 2 // skip header and separator
            val rows = mutableListOf<List<String>>()
            while (i < lines.size) {
                val rowLine = lines[i]
                if (rowLine.isBlank() || !rowLine.contains('|')) break
                if (FENCE_START_REGEX.matches(rowLine) || HEADING_REGEX.matches(rowLine)) break
                val rawCells = splitTableCells(rowLine)
                val normalizedRow = List(headers.size) { col -> rawCells.getOrElse(col) { "" } }
                rows.add(normalizedRow)
                i++
            }
            blocks.add(MarkdownBlock.Table(headers = headers, rows = rows))
            continue
        }

        // 3. Heading (# .. ######)
        val headingMatch = HEADING_REGEX.matchEntire(line)
        if (headingMatch != null) {
            val level = headingMatch.groupValues[1].length
            val text = headingMatch.groupValues[2].trim()
            blocks.add(MarkdownBlock.Heading(level = level, text = text))
            i++
            continue
        }

        // 4. Horizontal rule (---, ***, ___)
        if (HORIZONTAL_RULE_REGEX.matches(line)) {
            blocks.add(MarkdownBlock.HorizontalRule)
            i++
            continue
        }

        // 5. Blockquote (> ...)
        val quoteMatch = BLOCKQUOTE_REGEX.matchEntire(line)
        if (quoteMatch != null) {
            val quoteLines = mutableListOf<String>()
            while (i < lines.size) {
                val m = BLOCKQUOTE_REGEX.matchEntire(lines[i]) ?: break
                quoteLines.add(m.groupValues[1])
                i++
            }
            blocks.add(MarkdownBlock.BlockQuote(lines = quoteLines))
            continue
        }

        // 6. Unordered list (-, *, +)
        if (UNORDERED_LIST_REGEX.matches(line)) {
            val items = mutableListOf<MarkdownListItem>()
            while (i < lines.size) {
                val m = UNORDERED_LIST_REGEX.matchEntire(lines[i]) ?: break
                val indent = m.groupValues[1].length / 2
                items.add(MarkdownListItem(marker = "•", text = m.groupValues[2], indentLevel = indent))
                i++
            }
            blocks.add(MarkdownBlock.ListBlock(ordered = false, items = items))
            continue
        }

        // 7. Ordered list (1. / 1))
        if (ORDERED_LIST_REGEX.matches(line)) {
            val items = mutableListOf<MarkdownListItem>()
            while (i < lines.size) {
                val m = ORDERED_LIST_REGEX.matchEntire(lines[i]) ?: break
                val indent = m.groupValues[1].length / 2
                items.add(
                    MarkdownListItem(
                        marker = "${m.groupValues[2]}.",
                        text = m.groupValues[3],
                        indentLevel = indent
                    )
                )
                i++
            }
            blocks.add(MarkdownBlock.ListBlock(ordered = true, items = items))
            continue
        }

        // 8. Paragraph
        val paraLines = mutableListOf<String>()
        while (i < lines.size) {
            val cur = lines[i]
            if (cur.isBlank()) break
            if (paraLines.isNotEmpty() && (
                    FENCE_START_REGEX.matches(cur) ||
                    isTableStart(lines, i) ||
                    HEADING_REGEX.matches(cur) ||
                    HORIZONTAL_RULE_REGEX.matches(cur) ||
                    BLOCKQUOTE_REGEX.matches(cur) ||
                    UNORDERED_LIST_REGEX.matches(cur) ||
                    ORDERED_LIST_REGEX.matches(cur)
                )
            ) {
                break
            }
            paraLines.add(cur)
            i++
        }
        if (paraLines.isNotEmpty()) {
            blocks.add(MarkdownBlock.Paragraph(text = paraLines.joinToString("\n")))
        }
    }

    return blocks
}

// --- Rich Inline Formatting (Bold, Italic, Strikethrough, Inline Code, Tappable Links) ---

private val RICH_INLINE_REGEX = Regex(
    """(`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s\n]+)\)|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|(?<!\*)\*([^*\n]+)\*(?!\*)|(?<!\w)_([^_\n]+)_(?!\w)|https?://[^\s<>()\[\]"']+)"""
)

private fun trimTrailingUrlPunctuation(rawUrl: String): Pair<String, String> {
    var end = rawUrl.length
    while (end > 0) {
        val last = rawUrl[end - 1]
        if (last in charArrayOf('.', ',', ';', ':', '!', '?')) {
            end--
        } else if (last == ')' && rawUrl.substring(0, end).count { it == '(' } < rawUrl.substring(0, end).count { it == ')' }) {
            end--
        } else {
            break
        }
    }
    return rawUrl.substring(0, end) to rawUrl.substring(end)
}

/**
 * Builds an [AnnotatedString] supporting bold, italic, strikethrough, inline code,
 * markdown `[label](url)` links, and bare `https://` URLs with clickable [LinkAnnotation.Url].
 */
fun buildInlineMarkdownAnnotatedString(
    text: String,
    linkColor: Color,
    codeBgColor: Color,
    codeFontFamily: FontFamily = FontFamily.Monospace,
    onOpenUrl: ((String) -> Unit)? = null
): AnnotatedString = buildAnnotatedString {
    appendStyledInline(
        text = text,
        linkColor = linkColor,
        codeBgColor = codeBgColor,
        codeFontFamily = codeFontFamily,
        onOpenUrl = onOpenUrl,
        allowLinks = true
    )
}

private fun AnnotatedString.Builder.appendStyledInline(
    text: String,
    linkColor: Color,
    codeBgColor: Color,
    codeFontFamily: FontFamily,
    onOpenUrl: ((String) -> Unit)?,
    allowLinks: Boolean
) {
    var last = 0
    for (m in RICH_INLINE_REGEX.findAll(text)) {
        if (m.range.first > last) append(text.substring(last, m.range.first))
        val tok = m.value
        when {
            tok.startsWith("`") && tok.endsWith("`") && tok.length >= 2 -> {
                withStyle(
                    SpanStyle(
                        fontFamily = codeFontFamily,
                        background = codeBgColor,
                        fontSize = 12.5.sp
                    )
                ) {
                    append(tok.substring(1, tok.length - 1))
                }
            }
            tok.startsWith("[") && m.groupValues[2].isNotEmpty() && m.groupValues[3].isNotEmpty() -> {
                val label = m.groupValues[2]
                val url = m.groupValues[3]
                if (allowLinks && isSafeExternalUrl(url)) {
                    val annotation = LinkAnnotation.Url(
                        url = url,
                        styles = TextLinkStyles(
                            style = SpanStyle(
                                color = linkColor,
                                textDecoration = TextDecoration.Underline,
                                fontWeight = FontWeight.Medium
                            )
                        ),
                        linkInteractionListener = onOpenUrl?.let { opener -> { opener(url) } }
                    )
                    withLink(annotation) {
                        appendStyledInline(label, linkColor, codeBgColor, codeFontFamily, onOpenUrl, allowLinks = false)
                    }
                } else {
                    withStyle(SpanStyle(textDecoration = TextDecoration.Underline)) {
                        append(label)
                    }
                }
            }
            tok.startsWith("***") && tok.endsWith("***") && tok.length > 6 -> {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold, fontStyle = FontStyle.Italic)) {
                    append(m.groupValues[4])
                }
            }
            tok.startsWith("**") && tok.endsWith("**") && tok.length > 4 -> {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                    appendStyledInline(m.groupValues[5], linkColor, codeBgColor, codeFontFamily, onOpenUrl, allowLinks)
                }
            }
            tok.startsWith("__") && tok.endsWith("__") && tok.length > 4 -> {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                    appendStyledInline(m.groupValues[6], linkColor, codeBgColor, codeFontFamily, onOpenUrl, allowLinks)
                }
            }
            tok.startsWith("~~") && tok.endsWith("~~") && tok.length > 4 -> {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                    appendStyledInline(m.groupValues[7], linkColor, codeBgColor, codeFontFamily, onOpenUrl, allowLinks)
                }
            }
            tok.startsWith("*") && tok.endsWith("*") && tok.length > 2 -> {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    append(m.groupValues[8])
                }
            }
            tok.startsWith("_") && tok.endsWith("_") && tok.length > 2 -> {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    append(m.groupValues[9])
                }
            }
            tok.startsWith("http://", ignoreCase = true) || tok.startsWith("https://", ignoreCase = true) -> {
                val (cleanUrl, trailing) = trimTrailingUrlPunctuation(tok)
                if (allowLinks && isSafeExternalUrl(cleanUrl)) {
                    val annotation = LinkAnnotation.Url(
                        url = cleanUrl,
                        styles = TextLinkStyles(
                            style = SpanStyle(
                                color = linkColor,
                                textDecoration = TextDecoration.Underline
                            )
                        ),
                        linkInteractionListener = onOpenUrl?.let { opener -> { opener(cleanUrl) } }
                    )
                    withLink(annotation) {
                        append(cleanUrl)
                    }
                    if (trailing.isNotEmpty()) append(trailing)
                } else {
                    append(tok)
                }
            }
            else -> append(tok)
        }
        last = m.range.last + 1
    }
    if (last < text.length) append(text.substring(last))
}

// --- Composable Block-Level Markdown Renderer ---

@Composable
fun MarkdownMessageBody(
    raw: String,
    textColor: Color,
    modifier: Modifier = Modifier,
    onOpenUrl: ((String) -> Unit)? = null
) {
    val palette = ArkColors.current
    val uriHandler = LocalUriHandler.current
    val openUrl: (String) -> Unit = remember(onOpenUrl, uriHandler) {
        { url ->
            if (isSafeExternalUrl(url)) {
                if (onOpenUrl != null) {
                    onOpenUrl(url)
                } else {
                    runCatching { uriHandler.openUri(url) }
                }
            }
        }
    }

    val isOnDarkSurface = textColor.luminance() > 0.5f
    val linkColor = if (isOnDarkSurface) Color(0xFF93B4FF) else palette.accent
    val codeBgColor = if (isOnDarkSurface) Color.White.copy(alpha = 0.14f) else palette.subtleFill
    val blocks = remember(raw) { parseMarkdownBlocks(raw) }

    Column(
        verticalArrangement = Arrangement.spacedBy(7.dp),
        modifier = modifier
    ) {
        blocks.forEach { block ->
            when (block) {
                is MarkdownBlock.Heading -> {
                    val fontSize = when (block.level) {
                        1 -> 17.sp
                        2 -> 15.5.sp
                        3 -> 14.5.sp
                        else -> 13.8.sp
                    }
                    val lineHeight = when (block.level) {
                        1 -> 23.sp
                        2 -> 21.5.sp
                        3 -> 20.5.sp
                        else -> 19.5.sp
                    }
                    val weight = if (block.level <= 2) FontWeight.Bold else FontWeight.SemiBold
                    val formatted = remember(block.text, linkColor, codeBgColor) {
                        buildInlineMarkdownAnnotatedString(
                            text = block.text,
                            linkColor = linkColor,
                            codeBgColor = codeBgColor,
                            codeFontFamily = ArkMonoFamily,
                            onOpenUrl = openUrl
                        )
                    }
                    Text(
                        text = formatted,
                        fontSize = fontSize,
                        lineHeight = lineHeight,
                        fontFamily = ArkSansFamily,
                        fontWeight = weight,
                        color = textColor
                    )
                }

                is MarkdownBlock.Paragraph -> {
                    val formatted = remember(block.text, linkColor, codeBgColor) {
                        buildInlineMarkdownAnnotatedString(
                            text = block.text,
                            linkColor = linkColor,
                            codeBgColor = codeBgColor,
                            codeFontFamily = ArkMonoFamily,
                            onOpenUrl = openUrl
                        )
                    }
                    Text(
                        text = formatted,
                        fontSize = 13.8.sp,
                        lineHeight = 20.5.sp,
                        fontFamily = ArkSansFamily,
                        color = textColor
                    )
                }

                is MarkdownBlock.CodeBlock -> {
                    MarkdownCodeBlockCard(
                        language = block.language,
                        code = block.code,
                        textColor = textColor,
                        isOnDarkSurface = isOnDarkSurface
                    )
                }

                is MarkdownBlock.BlockQuote -> {
                    val quoteBg = if (isOnDarkSurface) Color.White.copy(alpha = 0.08f) else palette.accent.copy(alpha = 0.06f)
                    val barColor = if (isOnDarkSurface) Color(0xFF93B4FF) else palette.accent
                    val joined = block.lines.joinToString("\n")
                    val formatted = remember(joined, linkColor, codeBgColor) {
                        buildInlineMarkdownAnnotatedString(
                            text = joined,
                            linkColor = linkColor,
                            codeBgColor = codeBgColor,
                            codeFontFamily = ArkMonoFamily,
                            onOpenUrl = openUrl
                        )
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(IntrinsicSize.Min)
                            .clip(RoundedCornerShape(9.dp))
                            .background(quoteBg)
                    ) {
                        Box(
                            modifier = Modifier
                                .width(3.dp)
                                .fillMaxHeight()
                                .background(barColor)
                        )
                        Text(
                            text = formatted,
                            fontSize = 13.2.sp,
                            lineHeight = 19.5.sp,
                            fontFamily = ArkSansFamily,
                            color = textColor.copy(alpha = 0.90f),
                            modifier = Modifier
                                .weight(1f)
                                .padding(horizontal = 10.dp, vertical = 7.dp)
                        )
                    }
                }

                is MarkdownBlock.Table -> {
                    MarkdownTableCard(
                        headers = block.headers,
                        rows = block.rows,
                        textColor = textColor,
                        linkColor = linkColor,
                        codeBgColor = codeBgColor,
                        isOnDarkSurface = isOnDarkSurface,
                        onOpenUrl = openUrl
                    )
                }

                is MarkdownBlock.ListBlock -> {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        block.items.forEach { item ->
                            val formatted = remember(item.text, linkColor, codeBgColor) {
                                buildInlineMarkdownAnnotatedString(
                                    text = item.text,
                                    linkColor = linkColor,
                                    codeBgColor = codeBgColor,
                                    codeFontFamily = ArkMonoFamily,
                                    onOpenUrl = openUrl
                                )
                            }
                            Row(
                                verticalAlignment = Alignment.Top,
                                modifier = Modifier.padding(start = (item.indentLevel.coerceAtMost(3) * 12).dp)
                            ) {
                                Text(
                                    text = item.marker,
                                    fontSize = 13.5.sp,
                                    lineHeight = 20.sp,
                                    fontFamily = if (block.ordered) ArkMonoFamily else ArkSansFamily,
                                    fontWeight = FontWeight.SemiBold,
                                    color = textColor.copy(alpha = 0.72f),
                                    modifier = Modifier.padding(end = 6.dp)
                                )
                                Text(
                                    text = formatted,
                                    fontSize = 13.8.sp,
                                    lineHeight = 20.sp,
                                    fontFamily = ArkSansFamily,
                                    color = textColor,
                                    modifier = Modifier.weight(1f, fill = false)
                                )
                            }
                        }
                    }
                }

                MarkdownBlock.HorizontalRule -> {
                    HorizontalDivider(
                        thickness = 0.8.dp,
                        color = if (isOnDarkSurface) Color.White.copy(alpha = 0.20f) else palette.hairline,
                        modifier = Modifier.padding(vertical = 2.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun MarkdownCodeBlockCard(
    language: String?,
    code: String,
    textColor: Color,
    isOnDarkSurface: Boolean
) {
    val palette = ArkColors.current
    val clipboard = LocalClipboardManager.current
    var copied by remember(code) { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1800)
            copied = false
        }
    }

    val cardBg = if (isOnDarkSurface) Color.Black.copy(alpha = 0.28f) else palette.canvas
    val headerBg = if (isOnDarkSurface) Color.White.copy(alpha = 0.08f) else palette.subtleFill
    val borderColor = if (isOnDarkSurface) Color.White.copy(alpha = 0.18f) else palette.hairline
    val mutedColor = if (isOnDarkSurface) textColor.copy(alpha = 0.75f) else palette.textSecondary
    val shape = RoundedCornerShape(11.dp)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(cardBg)
            .border(0.8.dp, borderColor, shape)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .background(headerBg)
                .padding(horizontal = 10.dp, vertical = 5.5.dp)
        ) {
            Text(
                text = (language?.takeIf { it.isNotBlank() } ?: "CODE").uppercase(),
                fontSize = 10.sp,
                fontFamily = ArkMonoFamily,
                fontWeight = FontWeight.Medium,
                color = mutedColor,
                modifier = Modifier.weight(1f)
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(CircleShape)
                    .background(if (copied) palette.emerald.copy(alpha = 0.16f) else Color.Transparent)
                    .clickable {
                        clipboard.setText(AnnotatedString(code))
                        copied = true
                    }
                    .padding(horizontal = 7.dp, vertical = 2.5.dp)
            ) {
                Icon(
                    imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                    contentDescription = tr("复制"),
                    tint = if (copied) palette.emerald else mutedColor,
                    modifier = Modifier.size(12.dp)
                )
                Text(
                    text = if (copied) tr("已复制") else tr("复制"),
                    fontSize = 10.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = if (copied) palette.emerald else mutedColor
                )
            }
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 8.dp)
        ) {
            Text(
                text = code,
                fontSize = 12.sp,
                lineHeight = 17.5.sp,
                fontFamily = ArkMonoFamily,
                color = textColor
            )
        }
    }
}

@Composable
private fun MarkdownTableCard(
    headers: List<String>,
    rows: List<List<String>>,
    textColor: Color,
    linkColor: Color,
    codeBgColor: Color,
    isOnDarkSurface: Boolean,
    onOpenUrl: (String) -> Unit
) {
    val palette = ArkColors.current
    val borderColor = if (isOnDarkSurface) Color.White.copy(alpha = 0.22f) else palette.hairline
    val headerBg = if (isOnDarkSurface) Color.White.copy(alpha = 0.12f) else palette.subtleFill
    val stripeBg = if (isOnDarkSurface) Color.White.copy(alpha = 0.04f) else palette.canvas.copy(alpha = 0.65f)
    val shape = RoundedCornerShape(10.dp)

    val colWidths = remember(headers, rows) {
        headers.indices.map { col ->
            val maxLen = maxOf(
                headers[col].length,
                rows.maxOfOrNull { it.getOrElse(col) { "" }.length } ?: 0
            )
            (maxLen * 7.5f + 24f).dp.coerceIn(76.dp, 210.dp)
        }
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .border(0.8.dp, borderColor, shape)
            .horizontalScroll(rememberScrollState())
    ) {
        Column(modifier = Modifier.width(IntrinsicSize.Max)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(headerBg)
            ) {
                headers.forEachIndexed { col, header ->
                    val formatted = remember(header, linkColor, codeBgColor) {
                        buildInlineMarkdownAnnotatedString(
                            text = header,
                            linkColor = linkColor,
                            codeBgColor = codeBgColor,
                            codeFontFamily = ArkMonoFamily,
                            onOpenUrl = onOpenUrl
                        )
                    }
                    Text(
                        text = formatted,
                        fontSize = 12.sp,
                        lineHeight = 16.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Bold,
                        color = textColor,
                        modifier = Modifier
                            .width(colWidths[col])
                            .padding(horizontal = 9.dp, vertical = 7.dp)
                    )
                }
            }
            rows.forEachIndexed { rowIdx, row ->
                HorizontalDivider(thickness = 0.7.dp, color = borderColor)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(if (rowIdx % 2 == 1) stripeBg else Color.Transparent)
                ) {
                    headers.indices.forEach { col ->
                        val cell = row.getOrElse(col) { "" }
                        val formatted = remember(cell, linkColor, codeBgColor) {
                            buildInlineMarkdownAnnotatedString(
                                text = cell,
                                linkColor = linkColor,
                                codeBgColor = codeBgColor,
                                codeFontFamily = ArkMonoFamily,
                                onOpenUrl = onOpenUrl
                            )
                        }
                        Text(
                            text = formatted,
                            fontSize = 12.sp,
                            lineHeight = 16.5.sp,
                            fontFamily = ArkSansFamily,
                            color = textColor,
                            modifier = Modifier
                                .width(colWidths[col])
                                .padding(horizontal = 9.dp, vertical = 6.5.dp)
                        )
                    }
                }
            }
        }
    }
}
