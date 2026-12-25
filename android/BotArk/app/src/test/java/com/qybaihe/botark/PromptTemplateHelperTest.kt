package com.qybaihe.botark

import com.qybaihe.botark.model.PROMPT_TEMPLATE_MAX_COUNT
import com.qybaihe.botark.model.PromptTemplateContext
import com.qybaihe.botark.model.SlashQuery
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.model.clampPromptTextBytes
import com.qybaihe.botark.model.extractPromptTemplateVariables
import com.qybaihe.botark.model.fillPromptTemplate
import com.qybaihe.botark.model.filterPromptTemplates
import com.qybaihe.botark.model.insertPromptTemplate
import com.qybaihe.botark.model.isFuzzySubsequence
import com.qybaihe.botark.model.normalizePromptVariableName
import com.qybaihe.botark.model.parseSlashQuery
import com.qybaihe.botark.model.promptTemplateUsesClipboard
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PromptTemplateHelperTest {
    private fun make(
        id: String,
        title: String = id,
        trigger: String? = null,
        description: String? = null,
        category: String? = null,
        body: String = "body"
    ) = SyncedPromptTemplate(
        id = id,
        title = title,
        trigger = trigger,
        description = description,
        category = category,
        body = body,
        updatedAt = 1L
    )

    private val library = listOf(
        make("1", title = "Prep notes", trigger = "prep", body = "Review first"),
        make("2", title = "Team review", trigger = "review-team"),
        make("3", title = "Code review", trigger = "review-code"),
        make("4", title = "PR review", trigger = "review-pr"),
        make("5", title = "Review", trigger = "review"),
        make("6", title = "无触发词模板", description = "翻译与润色", body = "请翻译以下内容"),
        make("7", title = "Literal symbols", trigger = "regex", body = "Match .*+?[]()\\ in logs")
    )

    @Test
    fun parseSlashQueryTriggersAtStartOrAfterWhitespaceIncludingCjk() {
        assertEquals(SlashQuery("", 0, 1), parseSlashQuery("/", 1))
        assertEquals(SlashQuery("翻译", 6, 9), parseSlashQuery("hello /翻译", 9))
        assertEquals(SlashQuery("rev", 5, 9), parseSlashQuery("line\n/rev", 9))
        assertEquals(SlashQuery("pl", 7, 12), parseSlashQuery("before /plan after", 10))
        assertEquals(SlashQuery("总结", 2, 5), parseSlashQuery("a\n/总结", 5))
        assertEquals(SlashQuery("r-1_a", 3, 9), parseSlashQuery("🙂\t/r-1_a", 9))
        assertEquals(SlashQuery("コード", 0, 4), parseSlashQuery("/コード", 4))
    }

    @Test
    fun parseSlashQueryIgnoresUrlsPathsMidWordAndCompletedTokens() {
        val ignored = listOf(
            "https://example.org/a" to 8,
            "https://example.org/review" to 26,
            "src/foo/bar" to 7,
            "src/foo/bar" to 11,
            "./folder" to 3,
            "/src/foo" to 3,
            "//host" to 1,
            "C:\\docs/foo" to 10,
            "x/review" to 8,
            "/review " to 8,
            " /x" to 1,
            "/x" to 0,
            "/x" to -1,
            "/x" to 3
        )
        for ((text, caret) in ignored) {
            assertNull("expected null for '$text' at $caret", parseSlashQuery(text, caret))
        }
    }

    @Test
    fun filterRanksExactTriggerThenPrefixThenSubstringWithoutMutatingInput() {
        val snapshot = library.map { it.id }
        assertEquals(listOf("5", "2", "3", "4", "1"), filterPromptTemplates(library, "/REVIEW").map { it.id })
        assertEquals(snapshot, library.map { it.id })
    }

    @Test
    fun filterMatchesTemplatesWithoutTriggerByTitleDescriptionOrBodyAndCjkSubsequence() {
        assertEquals(listOf("6"), filterPromptTemplates(library, "翻译").map { it.id })
        assertEquals(listOf("6"), filterPromptTemplates(library, "无触发").map { it.id })
        assertEquals(listOf("6"), filterPromptTemplates(library, "请翻").map { it.id })
        assertEquals(listOf("6"), filterPromptTemplates(library, "无模").map { it.id })
        assertTrue(isFuzzySubsequence("コードレビュー", "コレ"))
        assertEquals(library.size, filterPromptTemplates(library, "").size)
        assertEquals(library.size, filterPromptTemplates(library, "   /  ").size)
    }

    @Test
    fun filterTreatsRegexMetacharactersAsLiterals() {
        for (query in listOf(".*+?[]()\\", ".*", "[a-z]+(", "(((((((((((((((((((((((((((", "\\", "?")) {
            filterPromptTemplates(library, query)
        }
        assertEquals(listOf("7"), filterPromptTemplates(library, ".*+?[]()\\").map { it.id })
        assertTrue(filterPromptTemplates(library, "(a+)+$").isEmpty())
        assertTrue(filterPromptTemplates(library, "zzzzzz").isEmpty())
        assertEquals(2, filterPromptTemplates(library, "", 2).size)
        assertTrue(filterPromptTemplates(library, "", 0).isEmpty())
    }

    @Test
    fun filterStaysBoundedAtMaxCount() {
        val many = (0 until 250).map { i ->
            make("t-$i", title = "Template $i", trigger = "tmpl-$i", body = "lorem ipsum ".repeat(500) + "item $i")
        }
        assertEquals("t-199", filterPromptTemplates(many, "tmpl-199", 500).first().id)
        assertEquals(PROMPT_TEMPLATE_MAX_COUNT, filterPromptTemplates(many, "", 500).size)
        assertTrue(filterPromptTemplates(many, "item 42", 10).size <= 10)
    }

    @Test
    fun extractsUniqueUnicodeVariablesAndSkipsReservedNames() {
        assertEquals(
            listOf("name", "repo"),
            extractPromptTemplateVariables(
                "Hi {{name}}, on {{date}} review {{repo}} for {{bot}}.\n{{ name }} again {{clipboard}}{{cursor}}{{repo}}"
            )
        )
        assertEquals(
            listOf("项目", "프로젝트 이름", "nombre-archivo", "v1.2", "_id"),
            extractPromptTemplateVariables("{{项目}} {{프로젝트 이름}} {{nombre-archivo}} {{v1.2}} {{_id}}")
        )
        assertEquals("日本語", normalizePromptVariableName("  日本語  "))
        assertEquals("", normalizePromptVariableName("a".repeat(65)))
        assertEquals(listOf("a".repeat(64)), extractPromptTemplateVariables("{{${"a".repeat(64)}}}"))
        assertTrue(promptTemplateUsesClipboard("Paste: {{ clipboard }}"))
        assertFalse(promptTemplateUsesClipboard("Literal \\{{clipboard}}"))
    }

    @Test
    fun treatsMalformedAndNestedBracesLikeDesktop() {
        for (body in listOf("{{", "}}", "{{}}", "{{ }}", "{{\t}}", "{{a/b}}", "{{a{b}}", "{{a}b}}", "{{a\nb}}", "{{-lead}}", "plain }} {{")) {
            assertEquals(body, emptyList<String>(), extractPromptTemplateVariables(body))
            assertEquals(body, body, fillPromptTemplate(body, mapOf("a" to "X")).text)
        }
        assertEquals(listOf("b"), extractPromptTemplateVariables("{{a{{b}}"))
        val nested = fillPromptTemplate("{{a{{b}}", mapOf("a" to "OUTER", "b" to "INNER"))
        assertEquals("{{aINNER", nested.text)
        assertEquals(8, nested.cursorOffset)
        assertEquals("{{aX}}", fillPromptTemplate("{{a{{b}}}}", mapOf("b" to "X")).text)

        val escaped = fillPromptTemplate("Use \\{{name}} and {{name}}", mapOf("name" to "Ada"))
        assertEquals("Use {{name}} and Ada", escaped.text)
        assertEquals("Use {{name}} and Ada".length, escaped.cursorOffset)
    }

    @Test
    fun fillPlacesCaretAtFirstCursorAndNeverRescansValues() {
        val ctx = PromptTemplateContext(date = "2026-04-15", botName = "Qwen", clipboard = "{{cursor}} $& <b>html</b>")
        val filled = fillPromptTemplate("🙂{{date}} {{bot}} {{clipboard}}{{cursor}} after", emptyMap(), ctx)
        val before = "🙂2026-04-15 Qwen {{cursor}} $& <b>html</b>"
        assertEquals("$before after", filled.text)
        assertEquals(before.length, filled.cursorOffset)
        assertTrue(filled.missing.isEmpty())

        assertEquals("{{y}}", fillPromptTemplate("{{x}}", mapOf("x" to "{{y}}")).text)
        assertEquals(0, fillPromptTemplate("{{cursor}}a{{cursor}}b").cursorOffset)

        val partial = fillPromptTemplate("A={{a}} B={{b}}", mapOf("a" to ""))
        assertEquals("A= B={{b}}", partial.text)
        assertEquals(listOf("b"), partial.missing)

        assertEquals("🙂🙂", clampPromptTextBytes("🙂".repeat(10), 10))
        val huge = fillPromptTemplate("{{big}}", mapOf("big" to "x".repeat(70 * 1024)))
        assertEquals(64 * 1024, huge.text.toByteArray(Charsets.UTF_8).size)
    }

    @Test
    fun insertReplacesSlashTokenIntoDraftOnly() {
        // Mid-draft slash token: surrounding text is preserved and caret lands at {{cursor}}.
        val draft = "请帮我 /翻"
        val slash = parseSlashQuery(draft, draft.length)!!
        val filled = fillPromptTemplate(
            "Translate {{text}} into English.{{cursor}}",
            mapOf("text" to "你好"),
            PromptTemplateContext()
        )
        val insertion = insertPromptTemplate(draft, slash, filled)
        assertEquals("请帮我 Translate 你好 into English.", insertion.text)
        assertEquals(insertion.text.length, insertion.caret)

        val withTrailing = "before /rev after"
        val slash2 = parseSlashQuery(withTrailing, "before /rev".length)!!
        val filled2 = fillPromptTemplate("Check {{cursor}}now", emptyMap())
        val ins2 = insertPromptTemplate(withTrailing, slash2, filled2)
        assertEquals("before Check now after", ins2.text)
        assertEquals("before Check ".length, ins2.caret)
    }
}
