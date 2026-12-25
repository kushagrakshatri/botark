package com.qybaihe.botark

import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedApproval
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedDecision
import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedRoom
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.WorkspaceSnapshot
import com.qybaihe.botark.service.LocalNotificationKind
import com.qybaihe.botark.service.LocalNotificationPlanner
import com.qybaihe.botark.service.NotificationTarget
import com.qybaihe.botark.service.VisibleScreen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LocalNotificationPlannerTest {
    private fun decision(id: String, expiresAt: Double? = null) = SyncedDecision(
        id = id,
        source = "internal",
        platformId = "internal",
        title = "Approve $id",
        createdAt = 10.0,
        expiresAt = expiresAt,
        status = "pending",
        sourceName = "Mini App"
    )

    @Test
    fun firstSnapshotPrimesSilentlyAndOnlyNewDecisionsNotify() {
        val planner = LocalNotificationPlanner()
        val initial = WorkspaceSnapshot(decisions = listOf(decision("d1")))
        val primed = planner.planSnapshot(
            previous = null,
            next = initial,
            supportsDecisionInbox = true,
            appInForeground = false,
            visible = null,
            nowMs = 100.0,
            botNameForDecision = { "Qwen" },
            botNameForAccount = { "Bot" },
            botNameForBot = { null }
        )
        assertTrue(primed.toPost.isEmpty())
        assertTrue(primed.toCancelIds.isEmpty())

        // Same pending decision again -> deduped.
        val dup = planner.planLiveDecisions(
            decisions = listOf(decision("d1")),
            supportsDecisionInbox = true,
            appInForeground = false,
            visible = null,
            nowMs = 100.0,
            botNameForDecision = { "Qwen" }
        )
        assertTrue(dup.toPost.isEmpty())

        // A brand-new pending decision posts once with a deep-link target.
        val next = planner.planLiveDecisions(
            decisions = listOf(decision("d1"), decision("d2")),
            supportsDecisionInbox = true,
            appInForeground = false,
            visible = null,
            nowMs = 100.0,
            botNameForDecision = { "Qwen" }
        )
        assertEquals(listOf("decision:d2"), next.toPost.map { it.id })
        assertEquals(LocalNotificationKind.DECISION, next.toPost.first().kind)
        assertEquals(NotificationTarget.Approvals, next.toPost.first().target)
        assertEquals("Approve d2", next.toPost.first().body)

        // When d2 resolves, its delivered notification is cancelled; a later re-request notifies again.
        val cleared = planner.planLiveDecisions(
            decisions = listOf(decision("d1")),
            supportsDecisionInbox = true,
            appInForeground = false,
            visible = null,
            nowMs = 100.0,
            botNameForDecision = { "Qwen" }
        )
        assertEquals(listOf("decision:d2"), cleared.toCancelIds)
        assertFalseTracked(planner, "decision:d2")

        val reRequested = planner.planLiveDecisions(
            decisions = listOf(decision("d1"), decision("d2")),
            supportsDecisionInbox = true,
            appInForeground = false,
            visible = null,
            nowMs = 100.0,
            botNameForDecision = { "Qwen" }
        )
        assertEquals(listOf("decision:d2"), reRequested.toPost.map { it.id })
    }

    @Test
    fun suppressesDecisionsWhileApprovalsScreenIsVisibleInForeground() {
        val planner = LocalNotificationPlanner()
        planner.planLiveDecisions(emptyList(), true, false, null, 100.0) { "Bot" }
        val suppressed = planner.planLiveDecisions(
            decisions = listOf(decision("d1")),
            supportsDecisionInbox = true,
            appInForeground = true,
            visible = VisibleScreen.Approvals,
            nowMs = 100.0,
            botNameForDecision = { "Bot" }
        )
        assertTrue(suppressed.toPost.isEmpty())
        // Still deduped: leaving the screen later must not replay the old alert.
        val later = planner.planLiveDecisions(
            decisions = listOf(decision("d1")),
            supportsDecisionInbox = true,
            appInForeground = false,
            visible = null,
            nowMs = 100.0,
            botNameForDecision = { "Bot" }
        )
        assertTrue(later.toPost.isEmpty())
    }

    @Test
    fun legacyApprovalsNotifyOnlyWithoutDecisionInboxAndCancelWhenCleared() {
        val planner = LocalNotificationPlanner()
        planner.planLiveApprovals("acc_1", emptyList(), false, false, null, "Hermes")
        val gated = planner.planLiveApprovals(
            accountId = "acc_1",
            pending = listOf(SyncedApproval(id = "a1", title = "Run ls")),
            supportsDecisionInbox = true,
            appInForeground = false,
            visible = null,
            botName = "Hermes"
        )
        assertTrue(gated.toPost.isEmpty())

        val posted = planner.planLiveApprovals(
            accountId = "acc_1",
            pending = listOf(SyncedApproval(id = "a1", title = "Run ls")),
            supportsDecisionInbox = false,
            appInForeground = true,
            visible = VisibleScreen.Other,
            botName = "Hermes"
        )
        assertEquals(listOf("approval:acc_1:a1"), posted.toPost.map { it.id })
        assertEquals(LocalNotificationKind.APPROVAL, posted.toPost.first().kind)

        val cleared = planner.planLiveApprovals("acc_1", emptyList(), false, false, null, "Hermes")
        assertEquals(listOf("approval:acc_1:a1"), cleared.toCancelIds)
    }

    @Test
    fun incomingMessagesRespectVisibilityIgnoreUserEchoesAndDedupe() {
        val planner = LocalNotificationPlanner()
        val botReply = SyncedMessage("m1", "bot_a", role = "bot", text = "Hello\n\nthere   friend")
        val userEcho = SyncedMessage("m0", "bot_a", role = "user", text = "hi")

        assertTrue(planner.planLiveMessage("bot_a", "Doubao", userEcho, false, null).toPost.isEmpty())
        // Visible chat in foreground -> suppressed (but recorded so it won't fire later).
        assertTrue(
            planner.planLiveMessage("bot_a", "Doubao", botReply, true, VisibleScreen.BotChat("bot_a")).toPost.isEmpty()
        )
        assertTrue(planner.planLiveMessage("bot_a", "Doubao", botReply, false, null).toPost.isEmpty())

        val other = SyncedMessage("m2", "bot_a", role = "bot", text = "Second reply")
        // Foreground on a different chat -> still notifies.
        val plan = planner.planLiveMessage("bot_a", "Doubao", other, true, VisibleScreen.BotChat("bot_b"))
        assertEquals(listOf("msg:bot_a:m2"), plan.toPost.map { it.id })
        assertEquals(NotificationTarget.BotChat("bot_a"), plan.toPost.first().target)

        val multiline = SyncedMessage("m3", "bot_a", role = "bot", text = "Hello\n\nthere   friend")
        val collapsed = planner.planLiveMessage("bot_a", "Doubao", multiline, false, null)
        assertEquals("Hello there friend", collapsed.toPost.first().body)

        val long = SyncedMessage("m4", "bot_a", role = "bot", text = "x".repeat(300))
        val truncated = planner.planLiveMessage("bot_a", "Doubao", long, false, null)
        assertEquals(LocalNotificationPlanner.BODY_MAX_CHARS, truncated.toPost.first().body.length)
    }

    @Test
    fun snapshotDiffNotifiesNewBotAndRoomAssistantMessages() {
        val planner = LocalNotificationPlanner()
        val bots = listOf(SyncedBot("bot_a", PlatformId.DOUBAO, "Doubao", activeAccountId = "acc_a"))
        val base = WorkspaceSnapshot(
            bots = bots,
            messages = mapOf("bot_a" to listOf(SyncedMessage("m1", "bot_a", role = "user", text = "hi"))),
            rooms = listOf(
                SyncedRoom(
                    id = "room_1",
                    title = "Launch",
                    messages = listOf(SyncedRoomMessage("r1", "User", text = "go"))
                )
            )
        )
        planner.planSnapshot(null, base, true, false, null, 100.0, { "Bot" }, { "Bot" }, { "Doubao" })

        val next = base.copy(
            messages = mapOf(
                "bot_a" to base.messages["bot_a"]!! + SyncedMessage("m2", "bot_a", role = "bot", text = "done")
            ),
            rooms = listOf(
                base.rooms.first().copy(
                    messages = base.rooms.first().messages + listOf(
                        SyncedRoomMessage("r2", "Qwen", authorBotId = "bot_q", text = "shipped"),
                        SyncedRoomMessage("r3", "System", text = "notice", notice = true)
                    )
                )
            )
        )
        val plan = planner.planSnapshot(base, next, true, false, null, 100.0, { "Bot" }, { "Bot" }, { "Doubao" })
        assertEquals(listOf("msg:bot_a:m2", "room:room_1:r2"), plan.toPost.map { it.id })
        assertEquals(NotificationTarget.RoomChat("room_1"), plan.toPost[1].target)
        assertTrue(plan.toPost[1].body.startsWith("Qwen:"))
    }

    @Test
    fun androidNotificationIdsArePositiveAndDeterministic() {
        val a = LocalNotificationPlanner.androidNotificationId("decision:d1")
        val b = LocalNotificationPlanner.androidNotificationId("decision:d1")
        val c = LocalNotificationPlanner.androidNotificationId("decision:d2")
        assertTrue(a > 0)
        assertEquals(a, b)
        assertNotEquals(a, c)
    }

    private fun assertFalseTracked(planner: LocalNotificationPlanner, id: String) {
        assertTrue("expected $id to be cleared", id !in planner.trackedIds)
    }
}
