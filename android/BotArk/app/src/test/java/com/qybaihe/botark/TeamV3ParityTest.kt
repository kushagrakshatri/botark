package com.qybaihe.botark

import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.ParsedRichWidget
import com.qybaihe.botark.model.SyncedRoomBoard
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.parseSyncedRichWidgets
import com.qybaihe.botark.service.DesktopBridgeClient
import com.qybaihe.botark.service.DesktopBridgeException
import com.qybaihe.botark.ui.screens.shouldShowGenericContinueInWaitingBanner
import com.qybaihe.botark.ui.screens.shouldShowTeamFreezeButton
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class TeamV3ParityTest {

    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
    }

    private val desktop = PairedDesktopInfo(
        deviceId = "dev_1",
        deviceToken = "tok_secret",
        hostName = "Studio-Mac",
        activeHost = "127.0.0.1",
        candidateHosts = listOf("127.0.0.1"),
        port = 19472,
        fingerprint = "00000000",
        pairedAtMs = 0.0
    )

    @Test
    fun decodesTeamV3BoardFieldsAndBackwardCompatibleLegacyBoard() {
        val v3Json = """
            {
              "taskId": "task_v3",
              "brief": "Deploy Android v3",
              "phase": "waiting_user",
              "wave": 3,
              "frozen": true,
              "waitingUserReason": "External Cursor cloud job still running",
              "waitingUserOptions": ["Check status", "Wait 5m"],
              "pendingApproval": {
                "id": "appr_42",
                "ownerBotId": "bot_grok",
                "ownerName": "Grok",
                "summary": "Push release tag?",
                "actionLabel": "Push Tag",
                "options": ["Staging", "Prod"],
                "createdAt": 1735400000000
              },
              "conductorFlag": "Needs user confirmation",
              "conductorFallback": true,
              "items": [
                {
                  "id": "it_1",
                  "ownerBotId": "bot_grok",
                  "ownerName": "Grok",
                  "summary": "Wait for runner",
                  "status": "stuck",
                  "updatedAt": 1735400001000
                },
                {
                  "id": "it_2",
                  "ownerBotId": "bot_hark",
                  "ownerName": "Hark",
                  "summary": "Collect logs",
                  "status": "no_output",
                  "updatedAt": 1735400002000
                }
              ],
              "decisions": ["Use v3 wire schema"],
              "openQuestions": ["Rollout percentage?"],
              "checkpoint": {
                "kind": "needs_user",
                "at": 1735400003000,
                "reasons": ["Grok: Push release tag?"]
              },
              "updatedAt": 1735400003000
            }
        """.trimIndent()

        val board = json.decodeFromString<SyncedRoomBoard>(v3Json)
        assertEquals("task_v3", board.taskId)
        assertEquals("waiting_user", board.phase)
        assertEquals(3, board.wave)
        assertTrue(board.frozen)
        assertEquals("External Cursor cloud job still running", board.waitingUserReason)
        assertEquals(listOf("Check status", "Wait 5m"), board.waitingUserOptions)
        assertEquals("Needs user confirmation", board.conductorFlag)
        assertTrue(board.conductorFallback)
        assertNotNull(board.pendingApproval)
        assertEquals("appr_42", board.pendingApproval!!.id)
        assertEquals("bot_grok", board.pendingApproval!!.ownerBotId)
        assertEquals("Grok", board.pendingApproval!!.ownerName)
        assertEquals("Push release tag?", board.pendingApproval!!.summary)
        assertEquals("Push Tag", board.pendingApproval!!.actionLabel)
        assertEquals(listOf("Staging", "Prod"), board.pendingApproval!!.options)
        assertEquals(1735400000000L, board.pendingApproval!!.createdAt)
        assertEquals(listOf("stuck", "no_output"), board.items.map { it.status })

        // Legacy payload without any v3 fields decodes cleanly with safe defaults
        val legacyJson = """
            {
              "taskId": "task_old",
              "brief": "Legacy room",
              "phase": "executing",
              "wave": 1,
              "items": [],
              "decisions": [],
              "openQuestions": [],
              "updatedAt": 1735300000000
            }
        """.trimIndent()
        val legacy = json.decodeFromString<SyncedRoomBoard>(legacyJson)
        assertEquals("task_old", legacy.taskId)
        assertEquals("executing", legacy.phase)
        assertFalse(legacy.frozen)
        assertNull(legacy.waitingUserReason)
        assertTrue(legacy.waitingUserOptions.isEmpty())
        assertNull(legacy.pendingApproval)
        assertNull(legacy.conductorFlag)
        assertFalse(legacy.conductorFallback)
    }

    @Test
    fun decodesEmptyTextRichRoomMessageWithMediaWidgetsToolsAndUnknownRichWidget() {
        val rawJson = """
            {
              "id": "msg_rich_1",
              "author": "Grok",
              "authorBotId": "bot_grok",
              "text": "",
              "createdAt": 1735400005000,
              "media": [
                {
                  "kind": "image",
                  "path": "data:image/png;base64,iVBORw0KGgo=",
                  "name": "diagram.png",
                  "mimeType": "image/png"
                }
              ],
              "richWidgets": [
                {
                  "kind": "text_with_button",
                  "widgetId": "w_btn",
                  "text": "Review deployment",
                  "buttons": [{"label": "Open", "url": "https://example.com/deploy"}]
                },
                {
                  "kind": "future_unknown_widget_v9",
                  "widgetId": "w_future",
                  "payload": {"nested": [1, 2, 3]}
                }
              ],
              "widgets": [
                {
                  "kind": "option",
                  "widgetId": "opt_1",
                  "options": ["Proceed", "Hold"],
                  "buttonStyle": "dotted_lines",
                  "baseVersion": 1
                }
              ],
              "tools": [
                {
                  "id": "tool_1",
                  "name": "web_search",
                  "status": "completed",
                  "summary": "3 results"
                }
              ]
            }
        """.trimIndent()

        val msg = json.decodeFromString<SyncedRoomMessage>(rawJson)
        assertEquals("msg_rich_1", msg.id)
        assertEquals("", msg.text)
        assertEquals(1, msg.media?.size)
        assertEquals("diagram.png", msg.media?.first()?.name)
        assertEquals(1, msg.widgets?.size)
        assertEquals(listOf("Proceed", "Hold"), msg.widgets?.first()?.options)
        assertEquals(1, msg.tools?.size)
        assertEquals("web_search", msg.tools?.first()?.name)
        assertEquals("completed", msg.tools?.first()?.status)
        assertEquals(2, msg.richWidgets?.size)

        // Parsing rich widgets handles unknown future kinds cleanly without throwing
        val parsed = parseSyncedRichWidgets(msg.richWidgets)
        assertEquals(2, parsed.size)
        assertTrue(parsed[0] is ParsedRichWidget.TextWithButton)
        assertTrue(parsed[1] is ParsedRichWidget.Unknown)
        assertEquals("future_unknown_widget_v9", (parsed[1] as ParsedRichWidget.Unknown).kind)
    }

    @Test
    fun teamV3I18nKeysHaveFullParityAndEnglishDefaultHasNoCjkCharacters() {
        val newKeys = listOf(
            "已冻结",
            "冻结",
            "无输出",
            "跳过",
            "自动",
            "问团队",
            "新目标",
            "重试成员失败",
            "跳过成员失败",
            "提交审批失败",
            "恢复",
            "待你处理 · 点击查看",
            "路由",
            "由调度器自动决定路由",
            "在当前任务中继续推进",
            "向所有空闲成员提问",
            "在此协作群开启全新目标",
            "重置为自动"
        )
        for (zh in newKeys) {
            val en = UiText.tr(zh, AppLanguage.EN)
            val ja = UiText.tr(zh, AppLanguage.JA)
            val ko = UiText.tr(zh, AppLanguage.KO)
            assertTrue("EN missing $zh", en != zh)
            assertTrue("JA missing $zh", ja != zh)
            assertTrue("KO missing $zh", ko != zh)
            assertTrue("KO should differ from JA for $zh", ko != ja)
        }

        assertEquals("Frozen", UiText.tr("已冻结", AppLanguage.EN))
        assertEquals("Freeze", UiText.tr("冻结", AppLanguage.EN))
        assertEquals("No output", UiText.tr("无输出", AppLanguage.EN))
        assertEquals("Skip", UiText.tr("跳过", AppLanguage.EN))
        assertEquals("Auto", UiText.tr("自动", AppLanguage.EN))
        assertEquals("Ask Team", UiText.tr("问团队", AppLanguage.EN))
        assertEquals("New Goal", UiText.tr("新目标", AppLanguage.EN))
        assertEquals("Resume", UiText.tr("恢复", AppLanguage.EN))
        assertEquals("Needs you · Tap to view", UiText.tr("待你处理 · 点击查看", AppLanguage.EN))
        assertEquals("Route", UiText.tr("路由", AppLanguage.EN))
        assertEquals("Reset to Auto", UiText.tr("重置为自动", AppLanguage.EN))
        assertEquals("Couldn't retry member (HTTP 502)", UiText.tr("重试成员失败（HTTP 502）", AppLanguage.EN))
        assertEquals("Couldn't skip member (HTTP 500)", UiText.tr("跳过成员失败（HTTP 500）", AppLanguage.EN))
        assertEquals("Couldn't resolve approval (HTTP 400)", UiText.tr("提交审批失败（HTTP 400）", AppLanguage.EN))

        // Unknown locales always fall back to English (never Chinese)
        assertEquals(AppLanguage.EN, detectAppLanguage(Locale.forLanguageTag("xx-YY")))
        assertEquals(AppLanguage.EN, detectAppLanguage(Locale.GERMAN))

        // No CJK characters anywhere in the English plain translation map
        val cjkRegex = Regex("[\\u4E00-\\u9FFF\\u3040-\\u30FF\\uAC00-\\uD7AF]")
        for ((key, value) in UiText.englishPlain) {
            assertFalse(
                "English value for '$key' contains CJK characters: '$value'",
                cjkRegex.containsMatchIn(value)
            )
        }
    }

    @Test
    fun bridgeClientCallsTeamV3PeerAndApprovalRoutesAndSendsRoutingMode() {
        val requests = mutableListOf<Request>()
        val bodies = mutableListOf<String>()
        val client = OkHttpClient.Builder()
            .addInterceptor { chain ->
                val req = chain.request()
                requests.add(req)
                val buf = Buffer()
                req.body?.writeTo(buf)
                bodies.add(buf.readUtf8())
                val status = if (req.url.encodedPath.endsWith("/skip")) 401 else 200
                Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(status)
                    .message("OK")
                    .body("""{"ok":true,"messageId":"m_1"}""".toResponseBody())
                    .build()
            }
            .build()
        val bridge = DesktopBridgeClient(client)

        runBlocking {
            bridge.sendRoomMessage(desktop, "room/1", "Start fresh", "cid_1", routingMode = "new_goal")
            bridge.retryRoomPeer(desktop, "room/1", "bot#a")
            bridge.resolveRoomApproval(
                desktop = desktop,
                roomId = "room/1",
                approvalId = "appr_1",
                approved = true,
                option = "Canary",
                note = "Ship it"
            )
        }

        val err = assertThrows(DesktopBridgeException::class.java) {
            runBlocking {
                bridge.skipRoomPeer(desktop, "room/1", "bot#a")
            }
        }
        assertTrue(err.unauthorized)

        assertEquals(4, requests.size)
        assertEquals("/api/mobile/v1/rooms/room%2F1/send", requests[0].url.encodedPath)
        assertEquals("/api/mobile/v1/rooms/room%2F1/peers/bot%23a/retry", requests[1].url.encodedPath)
        assertEquals("/api/mobile/v1/rooms/room%2F1/approval", requests[2].url.encodedPath)
        assertEquals("/api/mobile/v1/rooms/room%2F1/peers/bot%23a/skip", requests[3].url.encodedPath)
        assertTrue(requests.all { it.method == "POST" && it.header("Authorization") == "Bearer tok_secret" })

        val sendBody = Json.parseToJsonElement(bodies[0]) as JsonObject
        assertEquals(JsonPrimitive("new_goal"), sendBody["routingMode"])

        val approvalBody = Json.parseToJsonElement(bodies[2]) as JsonObject
        assertEquals(JsonPrimitive("appr_1"), approvalBody["approvalId"])
        assertEquals(JsonPrimitive(true), approvalBody["approved"])
        assertEquals(JsonPrimitive("Canary"), approvalBody["option"])
        assertEquals(JsonPrimitive("Ship it"), approvalBody["note"])
    }

    @Test
    fun teamFreezeButtonPolicyOnlyShowsWhenActiveAndNotFrozen() {
        fun board(phase: String, frozen: Boolean = false) = SyncedRoomBoard(
            taskId = "task_1",
            brief = "Ship",
            phase = phase,
            wave = 11,
            frozen = frozen,
            updatedAt = 1735400000000.0
        )

        // Null board -> never show Team Freeze button
        assertFalse(shouldShowTeamFreezeButton(roomRunning = false, board = null))
        assertFalse(shouldShowTeamFreezeButton(roomRunning = true, board = null))

        // Executing phase -> show whether running is true or false
        assertTrue(shouldShowTeamFreezeButton(roomRunning = true, board = board("executing")))
        assertTrue(shouldShowTeamFreezeButton(roomRunning = false, board = board("executing")))

        // Waiting / done / idle -> hidden when not running, shown if roomRunning is true
        assertFalse(shouldShowTeamFreezeButton(roomRunning = false, board = board("waiting_user")))
        assertTrue(shouldShowTeamFreezeButton(roomRunning = true, board = board("waiting_user")))
        assertFalse(shouldShowTeamFreezeButton(roomRunning = false, board = board("done")))
        assertTrue(shouldShowTeamFreezeButton(roomRunning = true, board = board("done")))
        assertFalse(shouldShowTeamFreezeButton(roomRunning = false, board = board("idle")))
        assertTrue(shouldShowTeamFreezeButton(roomRunning = true, board = board("idle")))

        // Frozen board -> always hidden
        assertFalse(shouldShowTeamFreezeButton(roomRunning = false, board = board("frozen", frozen = true)))
        assertFalse(shouldShowTeamFreezeButton(roomRunning = true, board = board("frozen", frozen = true)))
        assertFalse(shouldShowTeamFreezeButton(roomRunning = true, board = board("executing", frozen = true)))
    }

    @Test
    fun waitingBannerGenericContinueHiddenWhenConcreteOptionsExist() {
        assertTrue(shouldShowGenericContinueInWaitingBanner(emptyList()))
        assertTrue(shouldShowGenericContinueInWaitingBanner(listOf("", "   ")))
        assertFalse(shouldShowGenericContinueInWaitingBanner(listOf("Merge both", "Keep open")))
        assertFalse(shouldShowGenericContinueInWaitingBanner(listOf("  ", "Merge both")))
    }
}
