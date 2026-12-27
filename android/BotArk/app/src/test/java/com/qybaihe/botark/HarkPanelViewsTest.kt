package com.qybaihe.botark

import com.qybaihe.botark.model.SyncedHarkPanel
import com.qybaihe.botark.model.SyncedSurfaceAction
import com.qybaihe.botark.ui.components.buildHarkPanelHostHtml
import com.qybaihe.botark.ui.components.buildPanelStyleSheetEnvelope
import com.qybaihe.botark.ui.components.colorToOpaqueHex
import com.qybaihe.botark.ui.components.isFixPanelAction
import com.qybaihe.botark.ui.components.validateHarkPanelAssetUrl
import com.qybaihe.botark.ui.components.visibleHarkPanelActions
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HarkPanelViewsTest {

    @Test
    fun buildHarkPanelHostHtmlEmbedsOpaqueSurfaceHexAndResizeHelper() {
        val html = buildHarkPanelHostHtml(
            frameScriptUrl = "https://assets.hark.com/assets/panel-frame-4fa3377066d0.js",
            surfaceHex = "#1A1C22"
        )
        assertTrue(html.contains("background:#1A1C22"))
        assertFalse("Host HTML must not use transparent WebView surface", html.contains("background:transparent"))
        assertTrue(html.contains("window.__harkSetHeight"))
        assertTrue(html.contains("pf.style.height = h"))
        assertTrue(html.contains("document.body.style.height = h"))
        assertTrue(html.contains("""sandbox="allow-scripts""""))
        assertTrue(html.contains("window.__harkDeliver"))
        assertTrue(html.contains("HarkPanelNative"))

        // Invalid surfaceHex values fall back cleanly to safe opaque hex
        val sanitized = buildHarkPanelHostHtml(
            frameScriptUrl = SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL,
            surfaceHex = "red;background:url(evil)"
        )
        assertFalse(sanitized.contains("evil"))
        assertTrue(sanitized.contains("background:#FFFFFF"))
    }

    @Test
    fun colorToOpaqueHexStripsAlphaAndFormatsSixHexDigits() {
        assertEquals("#1A1C22", colorToOpaqueHex(0x801A1C22.toInt()))
        assertEquals("#FFFFFF", colorToOpaqueHex(0xFFFFFFFF.toInt()))
        assertEquals("#000000", colorToOpaqueHex(0x00000000))
    }

    @Test
    fun validateHarkPanelAssetUrlAllowsHarkComAndSubdomainsAndRejectsOthers() {
        val validUrls = listOf(
            "https://assets.hark.com/assets/panel-frame-4fa3377066d0.js",
            "https://hark.com/assets/panel-frame.js",
            "https://app.hark.com/api/widget-styles/v3.json",
            "https://api.hark.com/v1/styles.css",
            "https://cdn.assets.hark.com/v2/frame.js",
            "https://hark.com:443/assets/frame.js"
        )
        for (url in validUrls) {
            assertEquals("Expected valid Hark URL: $url", url, validateHarkPanelAssetUrl(url))
        }

        val invalidUrls = listOf(
            null,
            "",
            "http://assets.hark.com/assets/panel-frame.js",
            "http://hark.com/assets/panel-frame.js",
            "https://hark.com/",
            "https://hark.com",
            "https://assets.hark.com/",
            "https://hark.com:8443/assets/panel-frame.js",
            "https://user:pass@hark.com/assets/panel-frame.js",
            "https://evil.example/assets/panel-frame.js",
            "https://not-hark.com/assets/panel-frame.js",
            "https://hark.com.evil.com/assets/panel-frame.js",
            "https://.hark.com/assets/panel-frame.js",
            "javascript:alert(1)"
        )
        for (url in invalidUrls) {
            assertEquals(
                "Expected fallback default for invalid URL: $url",
                SyncedHarkPanel.DEFAULT_FRAME_SCRIPT_URL,
                validateHarkPanelAssetUrl(url)
            )
        }
    }

    @Test
    fun styleSheetEnvelopeEmitsJsonNullWhenMissingOrBlank() {
        val nullEnv = buildPanelStyleSheetEnvelope(JsonPrimitive(7), null)
        assertEquals("hark.panelFrame", nullEnv["kind"]?.jsonPrimitive?.contentOrNull)
        assertEquals("styleSheet", nullEnv["type"]?.jsonPrimitive?.contentOrNull)
        assertEquals(JsonNull, nullEnv["text"])

        val blankEnv = buildPanelStyleSheetEnvelope(JsonPrimitive(8), "   \n  ")
        assertEquals(JsonNull, blankEnv["text"])

        val okEnv = buildPanelStyleSheetEnvelope(JsonPrimitive(9), "{\"v\":3}")
        assertEquals("{\"v\":3}", okEnv["text"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun hidesFixPanelActionOnlyWhenLivePanelIsActive() {
        val actions = listOf(
            SyncedSurfaceAction(id = "log_water", label = "Log 12 oz", type = "prompt", prompt = "Log 12 oz water"),
            SyncedSurfaceAction(id = "fix_1", label = "  Fix panel ", type = "prompt", prompt = "Fix this panel"),
            SyncedSurfaceAction(id = "fix_panel", label = "Repair", type = "prompt", prompt = "Repair panel"),
            SyncedSurfaceAction(id = "open", label = "Open Hark", type = "open_url", url = "https://app.hark.com/")
        )

        assertTrue(isFixPanelAction(actions[1]))
        assertTrue(isFixPanelAction(actions[2]))
        assertFalse(isFixPanelAction(actions[0]))
        assertFalse(isFixPanelAction(actions[3]))

        val liveVisible = visibleHarkPanelActions(actions, livePanelActive = true)
        assertEquals(listOf("log_water", "open"), liveVisible.map { it.id })

        val fallbackVisible = visibleHarkPanelActions(actions, livePanelActive = false)
        assertEquals(listOf("log_water", "fix_1", "fix_panel", "open"), fallbackVisible.map { it.id })
    }
}
