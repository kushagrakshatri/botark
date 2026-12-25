package com.qybaihe.botark.model

/**
 * Pure-Kotlin port of the desktop composer prompt-template helpers
 * (`src/shared/promptTemplates.ts`): slash trigger parsing, bounded fuzzy
 * matching, `{{variable}}` extraction and single-pass filling. Templates are
 * plain text inserted into a composer draft — never auto-sent.
 */

const val PROMPT_TEMPLATE_MAX_COUNT = 200
const val PROMPT_TEMPLATE_VARIABLE_NAME_MAX = 64
const val PROMPT_TEMPLATE_VARIABLE_VALUE_MAX_BYTES = 64 * 1024
const val PROMPT_CURSOR_VARIABLE = "cursor"

/** Body prefix scanned during fuzzy matching so large libraries stay cheap to filter. */
private const val SEARCH_BODY_SCAN_CHARS = 2_048

/** Auto-filled from composer context; never prompted for in the variable fill form. */
private val PROMPT_CONTEXT_VARIABLES = setOf("date", "bot", "clipboard")

data class SlashQuery(
    val query: String,
    val replaceStart: Int,
    val replaceEnd: Int
)

data class PromptTemplateContext(
    val date: String? = null,
    val botName: String? = null,
    val clipboard: String? = null
)

data class PromptTemplateFillResult(
    val text: String,
    /** UTF-16 offset for the composer caret: the first `{{cursor}}`, else the end of [text]. */
    val cursorOffset: Int,
    /** User variables absent from `values`; their `{{name}}` spans are kept verbatim. */
    val missing: List<String>
)

data class PromptTemplateInsertion(
    val text: String,
    val caret: Int
)

private fun isLetterMarkNumber(cp: Int): Boolean {
    val type = Character.getType(cp)
    return Character.isLetter(cp) ||
        Character.isDigit(cp) ||
        type == Character.OTHER_NUMBER.toInt() ||
        type == Character.LETTER_NUMBER.toInt() ||
        type == Character.NON_SPACING_MARK.toInt() ||
        type == Character.COMBINING_SPACING_MARK.toInt() ||
        type == Character.ENCLOSING_MARK.toInt()
}

private fun isBidiControl(cp: Int): Boolean =
    cp == 0x061C || cp == 0x200E || cp == 0x200F ||
        cp in 0x202A..0x202E || cp in 0x2066..0x2069

private fun isTriggerChar(c: Char): Boolean =
    isLetterMarkNumber(c.code) || c == '_' || c == '-'

/**
 * Find a `/query` token at the start of the composer or after whitespace that
 * touches [caret]. Ignores URLs (`https://…`), paths (`src/foo`, `./a`) and
 * mid-word slashes (`x/review`). Regex-free linear scan.
 */
fun parseSlashQuery(text: String, caret: Int): SlashQuery? {
    if (caret <= 0 || caret > text.length) return null
    var suffixEnd = caret
    while (suffixEnd < text.length && !text[suffixEnd].isWhitespace()) {
        if (!isTriggerChar(text[suffixEnd])) return null
        suffixEnd++
    }
    var slashIdx = caret - 1
    while (slashIdx >= 0 && isTriggerChar(text[slashIdx])) {
        slashIdx--
    }
    if (slashIdx < 0 || text[slashIdx] != '/') return null
    if (slashIdx > 0 && !text[slashIdx - 1].isWhitespace()) return null
    return SlashQuery(
        query = text.substring(slashIdx + 1, caret),
        replaceStart = slashIdx,
        replaceEnd = suffixEnd
    )
}

fun normalizePromptTrigger(value: String): String =
    value.trim().trimStart('/').lowercase()

fun normalizePromptSearchQuery(query: String): String =
    normalizePromptTrigger(query)

/**
 * Validate a placeholder name (already stripped of `{{` / `}}`). Allows Unicode
 * letters, marks and numbers plus `_`, `-`, `.` and inner spaces; rejects empty,
 * control characters, braces and over-long names.
 */
fun normalizePromptVariableName(raw: String): String {
    val name = raw.trim()
    if (name.isEmpty()) return ""
    val codePoints = name.codePoints().toArray()
    if (codePoints.size > PROMPT_TEMPLATE_VARIABLE_NAME_MAX) return ""
    for ((index, cp) in codePoints.withIndex()) {
        if (Character.isISOControl(cp) || isBidiControl(cp)) return ""
        val valid = if (index == 0) {
            isLetterMarkNumber(cp) || cp == '_'.code
        } else {
            isLetterMarkNumber(cp) || cp == '_'.code || cp == ' '.code || cp == '.'.code || cp == '-'.code
        }
        if (!valid) return ""
    }
    return name
}

/** Truncate on a code-point boundary so the UTF-8 encoding fits within [maxBytes]. */
fun clampPromptTextBytes(text: String, maxBytes: Int): String {
    if (maxBytes <= 0) return ""
    if (text.toByteArray(Charsets.UTF_8).size <= maxBytes) return text
    val out = StringBuilder()
    var bytes = 0
    var index = 0
    while (index < text.length) {
        val cp = text.codePointAt(index)
        val chunk = String(Character.toChars(cp))
        val size = chunk.toByteArray(Charsets.UTF_8).size
        if (bytes + size > maxBytes) break
        out.append(chunk)
        bytes += size
        index += Character.charCount(cp)
    }
    return out.toString()
}

internal sealed interface PromptToken {
    data class Text(val value: String) : PromptToken
    data object Cursor : PromptToken
    data class Context(val name: String) : PromptToken
    data class Variable(val name: String) : PromptToken
}

/**
 * Single-pass scanner (no backtracking regex). `\{{` emits a literal `{{`;
 * unclosed `{{`, empty `{{ }}` and invalid names stay literal; in nested
 * `{{a{{b}}` the outer `{{` is literal and the inner `{{b}}` is parsed.
 */
internal fun tokenizePromptTemplate(body: String): List<PromptToken> {
    val tokens = mutableListOf<PromptToken>()
    val text = StringBuilder()
    fun flush() {
        if (text.isNotEmpty()) {
            tokens.add(PromptToken.Text(text.toString()))
            text.setLength(0)
        }
    }
    var pos = 0
    while (pos < body.length) {
        val open = body.indexOf("{{", pos)
        if (open < 0) {
            text.append(body, pos, body.length)
            break
        }
        text.append(body, pos, open)
        if (text.isNotEmpty() && text[text.length - 1] == '\\') {
            text.setLength(text.length - 1)
            text.append("{{")
            pos = open + 2
            continue
        }
        val close = body.indexOf("}}", open + 2)
        if (close < 0) {
            text.append(body, open, body.length)
            break
        }
        val raw = body.substring(open + 2, close)
        if (raw.contains("{{")) {
            text.append("{{")
            pos = open + 2
            continue
        }
        val name = normalizePromptVariableName(raw)
        if (name.isEmpty()) {
            text.append(body, open, close + 2)
            pos = close + 2
            continue
        }
        flush()
        when {
            name == PROMPT_CURSOR_VARIABLE -> tokens.add(PromptToken.Cursor)
            name in PROMPT_CONTEXT_VARIABLES -> tokens.add(PromptToken.Context(name))
            else -> tokens.add(PromptToken.Variable(name))
        }
        pos = close + 2
    }
    flush()
    return tokens
}

/** Unique user-fillable `{{variable}}` names in first-appearance order (reserved names excluded). */
fun extractPromptTemplateVariables(body: String): List<String> {
    val seen = LinkedHashSet<String>()
    for (token in tokenizePromptTemplate(body)) {
        if (token is PromptToken.Variable) seen.add(token.name)
    }
    return seen.toList()
}

/** True when [body] contains an unescaped `{{clipboard}}` / `{{ clipboard }}` token. */
fun promptTemplateUsesClipboard(body: String): Boolean =
    tokenizePromptTemplate(body).any { it is PromptToken.Context && it.name == "clipboard" }

/**
 * Substitute variables and context tokens in one pass. Substituted values are
 * never re-scanned, so a value containing `{{cursor}}` or `$&` stays plain text.
 */
fun fillPromptTemplate(
    body: String,
    values: Map<String, String> = emptyMap(),
    context: PromptTemplateContext = PromptTemplateContext()
): PromptTemplateFillResult {
    val out = StringBuilder()
    var cursorOffset: Int? = null
    val missing = mutableListOf<String>()
    for (token in tokenizePromptTemplate(body)) {
        when (token) {
            is PromptToken.Text -> out.append(token.value)
            PromptToken.Cursor -> if (cursorOffset == null) cursorOffset = out.length
            is PromptToken.Context -> out.append(
                when (token.name) {
                    "date" -> context.date.orEmpty()
                    "bot" -> context.botName.orEmpty()
                    "clipboard" -> context.clipboard.orEmpty()
                    else -> ""
                }
            )
            is PromptToken.Variable -> {
                val value = values[token.name]
                if (value != null || token.name in values) {
                    out.append(clampPromptTextBytes(value.orEmpty(), PROMPT_TEMPLATE_VARIABLE_VALUE_MAX_BYTES))
                } else {
                    missing.add(token.name)
                    out.append("{{").append(token.name).append("}}")
                }
            }
        }
    }
    val text = out.toString()
    return PromptTemplateFillResult(
        text = text,
        cursorOffset = cursorOffset ?: text.length,
        missing = missing
    )
}

/** Replace the active `/query` token in [baseText] with [filled]; never sends. */
fun insertPromptTemplate(
    baseText: String,
    slash: SlashQuery,
    filled: PromptTemplateFillResult
): PromptTemplateInsertion {
    val start = slash.replaceStart.coerceIn(0, baseText.length)
    val end = slash.replaceEnd.coerceIn(start, baseText.length)
    val text = baseText.substring(0, start) + filled.text + baseText.substring(end)
    val caret = (start + filled.cursorOffset).coerceIn(start, start + filled.text.length)
    return PromptTemplateInsertion(text = text, caret = caret)
}

/** Regex-free subsequence test (safe for any user input, including `.*+?[]()\` and CJK). */
fun isFuzzySubsequence(field: String, query: String): Boolean {
    if (query.isEmpty()) return true
    var qi = 0
    var i = 0
    while (i < field.length && qi < query.length) {
        if (field[i] == query[qi]) qi++
        i++
    }
    return qi == query.length
}

private fun isWordBoundary(c: Char): Boolean =
    c.isWhitespace() || c == '-' || c == '_' || c == '.' || c == '/'

/** Higher is tighter; rewards consecutive runs and word-boundary starts. */
private fun subsequenceQuality(haystack: String, needle: String): Int {
    var qi = 0
    var score = 0
    var previous = -2
    var i = 0
    while (i < haystack.length && qi < needle.length) {
        if (haystack[i] != needle[qi]) {
            i++
            continue
        }
        score += if (i == previous + 1) 3 else 1
        if (i == 0 || isWordBoundary(haystack[i - 1])) score += 2
        previous = i
        qi++
        i++
    }
    return score
}

private data class RankedTemplate(
    val template: SyncedPromptTemplate,
    val tier: Int,
    val quality: Int,
    val index: Int
)

/**
 * Rank templates for a slash query. Tiers: exact trigger > trigger prefix >
 * substring (trigger/title/description/category/body) > subsequence. Within a
 * tier: tighter subsequence, then original order. Pure string scanning (no
 * user-built RegExp), bounded by [limit] and a 2 KiB body window.
 */
fun filterPromptTemplates(
    templates: List<SyncedPromptTemplate>,
    query: String,
    limit: Int = PROMPT_TEMPLATE_MAX_COUNT
): List<SyncedPromptTemplate> {
    val term = normalizePromptSearchQuery(query)
    val max = limit.coerceIn(0, PROMPT_TEMPLATE_MAX_COUNT)
    if (max == 0) return emptyList()
    val ranked = ArrayList<RankedTemplate>()
    for ((index, template) in templates.withIndex()) {
        if (term.isEmpty()) {
            ranked.add(RankedTemplate(template, tier = 1, quality = 0, index = index))
            continue
        }
        val trigger = normalizePromptTrigger(template.trigger.orEmpty())
        var tier = 0
        var quality = 0
        if (trigger.isNotEmpty() && trigger == term) {
            tier = 5
        } else if (trigger.isNotEmpty() && trigger.startsWith(term)) {
            tier = 4
        } else {
            val fields = listOf(
                trigger,
                template.title.lowercase(),
                template.description.orEmpty().lowercase(),
                template.category.orEmpty().lowercase(),
                template.body.take(SEARCH_BODY_SCAN_CHARS).lowercase()
            )
            for (field in fields) {
                if (field.isEmpty()) continue
                if (field.contains(term)) {
                    tier = 3
                    quality = 0
                    break
                }
                if (tier < 2 && isFuzzySubsequence(field, term)) {
                    tier = 2
                    quality = maxOf(quality, subsequenceQuality(field, term))
                }
            }
        }
        if (tier > 0) ranked.add(RankedTemplate(template, tier, quality, index))
    }
    ranked.sortWith(
        compareByDescending<RankedTemplate> { it.tier }
            .thenByDescending { it.quality }
            .thenBy { it.index }
    )
    return ranked.take(max).map { it.template }
}
