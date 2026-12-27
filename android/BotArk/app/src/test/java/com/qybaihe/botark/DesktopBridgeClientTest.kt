package com.qybaihe.botark

import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.MobileOutboundAttachment
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.service.DesktopBridgeClient
import com.qybaihe.botark.service.DesktopBridgeException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Test

class DesktopBridgeClientTest {
    @Test
    fun advertisesAllEightCapabilitiesInQueryAndWsHello() {
        // The desktop gates Orca, room creation, decisions, secret input, extended
        // platforms, room memory, snapshot patches, and live runs on these flags.
        val expectedFlags = listOf(
            "orca-platform-v1",
            "room-create-v1",
            "decisions-v1",
            "secret-input-v1",
            "extended-platforms-v1",
            "room-memory-v1",
            "snapshot-patch-v1",
            "live-runs-v1"
        )
        val expectedCaps = "caps=" + expectedFlags.joinToString(",")
        assertEquals(expectedCaps, DesktopBridgeClient.CAPS_QUERY)
        assertEquals(expectedFlags, DesktopBridgeClient.CLIENT_CAPABILITIES)
        assertEquals(8, DesktopBridgeClient.CLIENT_CAPABILITIES.size)

        val hello = Json.parseToJsonElement(bridgeResponding { 200 }.helloFrame()) as JsonObject
        assertEquals(JsonPrimitive("hello"), hello["type"])
        assertEquals(
            JsonArray(expectedFlags.map { JsonPrimitive(it) }),
            hello["capabilities"]
        )

        val bridge = bridgeResponding { 200 }
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/pair?$expectedCaps",
            bridge.pairUrl("127.0.0.1", 19472)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/snapshot?$expectedCaps",
            bridge.snapshotUrl(desktop)
        )
        assertEquals(
            "ws://127.0.0.1:19472/api/mobile/v1/ws?token=test-token&$expectedCaps",
            bridge.webSocketUrl(desktop)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/rooms?$expectedCaps",
            bridge.createRoomUrl(desktop)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/decisions/hermes:acc_1:req%2F1/decide",
            bridge.decisionUrl(desktop, "hermes:acc_1:req/1")
        )
        // The scheme is never guessed from the port number: even 443/8443
        // stay plain http/ws until pairing carries an explicit scheme.
        assertEquals(
            "http://127.0.0.1:443/api/mobile/v1/pair?$expectedCaps",
            bridge.pairUrl("127.0.0.1", 443)
        )
        assertTrue(
            bridge.webSocketUrl(desktop.copy(port = 8443))
                .startsWith("ws://127.0.0.1:8443/")
        )
    }

    private val commands = mutableListOf<Request>()
    private val desktop = PairedDesktopInfo(
        deviceId = "test-device",
        deviceToken = "test-token",
        hostName = "Test Desktop",
        activeHost = "127.0.0.1",
        candidateHosts = listOf("127.0.0.1"),
        port = 19472,
        fingerprint = "00000000",
        pairedAtMs = 0.0
    )
    @Test
    fun postsCommandsToDesktopRoutesWithEncodedIds() {
        val send = "/api/mobile/v1/bots/bot%2Fone/send"
        val stop = "/api/mobile/v1/bots/bot%2Fone/stop"
        val newSession = "/api/mobile/v1/bots/bot%2Fone/new-session"
        val approve = "/api/mobile/v1/approvals/account%2Fone/request%23two"
        val paths = listOf(send, stop, newSession, approve)
        val bridge = bridgeResponding { request -> if (request.url.encodedPath in paths) 200 else 404 }

        runBlocking {
            bridge.sendMessage(desktop, "bot/one", "Hello", "client-1")
            bridge.stopGeneration(desktop, "bot/one")
            bridge.startNewSession(desktop, "bot/one")
            bridge.decideApproval(desktop, "account/one", PlatformId.HERMES, "request#two", "allow_once")
        }

        assertEquals(paths, commands.map { it.url.encodedPath })
        assertTrue(commands.all { it.method == "POST" && it.header("Authorization") == "Bearer test-token" })
        assertEquals(
            JsonObject(mapOf("text" to JsonPrimitive("Hello"), "clientMessageId" to JsonPrimitive("client-1"))),
            Json.parseToJsonElement(bodyOf(commands[0]))
        )
        assertTrue(bodyOf(commands[1]).isEmpty() && bodyOf(commands[2]).isEmpty())
        assertEquals(
            JsonObject(mapOf("platformId" to JsonPrimitive("hermes"), "decision" to JsonPrimitive("allow_once"))),
            Json.parseToJsonElement(bodyOf(commands[3]))
        )
    }

    @Test
    fun postsAttachmentsInSendMessageBody() {
        val bridge = bridgeResponding { 200 }
        val att = MobileOutboundAttachment(
            name = "dog.png",
            mimeType = "image/png",
            dataUrl = "data:image/png;base64,iVBORw0KGgo=",
            size = 9L
        )
        runBlocking {
            bridge.sendMessage(desktop, "bot_1", "", "client-att", listOf(att))
        }
        val parsed = Json.parseToJsonElement(bodyOf(commands[0])) as JsonObject
        assertEquals(JsonPrimitive(""), parsed["text"])
        assertEquals(JsonPrimitive("client-att"), parsed["clientMessageId"])
        val arr = parsed["attachments"] as JsonArray
        assertEquals(1, arr.size)
        val first = arr[0] as JsonObject
        assertEquals(JsonPrimitive("dog.png"), first["name"])
        assertEquals(JsonPrimitive("image/png"), first["mimeType"])
        assertEquals(JsonPrimitive("data:image/png;base64,iVBORw0KGgo="), first["dataUrl"])
    }

    @Test
    fun reportsRejectedStopAndNewSessionCommands() {
        val bridge = bridgeResponding { request -> if (request.url.encodedPath.endsWith("/stop")) 401 else 503 }

        val stopError = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridge.stopGeneration(desktop, "bot") }
        }
        assertTrue(stopError.unauthorized)
        val sessionError = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridge.startNewSession(desktop, "bot") }
        }
        assertTrue(sessionError.message.orEmpty().contains("HTTP 503"))
    }

    @Test
    fun postsCreateRoomRequestAndHandlesStructuredResponses() {
        val createdBridge = bridgeResponding(
            status = { request -> if (request.url.encodedPath == "/api/mobile/v1/rooms") 201 else 404 },
            responseBody = {
                """{"ok":true,"roomId":"room_new_1","room":{"id":"room_new_1","title":"发布互审","mode":"manual","turnLimit":6}}"""
            }
        )
        val created = runBlocking {
            createdBridge.createRoom(
                desktop,
                CreateRoomRequest(
                    memberIds = listOf("bot_grok", "bot_muse"),
                    clientRequestId = "and_roomcreate_1",
                    mode = "manual",
                    turnLimit = 6,
                    title = "发布互审",
                    goal = "请审阅发布方案"
                )
            )
        }
        assertEquals("room_new_1", created.roomId)
        assertEquals("发布互审", created.room?.title)
        val sent = commands.last()
        assertEquals("POST", sent.method)
        assertEquals("Bearer test-token", sent.header("Authorization"))
        // The 201 room echo is filtered by advertised caps; without ?caps= the desktop
        // strips extended-platform member platformIds and memory/promptBudget.
        assertEquals(
            "orca-platform-v1,room-create-v1,decisions-v1,secret-input-v1,extended-platforms-v1,room-memory-v1,snapshot-patch-v1,live-runs-v1",
            sent.url.queryParameter("caps")
        )
        assertEquals(
            JsonObject(
                mapOf(
                    "memberIds" to JsonArray(listOf(JsonPrimitive("bot_grok"), JsonPrimitive("bot_muse"))),
                    "clientRequestId" to JsonPrimitive("and_roomcreate_1"),
                    "mode" to JsonPrimitive("manual"),
                    "turnLimit" to JsonPrimitive(6),
                    "title" to JsonPrimitive("发布互审"),
                    "goal" to JsonPrimitive("请审阅发布方案")
                )
            ),
            Json.parseToJsonElement(bodyOf(sent))
        )

        val minimalBridge = bridgeResponding(
            status = { 201 },
            responseBody = { """{"ok":true,"roomId":"room_min"}""" }
        )
        runBlocking {
            minimalBridge.createRoom(
                desktop,
                CreateRoomRequest(
                    memberIds = listOf("bot_grok", "bot_muse"),
                    clientRequestId = "and_roomcreate_2",
                    mode = "auto",
                    turnLimit = 8
                )
            )
        }
        val minimalBody = Json.parseToJsonElement(bodyOf(commands.last())) as JsonObject
        assertTrue("title" !in minimalBody && "goal" !in minimalBody)

        val rejectedBridge = bridgeResponding(
            status = { 400 },
            responseBody = { """{"ok":false,"code":"ineligible_bot","message":"Orcy is not eligible"}""" }
        )
        val rejected = assertThrows(DesktopBridgeException::class.java) {
            runBlocking {
                rejectedBridge.createRoom(
                    desktop,
                    CreateRoomRequest(
                        memberIds = listOf("bot_orca", "bot_muse"),
                        clientRequestId = "and_roomcreate_3",
                        mode = "auto",
                        turnLimit = 8
                    )
                )
            }
        }
        assertEquals("Orcy is not eligible", rejected.message)

        val unauthorizedBridge = bridgeResponding(status = { 401 })
        val unauthorized = assertThrows(DesktopBridgeException::class.java) {
            runBlocking {
                unauthorizedBridge.createRoom(
                    desktop,
                    CreateRoomRequest(
                        memberIds = listOf("bot_grok", "bot_muse"),
                        clientRequestId = "and_roomcreate_4",
                        mode = "auto",
                        turnLimit = 8
                    )
                )
            }
        }
        assertTrue(unauthorized.unauthorized)
    }

    @Test
    fun postsDecisionOptionWithIdempotencyKeyAndHandlesStructuredErrors() {
        val path = "/api/mobile/v1/decisions/muse-sentinel:acc_m1:appr%2F1/decide"
        val okBridge = bridgeResponding(
            status = { if (it.url.encodedPath == path) 200 else 404 },
            responseBody = { """{"ok":true,"decisionId":"muse-sentinel:acc_m1:appr/1","optionId":"allow_always:destination_domain","status":"resolved"}""" }
        )
        val response = runBlocking {
            okBridge.decideDecision(desktop, "muse-sentinel:acc_m1:appr/1", "allow_always:destination_domain", "and_decide_1")
        }
        assertEquals(true, response.ok)
        assertEquals("resolved", response.status)
        val sent = commands.last()
        assertEquals("POST", sent.method)
        assertEquals("Bearer test-token", sent.header("Authorization"))
        assertEquals(
            JsonObject(
                mapOf(
                    "optionId" to JsonPrimitive("allow_always:destination_domain"),
                    "clientRequestId" to JsonPrimitive("and_decide_1")
                )
            ),
            Json.parseToJsonElement(bodyOf(sent))
        )

        val expiredBridge = bridgeResponding(
            status = { 410 },
            responseBody = { """{"ok":false,"code":"decision_expired","message":"This decision has expired"}""" }
        )
        val expired = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { expiredBridge.decideDecision(desktop, "d1", "allow_once", "and_decide_2") }
        }
        assertEquals("This decision has expired", expired.message)

        val unauthorizedBridge = bridgeResponding(status = { 401 })
        val unauthorized = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { unauthorizedBridge.decideDecision(desktop, "d1", "allow_once", "and_decide_3") }
        }
        assertTrue(unauthorized.unauthorized)
    }

    @Test
    fun postsSendConclusionToParentRoomWithMessageIdBody() {
        val path = "/api/mobile/v1/rooms/room%2Fbranch%201/send-conclusion"
        val okBridge = bridgeResponding(
            status = { if (it.url.encodedPath == path) 200 else 404 },
            responseBody = { """{"ok":true,"messageId":"parent_msg_1"}""" }
        )
        runBlocking {
            okBridge.sendConclusion(desktop, "room/branch 1", "msg_assistant_42")
        }
        val sent = commands.last()
        assertEquals("POST", sent.method)
        assertEquals(path, sent.url.encodedPath)
        assertEquals("Bearer test-token", sent.header("Authorization"))
        assertEquals(
            JsonObject(mapOf("messageId" to JsonPrimitive("msg_assistant_42"))),
            Json.parseToJsonElement(bodyOf(sent))
        )

        val failingBridge = bridgeResponding(
            status = { 404 },
            responseBody = { """{"ok":false,"code":"parent_missing","message":"Parent room not found"}""" }
        )
        val error = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { failingBridge.sendConclusion(desktop, "room_1", "msg_1") }
        }
        assertTrue(error.message.orEmpty().isNotBlank())

        val unauthorizedBridge = bridgeResponding(status = { 401 })
        val unauthorized = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { unauthorizedBridge.sendConclusion(desktop, "room_1", "msg_1") }
        }
        assertTrue(unauthorized.unauthorized)
    }

    @Test
    fun stopLiveRunPostsEmptyBodyToEncodedRouteAndMapsNotFound() {
        // OkHttp leaves ':' literal inside a path segment and encodes '/' as %2F.
        val path = "/api/mobile/v1/live-runs/bot:bot%2F1:42/stop"
        val okBridge = bridgeResponding(
            status = { if (it.url.encodedPath == path) 200 else 404 },
            responseBody = { """{"ok":true,"stopped":true}""" }
        )
        val response = runBlocking { okBridge.stopLiveRun(desktop, "bot:bot/1:42") }
        assertTrue(response.ok)
        assertTrue(response.stopped)
        val sent = commands.last()
        assertEquals("POST", sent.method)
        assertEquals(path, sent.url.encodedPath)
        assertEquals("Bearer test-token", sent.header("Authorization"))
        assertTrue(bodyOf(sent).isEmpty())

        val notStoppedBridge = bridgeResponding(
            status = { 200 },
            responseBody = { """{"ok":true,"stopped":false}""" }
        )
        assertEquals(false, runBlocking { notStoppedBridge.stopLiveRun(desktop, "run_1") }.stopped)

        val missingBridge = bridgeResponding(
            status = { 404 },
            responseBody = { """{"ok":false,"code":"run_not_found","message":"Live run not found"}""" }
        )
        val missing = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { missingBridge.stopLiveRun(desktop, "run_gone") }
        }
        assertEquals("run_not_found", missing.code)
        assertEquals(UiText.tr("该运行已结束"), missing.message)
        assertTrue(!missing.unauthorized)

        val unauthorizedBridge = bridgeResponding(status = { 401 })
        val unauthorized = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { unauthorizedBridge.stopLiveRun(desktop, "run_1") }
        }
        assertTrue(unauthorized.unauthorized)
    }

    @Test
    fun fetchesPromptTemplatesFromBearerRoute() {
        val bridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/prompt-templates") 200 else 404 },
            responseBody = {
                """
                {
                  "ok": true,
                  "templates": [
                    {"id": "t1", "title": "Review", "trigger": "review", "body": "Check {{file}}", "variables": ["file"], "updatedAt": 1700000000000},
                    {"id": "t2", "title": "翻译", "description": "Translate", "category": "writing", "body": "请翻译 {{clipboard}}", "variables": [], "updatedAt": 1700000001000}
                  ]
                }
                """.trimIndent()
            }
        )
        val templates = runBlocking { bridge.fetchPromptTemplates(desktop) }
        assertEquals(listOf("t1", "t2"), templates.map { it.id })
        assertEquals(listOf("file"), templates[0].variables)
        assertEquals("writing", templates[1].category)
        val sent = commands.last()
        assertEquals("GET", sent.method)
        assertEquals("/api/mobile/v1/prompt-templates", sent.url.encodedPath)
        assertEquals("Bearer test-token", sent.header("Authorization"))

        val failing = bridgeResponding(status = { 503 }, responseBody = { """{"ok":false}""" })
        val error = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { failing.fetchPromptTemplates(desktop) }
        }
        assertTrue(error.message.orEmpty().contains("HTTP 503"))

        val unauthorized = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).fetchPromptTemplates(desktop) }
        }
        assertTrue(unauthorized.unauthorized)
    }

    @Test
    fun exportsBotAndRoomTranscriptsWithFormatAndCapsQuery() {
        val expectedCaps = DesktopBridgeClient.CLIENT_CAPABILITIES.joinToString(",")
        // OkHttp percent-encodes ',' as %2C; Node's URLSearchParams decodes it back before splitting.
        val encodedCaps = expectedCaps.replace(",", "%2C")
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/bots/bot%2Fone/export?format=md&caps=$encodedCaps",
            bridgeResponding { 200 }.exportBotUrl(desktop, "bot/one", "md")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/rooms/room_1/export?format=json&caps=$encodedCaps",
            bridgeResponding { 200 }.exportRoomUrl(desktop, "room_1", "json")
        )
        val bridge = bridgeResponding(
            status = { 200 },
            responseBody = { req ->
                val fmt = req.url.queryParameter("format")
                """{"ok":true,"format":"$fmt","filename":"chat.$fmt","mimeType":"text/markdown","content":"# Hi","truncated":false}"""
            }
        )
        val botMd = runBlocking { bridge.exportBot(desktop, "bot/one", "md") }
        assertEquals("md", botMd.format)
        assertEquals("chat.md", botMd.filename)
        assertEquals("# Hi", botMd.content)
        assertEquals(false, botMd.truncated)
        val botReq = commands.last()
        assertEquals("GET", botReq.method)
        assertEquals("/api/mobile/v1/bots/bot%2Fone/export", botReq.url.encodedPath)
        assertEquals("md", botReq.url.queryParameter("format"))
        // Without all 8 caps flags the desktop strips Orca/Qwen/Doubao/Today/Gemini and 404s.
        assertEquals(expectedCaps, botReq.url.queryParameter("caps"))
        assertTrue(botReq.url.queryParameter("caps").orEmpty().contains("live-runs-v1"))
        assertEquals("Bearer test-token", botReq.header("Authorization"))

        val roomJson = runBlocking { bridge.exportRoom(desktop, "room 2", "json") }
        assertEquals("json", roomJson.format)
        val roomReq = commands.last()
        assertEquals("GET", roomReq.method)
        assertEquals("/api/mobile/v1/rooms/room%202/export", roomReq.url.encodedPath)
        assertEquals("json", roomReq.url.queryParameter("format"))
        assertEquals(expectedCaps, roomReq.url.queryParameter("caps"))
        assertEquals("Bearer test-token", roomReq.header("Authorization"))

        val failing = bridgeResponding(status = { 404 }, responseBody = { """{"ok":false,"code":"not_found"}""" })
        val error = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { failing.exportBot(desktop, "missing", "md") }
        }
        assertEquals("not_found", error.code)

        val unauthorized = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).exportRoom(desktop, "room_1", "md") }
        }
        assertTrue(unauthorized.unauthorized)
    }

    @Test
    fun buildsAndInvokesSurfacesIdeaCardAndRoomGoalControlRoutes() {
        val urlBridge = bridgeResponding { 200 }
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces?section=all",
            urlBridge.surfacesUrl(desktop)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces?section=memory",
            urlBridge.surfacesUrl(desktop, "memory")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/rooms/room%2Falpha%201/goal-done",
            urlBridge.goalDoneUrl(desktop, "room/alpha 1")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/rooms/room%2Falpha%201/goal-continue",
            urlBridge.goalContinueUrl(desktop, "room/alpha 1")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/idea-cards/execute",
            urlBridge.executeIdeaCardUrl(desktop)
        )

        val surfacesBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces") 200 else 404 },
            responseBody = {
                """
                {
                  "ok": true,
                  "fetchedAtMs": 1700000000000,
                  "home": [{"key": "hark_home", "title": "Hark Home", "provider": "hark", "status": "ok", "items": []}],
                  "schedules": [],
                  "files": [],
                  "memory": []
                }
                """.trimIndent()
            }
        )
        val surfaces = runBlocking { surfacesBridge.fetchSurfaces(desktop, "home") }
        assertTrue(surfaces.ok)
        assertEquals(1, surfaces.home.size)
        val surfacesReq = commands.last()
        assertEquals("GET", surfacesReq.method)
        assertEquals("home", surfacesReq.url.queryParameter("section"))
        assertEquals("Bearer test-token", surfacesReq.header("Authorization"))

        val goalBridge = bridgeResponding(
            status = { 200 },
            responseBody = { """{"ok":true}""" }
        )
        runBlocking {
            goalBridge.markRoomGoalDone(desktop, "room/1")
            goalBridge.continueRoomGoal(desktop, "room/1")
        }
        val continueReq = commands.last()
        val doneReq = commands[commands.size - 2]
        assertEquals("POST", doneReq.method)
        assertEquals("/api/mobile/v1/rooms/room%2F1/goal-done", doneReq.url.encodedPath)
        assertEquals("Bearer test-token", doneReq.header("Authorization"))
        assertEquals("{}", bodyOf(doneReq))
        assertEquals("POST", continueReq.method)
        assertEquals("/api/mobile/v1/rooms/room%2F1/goal-continue", continueReq.url.encodedPath)
        assertEquals("Bearer test-token", continueReq.header("Authorization"))
        assertEquals("{}", bodyOf(continueReq))

        val ideaBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/idea-cards/execute") 200 else 404 },
            responseBody = { """{"ok":true,"message":"Queued"}""" }
        )
        val exec = runBlocking { ideaBridge.executeIdeaCard(desktop, "acc_muse", "idea_42") }
        assertTrue(exec.ok)
        assertEquals("Queued", exec.message)
        val ideaReq = commands.last()
        assertEquals("POST", ideaReq.method)
        assertEquals("Bearer test-token", ideaReq.header("Authorization"))
        assertEquals(
            JsonObject(
                mapOf(
                    "accountId" to JsonPrimitive("acc_muse"),
                    "ideaCardId" to JsonPrimitive("idea_42")
                )
            ),
            Json.parseToJsonElement(bodyOf(ideaReq))
        )

        val unauthSurfaces = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).fetchSurfaces(desktop) }
        }
        assertTrue(unauthSurfaces.unauthorized)

        val unauthDone = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).markRoomGoalDone(desktop, "room_1") }
        }
        assertTrue(unauthDone.unauthorized)
    }

    @Test
    fun buildsAndInvokesFilePreviewAndHarkCardActionRoutes() {
        val urlBridge = bridgeResponding { 200 }
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/file-preview?provider=muse&accountId=acc_1&path=docs%2Fplan.md&artifactId=art_9&name=plan.md&mimeType=text%2Fmarkdown",
            urlBridge.filePreviewUrl(
                desktop = desktop,
                provider = "muse",
                accountId = "acc_1",
                path = "docs/plan.md",
                artifactId = "art_9",
                name = "plan.md",
                mimeType = "text/markdown"
            )
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/file-preview?provider=botark&artifactId=art_1",
            urlBridge.filePreviewUrl(
                desktop = desktop,
                provider = "botark",
                accountId = "  ",
                artifactId = "art_1"
            )
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/hark-card-action",
            urlBridge.harkCardActionUrl(desktop)
        )

        val previewBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/file-preview") 200 else 404 },
            responseBody = {
                """
                {
                  "ok": true,
                  "name": "report.md",
                  "mimeType": "text/markdown",
                  "kind": "markdown",
                  "text": "# Summary\nAll good.",
                  "truncated": false
                }
                """.trimIndent()
            }
        )
        val preview = runBlocking {
            previewBridge.fetchFilePreview(
                desktop = desktop,
                provider = "muse",
                accountId = "acc_muse",
                path = "muse-artifact://rep_1",
                artifactId = "rep_1",
                name = "report.md",
                mimeType = "text/markdown"
            )
        }
        assertTrue(preview.ok)
        assertEquals("markdown", preview.kind)
        assertEquals("# Summary\nAll good.", preview.text)
        val previewReq = commands.last()
        assertEquals("GET", previewReq.method)
        assertEquals("Bearer test-token", previewReq.header("Authorization"))
        assertEquals("muse", previewReq.url.queryParameter("provider"))
        assertEquals("acc_muse", previewReq.url.queryParameter("accountId"))
        assertEquals("muse-artifact://rep_1", previewReq.url.queryParameter("path"))
        assertEquals("rep_1", previewReq.url.queryParameter("artifactId"))

        val actionBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/hark-card-action") 200 else 404 },
            responseBody = { """{"ok":true,"message":"Water logged"}""" }
        )
        val actionResp = runBlocking {
            actionBridge.runHarkCardAction(
                desktop = desktop,
                accountId = "acc_hark",
                botId = "bot_hark",
                cardId = "card_water",
                kind = "prompt",
                prompt = "Log 250ml"
            )
        }
        assertTrue(actionResp.ok)
        assertEquals("Water logged", actionResp.message)
        val promptReq = commands.last()
        assertEquals("POST", promptReq.method)
        assertEquals("Bearer test-token", promptReq.header("Authorization"))
        assertEquals(
            JsonObject(
                mapOf(
                    "accountId" to JsonPrimitive("acc_hark"),
                    "botId" to JsonPrimitive("bot_hark"),
                    "cardId" to JsonPrimitive("card_water"),
                    "kind" to JsonPrimitive("prompt"),
                    "prompt" to JsonPrimitive("Log 250ml")
                )
            ),
            Json.parseToJsonElement(bodyOf(promptReq))
        )

        runBlocking {
            actionBridge.runHarkCardAction(
                desktop = desktop,
                accountId = "acc_hark",
                cardId = "card_water",
                kind = "dismiss"
            )
        }
        val dismissBody = Json.parseToJsonElement(bodyOf(commands.last())) as JsonObject
        assertTrue("botId" !in dismissBody && "prompt" !in dismissBody)
        assertEquals(JsonPrimitive("dismiss"), dismissBody["kind"])

        val unauthPreview = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).fetchFilePreview(desktop, "hark", "acc_1", path = "a.txt") }
        }
        assertTrue(unauthPreview.unauthorized)

        val unauthAction = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).runHarkCardAction(desktop, "acc_1", cardId = "c1", kind = "refresh") }
        }
        assertTrue(unauthAction.unauthorized)
    }

    @Test
    fun buildsAndInvokesHarkPanelAppAndStyleSheetRoutes() {
        val urlBridge = bridgeResponding { 200 }
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/hark-panel-app",
            urlBridge.harkPanelAppUrl(desktop)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/hark-stylesheet?url=https%3A%2F%2Fassets.hark.com%2Fassets%2Fwidget-v3.css",
            urlBridge.harkStyleSheetUrl(desktop, "https://assets.hark.com/assets/widget-v3.css")
        )

        val panelBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/hark-panel-app") 200 else 404 },
            responseBody = {
                """{"ok":true,"result":{"ok":true,"data":{"cups":3}}}"""
            }
        )
        // Load state (action & input omitted)
        val loadResp = runBlocking {
            panelBridge.runHarkPanelApp(
                desktop = desktop,
                accountId = "acc_hark",
                cardId = "card_water"
            )
        }
        assertTrue(loadResp.ok)
        assertEquals(JsonPrimitive(true), loadResp.result?.get("ok"))
        val loadReq = commands.last()
        assertEquals("POST", loadReq.method)
        assertEquals("Bearer test-token", loadReq.header("Authorization"))
        val loadBody = Json.parseToJsonElement(bodyOf(loadReq)) as JsonObject
        assertTrue("action" !in loadBody && "input" !in loadBody)
        assertEquals(JsonPrimitive("acc_hark"), loadBody["accountId"])
        assertEquals(JsonPrimitive("card_water"), loadBody["cardId"])

        // Invoke action with structured input
        val invokeInput = JsonObject(mapOf("oz" to JsonPrimitive(12)))
        val invokeResp = runBlocking {
            panelBridge.runHarkPanelApp(
                desktop = desktop,
                accountId = "acc_hark",
                cardId = "card_water",
                action = "log",
                input = invokeInput
            )
        }
        assertTrue(invokeResp.ok)
        val invokeReq = commands.last()
        assertEquals(
            JsonObject(
                mapOf(
                    "accountId" to JsonPrimitive("acc_hark"),
                    "cardId" to JsonPrimitive("card_water"),
                    "action" to JsonPrimitive("log"),
                    "input" to invokeInput
                )
            ),
            Json.parseToJsonElement(bodyOf(invokeReq))
        )

        // Fetch stylesheet
        val cssBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/hark-stylesheet") 200 else 404 },
            responseBody = { """{"ok":true,"text":".panel{padding:8px;}"}""" }
        )
        val cssResp = runBlocking {
            cssBridge.fetchHarkStyleSheet(desktop, "https://assets.hark.com/assets/widget-v3.css")
        }
        assertTrue(cssResp.ok)
        assertEquals(".panel{padding:8px;}", cssResp.text)
        val cssReq = commands.last()
        assertEquals("GET", cssReq.method)
        assertEquals("Bearer test-token", cssReq.header("Authorization"))
        assertEquals("https://assets.hark.com/assets/widget-v3.css", cssReq.url.queryParameter("url"))

        val unauthPanel = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).runHarkPanelApp(desktop, "acc_hark", "card_water") }
        }
        assertTrue(unauthPanel.unauthorized)

        val unauthCss = assertThrows(DesktopBridgeException::class.java) {
            runBlocking {
                bridgeResponding(status = { 401 }).fetchHarkStyleSheet(
                    desktop,
                    "https://assets.hark.com/assets/widget-v3.css"
                )
            }
        }
        assertTrue(unauthCss.unauthorized)
    }

    @Test
    fun buildsAndInvokesRoomManagementAndBotDeleteRoutes() {
        val urlBridge = bridgeResponding { 200 }
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/rooms/room%2Falpha%201/pin",
            urlBridge.roomPinUrl(desktop, "room/alpha 1")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/rooms/room%2Falpha%201/rename",
            urlBridge.roomRenameUrl(desktop, "room/alpha 1")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/rooms/room%2Falpha%201",
            urlBridge.roomDeleteUrl(desktop, "room/alpha 1")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/bots/bot%2Fstale%202",
            urlBridge.botDeleteUrl(desktop, "bot/stale 2")
        )

        val pinBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/rooms/room_1/pin") 200 else 404 },
            responseBody = { """{"ok":true,"roomId":"room_1","pinned":true}""" }
        )
        val pinResp = runBlocking { pinBridge.setRoomPinned(desktop, "room_1", true) }
        assertTrue(pinResp.ok)
        assertEquals("room_1", pinResp.roomId)
        assertTrue(pinResp.pinned)
        val pinReq = commands.last()
        assertEquals("POST", pinReq.method)
        assertEquals("Bearer test-token", pinReq.header("Authorization"))
        assertEquals(
            JsonObject(mapOf("pinned" to JsonPrimitive(true))),
            Json.parseToJsonElement(bodyOf(pinReq))
        )

        val renameBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/rooms/room_1/rename") 200 else 404 },
            responseBody = { """{"ok":true,"roomId":"room_1","title":"Release Plan"}""" }
        )
        val renameResp = runBlocking { renameBridge.renameRoom(desktop, "room_1", "  Release Plan  ") }
        assertTrue(renameResp.ok)
        assertEquals("Release Plan", renameResp.title)
        val renameReq = commands.last()
        assertEquals("POST", renameReq.method)
        assertEquals("Bearer test-token", renameReq.header("Authorization"))
        assertEquals(
            JsonObject(mapOf("title" to JsonPrimitive("Release Plan"))),
            Json.parseToJsonElement(bodyOf(renameReq))
        )

        val deleteRoomBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/rooms/room_1") 200 else 404 },
            responseBody = { """{"ok":true,"roomId":"room_1"}""" }
        )
        val delRoomResp = runBlocking { deleteRoomBridge.deleteRoom(desktop, "room_1") }
        assertTrue(delRoomResp.ok)
        assertEquals("room_1", delRoomResp.roomId)
        val delRoomReq = commands.last()
        assertEquals("DELETE", delRoomReq.method)
        assertEquals("Bearer test-token", delRoomReq.header("Authorization"))

        val deleteBotBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/bots/bot_stale") 200 else 404 },
            responseBody = { """{"ok":true,"botId":"bot_stale"}""" }
        )
        val delBotResp = runBlocking { deleteBotBridge.deleteBot(desktop, "bot_stale") }
        assertTrue(delBotResp.ok)
        assertEquals("bot_stale", delBotResp.botId)
        val delBotReq = commands.last()
        assertEquals("DELETE", delBotReq.method)
        assertEquals("Bearer test-token", delBotReq.header("Authorization"))

        val unauthPin = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).setRoomPinned(desktop, "r1", true) }
        }
        assertTrue(unauthPin.unauthorized)

        val unauthDeleteBot = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).deleteBot(desktop, "b1") }
        }
        assertTrue(unauthDeleteBot.unauthorized)
    }

    @Test
    fun buildsAndInvokesMuseFeedActionGrokScheduleToggleAndDotGoalRoutes() {
        val urlBridge = bridgeResponding { 200 }
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces?section=feed",
            urlBridge.surfacesUrl(desktop, "feed")
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/muse-feed-action",
            urlBridge.museFeedActionUrl(desktop)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/grok-schedule-toggle",
            urlBridge.grokScheduleToggleUrl(desktop)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/dot-goal",
            urlBridge.dotGoalUrl(desktop)
        )
        assertEquals(
            "http://127.0.0.1:19472/api/mobile/v1/surfaces/file-preview?provider=grok&accountId=acc_g&agentId=ag_1&path=grokstore%3A%2F%2Fs1%2Fnotes.md&name=notes.md",
            urlBridge.filePreviewUrl(
                desktop = desktop,
                provider = "grok",
                accountId = "acc_g",
                path = "grokstore://s1/notes.md",
                name = "notes.md",
                agentId = "ag_1"
            )
        )

        val feedBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/muse-feed-action") 200 else 404 },
            responseBody = { """{"ok":true,"prompt":"AI systems","message":"Feed prompt updated"}""" }
        )
        val feedResp = runBlocking {
            feedBridge.runMuseFeedAction(
                desktop = desktop,
                accountId = "acc_muse",
                kind = "update_prompt",
                prompt = "AI systems"
            )
        }
        assertTrue(feedResp.ok)
        assertEquals("AI systems", feedResp.prompt)
        val feedReq = commands.last()
        assertEquals("POST", feedReq.method)
        assertEquals("Bearer test-token", feedReq.header("Authorization"))
        assertEquals(
            JsonObject(
                mapOf(
                    "accountId" to JsonPrimitive("acc_muse"),
                    "kind" to JsonPrimitive("update_prompt"),
                    "prompt" to JsonPrimitive("AI systems")
                )
            ),
            Json.parseToJsonElement(bodyOf(feedReq))
        )

        val grokBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/grok-schedule-toggle") 200 else 404 },
            responseBody = { """{"ok":true,"isEnabled":false,"message":"Schedule paused"}""" }
        )
        val grokResp = runBlocking {
            grokBridge.toggleGrokSchedule(
                desktop = desktop,
                accountId = "acc_grok",
                agentId = "ag_1",
                automationId = "auto_7",
                isEnabled = false,
                isRoutine = true
            )
        }
        assertTrue(grokResp.ok)
        assertEquals(false, grokResp.isEnabled)
        val grokReq = commands.last()
        assertEquals("POST", grokReq.method)
        assertEquals("Bearer test-token", grokReq.header("Authorization"))
        assertEquals(
            JsonObject(
                mapOf(
                    "accountId" to JsonPrimitive("acc_grok"),
                    "agentId" to JsonPrimitive("ag_1"),
                    "automationId" to JsonPrimitive("auto_7"),
                    "isEnabled" to JsonPrimitive(false),
                    "isRoutine" to JsonPrimitive(true)
                )
            ),
            Json.parseToJsonElement(bodyOf(grokReq))
        )

        val dotBridge = bridgeResponding(
            status = { if (it.url.encodedPath == "/api/mobile/v1/surfaces/dot-goal") 200 else 404 },
            responseBody = { """{"ok":true,"goal":"Ship v1","message":"Goal updated"}""" }
        )
        val dotResp = runBlocking {
            dotBridge.updateDotGoal(desktop = desktop, accountId = "acc_dot", goal = "Ship v1")
        }
        assertTrue(dotResp.ok)
        assertEquals("Ship v1", dotResp.goal)
        val dotReq = commands.last()
        assertEquals("POST", dotReq.method)
        assertEquals("Bearer test-token", dotReq.header("Authorization"))
        assertEquals(
            JsonObject(
                mapOf(
                    "accountId" to JsonPrimitive("acc_dot"),
                    "goal" to JsonPrimitive("Ship v1")
                )
            ),
            Json.parseToJsonElement(bodyOf(dotReq))
        )

        val unauthFeed = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).runMuseFeedAction(desktop, "acc_muse", "regenerate") }
        }
        assertTrue(unauthFeed.unauthorized)

        val unauthGrok = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).toggleGrokSchedule(desktop, "acc_grok", "ag_1", "auto_1", true) }
        }
        assertTrue(unauthGrok.unauthorized)

        val unauthDot = assertThrows(DesktopBridgeException::class.java) {
            runBlocking { bridgeResponding(status = { 401 }).updateDotGoal(desktop, "acc_dot", "Goal") }
        }
        assertTrue(unauthDot.unauthorized)
    }

    private fun bridgeResponding(
        responseBody: (Request) -> String = { "" },
        status: (Request) -> Int
    ) = DesktopBridgeClient(
        OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            commands.add(request)
            Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(status(request))
                .message("Test response")
                .body(responseBody(request).toResponseBody())
                .build()
        }.build()
    )

    private fun bodyOf(request: Request): String = Buffer().use { buffer ->
        request.body?.writeTo(buffer)
        buffer.readUtf8()
    }
}
