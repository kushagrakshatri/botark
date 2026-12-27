package com.qybaihe.botark

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import com.qybaihe.botark.model.MobileWsEnvelope
import com.qybaihe.botark.model.ParsedRichWidget
import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedOptionWidget
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.extractSafeHtmlLinks
import com.qybaihe.botark.model.isSafeExternalUrl
import com.qybaihe.botark.model.parseSyncedRichWidgets
import com.qybaihe.botark.model.stripHtmlToPreviewText
import com.qybaihe.botark.ui.components.MarkdownBlock
import com.qybaihe.botark.ui.components.buildInlineMarkdownAnnotatedString
import com.qybaihe.botark.ui.components.parseMarkdownBlocks
import com.qybaihe.botark.ui.components.renderMarkdown
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RichMessageAndMarkdownTest {

    private val json = Json { ignoreUnknownKeys = true; coerceInputValues = true }

    @Test
    fun parsesAllSixteenPlusRichWidgetKindsAndUnknownFallback() {
        val rawJson = """
            [
              {
                "kind": "shopping_results",
                "widgetId": "w_shop1",
                "products": [{"name": "Sony WH-1000XM5", "price": "${'$'}329", "retailer": "Amazon", "url": "https://example.com/xm5"}]
              },
              {
                "kind": "shopping_results_v2",
                "widgetId": "w_shop2",
                "products": [{"name": "Keychron Q1", "price": "${'$'}199", "retailer": "Keychron"}]
              },
              {
                "kind": "shopping_cart",
                "widgetId": "w_cart",
                "retailerName": "Whole Foods",
                "subtotal": "${'$'}24.50",
                "items": [{"id": "i1", "name": "Oat Milk", "quantity": 2, "linePrice": "${'$'}9.00"}]
              },
              {
                "kind": "local_map",
                "widgetId": "w_map",
                "html": "<div>Map</div>",
                "places": [{"id": "p1", "name": "Blue Bottle Coffee", "latitude": 37.7765, "longitude": -122.4232, "category": "Cafe"}]
              },
              {
                "kind": "marketplace_map",
                "widgetId": "w_mkt",
                "listings": [{"id": "l1", "name": "Standing Desk", "price": "${'$'}150", "url": "https://example.com/desk", "latitude": 37.77, "longitude": -122.41}]
              },
              {
                "kind": "html",
                "widgetId": "w_html",
                "html": "<div><script>alert(1)</script><p>Summary</p><a href=\"https://example.com/report\">Open Report</a></div>",
                "downloadable": true
              },
              {
                "kind": "google_search",
                "widgetId": "w_gsearch",
                "html": "<div><a href=\"https://google.com/search?q=botark\">BotArk Android</a></div>"
              },
              {
                "kind": "slides",
                "widgetId": "w_slides",
                "label": "Q4 Launch Deck",
                "slug": "q4-launch",
                "path": "/workspace/q4-launch.pptx"
              },
              {
                "kind": "image_options",
                "widgetId": "w_imgs",
                "images": [{"path": "/tmp/a.png", "imageId": "img1"}, {"path": "/tmp/b.png"}],
                "multiSelect": true,
                "selectedPath": "/tmp/a.png",
                "selectedIndices": [0]
              },
              {
                "kind": "text_with_button",
                "widgetId": "w_twb",
                "text": "Connect your calendar to continue.",
                "buttons": [
                  {"label": "Connect Google", "url": "https://accounts.google.com/o/oauth2"},
                  {"label": "Skip", "actionText": "Skip calendar setup"}
                ]
              },
              {
                "kind": "generic_list",
                "widgetId": "w_list",
                "title": "Next Steps",
                "items": [
                  {"id": "g1", "title": "Read docs", "subtitle": "API guide", "url": "https://docs.example.com"},
                  {"id": "g2", "title": "Draft email", "sendText": "Please draft the email"}
                ]
              },
              {
                "kind": "voice_options",
                "widgetId": "w_voice",
                "voices": [
                  {"id": "v1", "name": "Nova", "description": "Warm", "selected": true},
                  {"id": "v2", "name": "Echo", "selected": false}
                ]
              },
              {
                "kind": "markdown",
                "widgetId": "w_md",
                "title": "Release Notes",
                "markdown": "## Highlights\n- Shipped rich widgets",
                "path": "/docs/release.md"
              },
              {
                "kind": "hotel_results",
                "widgetId": "w_hotel",
                "hotels": [{"name": "Park Hyatt Tokyo", "price": "${'$'}620/nt", "rating": "4.9", "location": "Shinjuku", "url": "https://example.com/hyatt"}]
              },
              {
                "kind": "idea_cards",
                "widgetId": "w_ideas",
                "cards": [{"id": "c1", "title": "Summarize PR", "subtitle": "Check regressions", "prompt": "Summarize PR #42"}]
              },
              {
                "kind": "grok_form",
                "widgetId": "w_form",
                "formKind": "user-form",
                "entryId": "entry_9",
                "title": "Deploy Config",
                "subtitle": "Pick environment",
                "submitted": false,
                "fields": [
                  {"id": "f1", "label": "Region", "type": "select", "required": true, "options": [{"id": "us", "label": "US-West"}]},
                  {"id": "f2", "label": "API Token", "secret": true, "required": true}
                ]
              },
              {
                "kind": "session_card",
                "widgetId": "w_sess",
                "cardType": "browser",
                "title": "Live Browser",
                "subtitle": "Navigating checkout",
                "status": "active",
                "url": "https://example.com/session",
                "actionLabel": "Watch"
              },
              {
                "kind": "future_chart_v3",
                "widgetId": "w_future",
                "title": "Revenue Q3",
                "body": "Up 28% YoY",
                "url": "https://example.com/chart"
              }
            ]
        """.trimIndent()

        val objects = json.decodeFromString<List<JsonObject>>(rawJson)
        val parsed = parseSyncedRichWidgets(objects)
        assertEquals(18, parsed.size)

        val shop1 = parsed[0] as ParsedRichWidget.ShoppingResults
        assertEquals("shopping_results", shop1.kind)
        assertEquals("Sony WH-1000XM5", shop1.products.single().name)
        assertEquals("${'$'}329", shop1.products.single().price)

        val shop2 = parsed[1] as ParsedRichWidget.ShoppingResults
        assertEquals("shopping_results_v2", shop2.kind)
        assertEquals("Keychron Q1", shop2.products.single().name)

        val cart = parsed[2] as ParsedRichWidget.ShoppingCart
        assertEquals("Whole Foods", cart.retailerName)
        assertEquals("${'$'}24.50", cart.subtotal)
        assertEquals(2, cart.items.single().quantity)

        val map = parsed[3] as ParsedRichWidget.LocalMap
        assertEquals("Blue Bottle Coffee", map.places.single().name)
        assertEquals(37.7765, map.places.single().latitude!!, 0.0001)

        val mkt = parsed[4] as ParsedRichWidget.MarketplaceMap
        assertEquals("Standing Desk", mkt.listings.single().name)
        assertEquals("${'$'}150", mkt.listings.single().price)

        val html = parsed[5] as ParsedRichWidget.Html
        assertTrue(html.downloadable)
        assertTrue(html.html.contains("Summary"))

        val gsearch = parsed[6] as ParsedRichWidget.GoogleSearch
        assertTrue(gsearch.html.contains("BotArk Android"))

        val slides = parsed[7] as ParsedRichWidget.Slides
        assertEquals("Q4 Launch Deck", slides.label)
        assertEquals("q4-launch", slides.slug)
        assertEquals("/workspace/q4-launch.pptx", slides.path)

        val imgs = parsed[8] as ParsedRichWidget.ImageOptions
        assertTrue(imgs.multiSelect)
        assertEquals(2, imgs.images.size)
        assertEquals(listOf(0), imgs.selectedIndices)

        val twb = parsed[9] as ParsedRichWidget.TextWithButton
        assertEquals(2, twb.buttons.size)
        assertEquals("Skip calendar setup", twb.buttons[1].actionText)

        val list = parsed[10] as ParsedRichWidget.GenericList
        assertEquals("Next Steps", list.title)
        assertEquals(2, list.items.size)
        assertEquals("Please draft the email", list.items[1].sendText)

        val voice = parsed[11] as ParsedRichWidget.VoiceOptions
        assertTrue(voice.voices[0].selected)
        assertFalse(voice.voices[1].selected)

        val md = parsed[12] as ParsedRichWidget.Markdown
        assertEquals("Release Notes", md.title)
        assertTrue(md.markdown.contains("Shipped rich widgets"))

        val hotel = parsed[13] as ParsedRichWidget.HotelResults
        assertEquals("Park Hyatt Tokyo", hotel.hotels.single().name)
        assertEquals("4.9", hotel.hotels.single().rating)

        val ideas = parsed[14] as ParsedRichWidget.IdeaCards
        assertEquals("Summarize PR #42", ideas.cards.single().prompt)

        val form = parsed[15] as ParsedRichWidget.GrokForm
        assertEquals("Deploy Config", form.title)
        assertFalse(form.submitted)
        assertEquals(listOf("US-West"), form.fields[0].options)
        assertTrue(form.fields[1].secret)

        val sess = parsed[16] as ParsedRichWidget.SessionCard
        assertEquals("browser", sess.cardType)
        assertEquals("active", sess.status)
        assertEquals("Watch", sess.actionLabel)

        val unknown = parsed[17] as ParsedRichWidget.Unknown
        assertEquals("future_chart_v3", unknown.kind)
        assertEquals("Revenue Q3", unknown.title)
        assertTrue(unknown.summary.contains("Up 28% YoY"))
        assertEquals("https://example.com/chart", unknown.url)
    }

    @Test
    fun htmlPreviewStripsScriptsAndExtractsOnlySafeLinks() {
        val raw = """
            <div>
              <style>.x { color: red; }</style>
              <script>window.evil = true;</script>
              <p>Hello &amp; <b>world</b>!</p>
              <a href="https://example.com/a">Good Link</a>
              <a href="javascript:alert(1)">Bad Link</a>
              <a href="http://docs.example.org/guide">Docs</a>
            </div>
        """.trimIndent()
        val preview = stripHtmlToPreviewText(raw)
        assertFalse(preview.contains("evil"))
        assertFalse(preview.contains("color: red"))
        assertTrue(preview.contains("Hello & world!"))

        val links = extractSafeHtmlLinks(raw)
        assertEquals(2, links.size)
        assertEquals("Good Link", links[0].label)
        assertEquals("https://example.com/a", links[0].url)
        assertEquals("Docs", links[1].label)
        assertEquals("http://docs.example.org/guide", links[1].url)

        assertTrue(isSafeExternalUrl("https://example.com"))
        assertTrue(isSafeExternalUrl("http://example.com/path?a=1"))
        assertFalse(isSafeExternalUrl("javascript:alert(1)"))
        assertFalse(isSafeExternalUrl("file:///etc/passwd"))
        assertFalse(isSafeExternalUrl("   "))
    }

    @Test
    fun decodesSyncedMessageAndRoomMessageWithWidgetsAndLegacyOmission() {
        val legacyMsg = json.decodeFromString<SyncedMessage>(
            """{"id":"m1","botId":"b1","role":"bot","text":"Plain reply"}"""
        )
        assertNull(legacyMsg.richWidgets)
        assertNull(legacyMsg.widgets)

        val richMsg = json.decodeFromString<SyncedMessage>(
            """
            {
              "id": "m2",
              "botId": "b1",
              "role": "bot",
              "text": "Pick one:",
              "richWidgets": [
                {"kind": "markdown", "widgetId": "md1", "title": "Draft", "markdown": "**Ready**"}
              ],
              "widgets": [
                {
                  "kind": "option",
                  "widgetId": "opt1",
                  "options": ["Approve", "Edit"],
                  "optionValues": ["approve_val", "edit_val"],
                  "selectedText": "Approve",
                  "customInputPlaceholder": "Or type your own",
                  "buttonStyle": "dotted_lines",
                  "baseVersion": 3
                }
              ]
            }
            """.trimIndent()
        )
        assertEquals(1, richMsg.richWidgets?.size)
        assertEquals(1, richMsg.widgets?.size)
        val opt = richMsg.widgets!!.single()
        assertEquals("opt1", opt.widgetId)
        assertEquals(listOf("Approve", "Edit"), opt.options)
        assertEquals(listOf("approve_val", "edit_val"), opt.optionValues)
        assertEquals("Approve", opt.selectedText)
        assertEquals("Or type your own", opt.customInputPlaceholder)

        val legacyRoomMsg = json.decodeFromString<SyncedRoomMessage>(
            """{"id":"rm1","author":"Muse","authorBotId":"b1","text":"Hello room"}"""
        )
        assertNull(legacyRoomMsg.richWidgets)
        assertNull(legacyRoomMsg.widgets)

        val richRoomMsg = json.decodeFromString<SyncedRoomMessage>(
            """
            {
              "id": "rm2",
              "author": "Grok",
              "authorBotId": "b2",
              "text": "Here are the hotels",
              "richWidgets": [
                {"kind": "hotel_results", "widgetId": "h1", "hotels": [{"name": "Aman Tokyo", "rating": "5.0"}]}
              ],
              "widgets": [
                {"kind": "option", "widgetId": "opt2", "options": ["Book", "More options"]}
              ]
            }
            """.trimIndent()
        )
        assertEquals(1, richRoomMsg.richWidgets?.size)
        assertEquals("Aman Tokyo", (parseSyncedRichWidgets(richRoomMsg.richWidgets).single() as ParsedRichWidget.HotelResults).hotels.single().name)
        assertEquals(listOf("Book", "More options"), richRoomMsg.widgets?.single()?.options)

        val wsDelta = json.decodeFromString<MobileWsEnvelope>(
            """
            {
              "type": "message_delta",
              "botId": "b1",
              "messageId": "m3",
              "text": "Streaming...",
              "richWidgets": [{"kind": "google_search", "widgetId": "gs1", "html": "<div>Results</div>"}],
              "widgets": [{"kind": "option", "widgetId": "o1", "options": ["Yes"]}]
            }
            """.trimIndent()
        )
        assertEquals(1, wsDelta.richWidgets?.size)
        assertEquals(listOf("Yes"), wsDelta.widgets?.single()?.options)
    }

    @Test
    fun blockLevelMarkdownParserHandlesTablesCodeQuotesHeadingsListsAndRules() {
        val sample = """
            # Release Summary

            ## Key Metrics
            | Agent | Latency | Status |
            | :--- | :---: | ---: |
            | Hark | 120ms | **OK** |
            | Muse | 95ms | OK |

            ```kotlin
            fun greet(name: String) = "Hi ${'$'}name"
            ```

            > Draft email:
            > Thanks for reviewing the **Q4** plan!

            - First bullet
              - Nested bullet
            - Second bullet

            1. Step one
            2. Step two

            ---

            Visit [BotArk](https://botark.app) or https://docs.botark.app/guide.
        """.trimIndent()

        val blocks = parseMarkdownBlocks(sample)
        assertEquals(9, blocks.size)

        val h1 = blocks[0] as MarkdownBlock.Heading
        assertEquals(1, h1.level)
        assertEquals("Release Summary", h1.text)

        val h2 = blocks[1] as MarkdownBlock.Heading
        assertEquals(2, h2.level)
        assertEquals("Key Metrics", h2.text)

        val table = blocks[2] as MarkdownBlock.Table
        assertEquals(listOf("Agent", "Latency", "Status"), table.headers)
        assertEquals(2, table.rows.size)
        assertEquals(listOf("Hark", "120ms", "**OK**"), table.rows[0])
        assertEquals(listOf("Muse", "95ms", "OK"), table.rows[1])

        val code = blocks[3] as MarkdownBlock.CodeBlock
        assertEquals("kotlin", code.language)
        assertEquals("""fun greet(name: String) = "Hi ${'$'}name"""", code.code)

        val quote = blocks[4] as MarkdownBlock.BlockQuote
        assertEquals(listOf("Draft email:", "Thanks for reviewing the **Q4** plan!"), quote.lines)

        val bullets = blocks[5] as MarkdownBlock.ListBlock
        assertFalse(bullets.ordered)
        assertEquals(3, bullets.items.size)
        assertEquals(0, bullets.items[0].indentLevel)
        assertEquals(1, bullets.items[1].indentLevel)
        assertEquals("Nested bullet", bullets.items[1].text)

        val numbered = blocks[6] as MarkdownBlock.ListBlock
        assertTrue(numbered.ordered)
        assertEquals(listOf("1.", "2."), numbered.items.map { it.marker })
        assertEquals(listOf("Step one", "Step two"), numbered.items.map { it.text })

        assertTrue(blocks[7] is MarkdownBlock.HorizontalRule)

        val para = blocks[8] as MarkdownBlock.Paragraph
        assertTrue(para.text.contains("https://botark.app"))
    }

    @Test
    fun inlineMarkdownHandlesBoldItalicStrikeCodeLinksAndBareUrls() {
        val annotated = buildInlineMarkdownAnnotatedString(
            text = "Check **bold**, *italic*, ~~old~~, `code()`, [site](https://botark.app), and https://example.com/page.",
            linkColor = Color.Blue,
            codeBgColor = Color.LightGray
        )
        assertTrue(annotated.text.contains("bold"))
        assertTrue(annotated.text.contains("italic"))
        assertTrue(annotated.text.contains("old"))
        assertTrue(annotated.text.contains("code()"))
        assertTrue(annotated.text.contains("site"))
        assertTrue(annotated.text.contains("https://example.com/page."))

        val linkAnnotations = annotated.getLinkAnnotations(0, annotated.length)
        assertEquals(2, linkAnnotations.size)
        assertEquals("https://botark.app", (linkAnnotations[0].item as LinkAnnotation.Url).url)
        // Trailing period trimmed from bare URL!
        assertEquals("https://example.com/page", (linkAnnotations[1].item as LinkAnnotation.Url).url)

        assertTrue(annotated.spanStyles.any { it.item.fontWeight == FontWeight.Bold })
        assertTrue(annotated.spanStyles.any { it.item.fontStyle == FontStyle.Italic })
        assertTrue(annotated.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough })

        // Unsafe javascript: links are never emitted as clickable LinkAnnotations
        val unsafe = buildInlineMarkdownAnnotatedString(
            text = "[click](javascript:alert(1))",
            linkColor = Color.Blue,
            codeBgColor = Color.LightGray
        )
        assertTrue(unsafe.getLinkAnnotations(0, unsafe.length).isEmpty())

        // Legacy renderMarkdown remains exported and functional
        val legacy = renderMarkdown("# Title\n- **Item** with `code`")
        assertNotNull(legacy)
        assertTrue(legacy.text.contains("Title"))
        assertTrue(legacy.text.contains("• Item with code"))
    }
}
