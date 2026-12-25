package com.qybaihe.botark.service

import com.qybaihe.botark.model.SyncedApproval
import com.qybaihe.botark.model.SyncedDecision
import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.WorkspaceSnapshot
import com.qybaihe.botark.tr

enum class LocalNotificationKind { DECISION, APPROVAL, MESSAGE }

sealed interface NotificationTarget {
    data object Approvals : NotificationTarget
    data class BotChat(val botId: String) : NotificationTarget
    data class RoomChat(val roomId: String) : NotificationTarget
}

/** What the user is looking at while the app is in the foreground. */
sealed interface VisibleScreen {
    data object Approvals : VisibleScreen
    data class BotChat(val botId: String) : VisibleScreen
    data class RoomChat(val roomId: String) : VisibleScreen
    data object Other : VisibleScreen
}

data class LocalNotificationItem(
    val id: String,
    val kind: LocalNotificationKind,
    val title: String,
    val body: String,
    val target: NotificationTarget
)

data class NotificationPlan(
    val toPost: List<LocalNotificationItem> = emptyList(),
    val toCancelIds: List<String> = emptyList()
) {
    companion object {
        val EMPTY = NotificationPlan()
    }
}

/**
 * Pure-Kotlin dedupe and visibility gate for local notifications (parity with
 * iOS `BotArkStore.notifyForNewPendingDecisions` and live `message`/`approvals`
 * notifications). Posts only while the app is backgrounded or the target screen
 * isn't visible, dedupes by stable id, and cancels decision/approval alerts once
 * they are no longer pending.
 */
class LocalNotificationPlanner(private val maxTrackedIds: Int = 512) {
    private val notifiedIds = LinkedHashSet<String>()
    private var primed = false

    val trackedIds: Set<String> get() = notifiedIds.toSet()

    fun reset() {
        notifiedIds.clear()
        primed = false
    }

    /**
     * Diffs a full snapshot or applied snapshot patch against the previous state.
     * The very first snapshot of a session primes existing pending items and
     * history silently so opening the app never replays old alerts.
     */
    fun planSnapshot(
        previous: WorkspaceSnapshot?,
        next: WorkspaceSnapshot,
        supportsDecisionInbox: Boolean,
        appInForeground: Boolean,
        visible: VisibleScreen?,
        nowMs: Double,
        botNameForDecision: (SyncedDecision) -> String,
        botNameForAccount: (String) -> String,
        botNameForBot: (String) -> String?
    ): NotificationPlan {
        if (!primed || previous == null) {
            prime(next, supportsDecisionInbox, nowMs)
            primed = true
            return NotificationPlan.EMPTY
        }
        val approvalsVisible = appInForeground && visible == VisibleScreen.Approvals
        val posts = mutableListOf<LocalNotificationItem>()
        val cancels = mutableListOf<String>()

        if (supportsDecisionInbox) {
            val decisionPlan = planPendingDecisions(
                next.decisions.orEmpty().filter { it.isPending(nowMs) },
                approvalsVisible,
                botNameForDecision
            )
            posts += decisionPlan.toPost
            cancels += decisionPlan.toCancelIds
        } else {
            for ((accountId, list) in next.approvals) {
                val approvalPlan = planPendingApprovals(
                    accountId = accountId,
                    pending = list.filter { it.status == "pending" },
                    approvalsVisible = approvalsVisible,
                    botName = botNameForAccount(accountId)
                )
                posts += approvalPlan.toPost
                cancels += approvalPlan.toCancelIds
            }
            // Accounts whose approval list disappeared entirely.
            for (accountId in previous.approvals.keys - next.approvals.keys) {
                cancels += clearPrefix("$PREFIX_APPROVAL$accountId:")
            }
        }

        for ((botId, list) in next.messages) {
            val seen = previous.messages[botId]?.mapTo(hashSetOf()) { it.id } ?: emptySet()
            val botVisible = appInForeground && visible == VisibleScreen.BotChat(botId)
            if (botVisible) {
                list.forEach { remember("$PREFIX_MESSAGE$botId:${it.id}") }
                continue
            }
            val name = botNameForBot(botId) ?: continue
            for (msg in list) {
                if (msg.id in seen) continue
                planIncomingMessage(botId, name, msg, chatVisible = false)?.let(posts::add)
            }
        }

        val prevRooms = previous.rooms.associateBy { it.id }
        for (room in next.rooms) {
            val prevRoom = prevRooms[room.id] ?: continue
            val seen = prevRoom.messages.mapTo(hashSetOf()) { it.id }
            val roomVisible = appInForeground && visible == VisibleScreen.RoomChat(room.id)
            for (msg in room.messages) {
                if (msg.id in seen) continue
                planIncomingRoomMessage(room.id, room.title, msg, roomVisible)?.let(posts::add)
            }
        }

        return NotificationPlan(posts, cancels)
    }

    fun planLiveDecisions(
        decisions: List<SyncedDecision>,
        supportsDecisionInbox: Boolean,
        appInForeground: Boolean,
        visible: VisibleScreen?,
        nowMs: Double,
        botNameForDecision: (SyncedDecision) -> String
    ): NotificationPlan {
        if (!primed) {
            primeDecisions(decisions.filter { it.isPending(nowMs) })
            primed = true
            return NotificationPlan.EMPTY
        }
        if (!supportsDecisionInbox) return NotificationPlan.EMPTY
        return planPendingDecisions(
            decisions.filter { it.isPending(nowMs) },
            approvalsVisible = appInForeground && visible == VisibleScreen.Approvals,
            botNameForDecision = botNameForDecision
        )
    }

    fun planLiveApprovals(
        accountId: String,
        pending: List<SyncedApproval>,
        supportsDecisionInbox: Boolean,
        appInForeground: Boolean,
        visible: VisibleScreen?,
        botName: String
    ): NotificationPlan {
        // Desktops with `decisions-v1` surface approvals as unified decisions instead.
        if (supportsDecisionInbox) return NotificationPlan.EMPTY
        if (!primed) {
            primeApprovals(accountId, pending.filter { it.status == "pending" })
            primed = true
            return NotificationPlan.EMPTY
        }
        return planPendingApprovals(
            accountId = accountId,
            pending = pending.filter { it.status == "pending" },
            approvalsVisible = appInForeground && visible == VisibleScreen.Approvals,
            botName = botName
        )
    }

    fun planLiveMessage(
        botId: String,
        botName: String,
        message: SyncedMessage,
        appInForeground: Boolean,
        visible: VisibleScreen?
    ): NotificationPlan {
        val chatVisible = appInForeground && visible == VisibleScreen.BotChat(botId)
        val item = planIncomingMessage(botId, botName, message, chatVisible)
        return if (item != null) NotificationPlan(listOf(item)) else NotificationPlan.EMPTY
    }

    private fun planPendingDecisions(
        pending: List<SyncedDecision>,
        approvalsVisible: Boolean,
        botNameForDecision: (SyncedDecision) -> String
    ): NotificationPlan {
        val pendingIds = pending.mapTo(hashSetOf()) { "$PREFIX_DECISION${it.id}" }
        val cancels = notifiedIds.filter { it.startsWith(PREFIX_DECISION) && it !in pendingIds }
        notifiedIds.removeAll(cancels.toSet())
        val posts = mutableListOf<LocalNotificationItem>()
        for (decision in pending) {
            val id = "$PREFIX_DECISION${decision.id}"
            if (!remember(id)) continue
            if (approvalsVisible) continue
            posts.add(
                LocalNotificationItem(
                    id = id,
                    kind = LocalNotificationKind.DECISION,
                    title = tr("${botNameForDecision(decision)} 需要你的决策"),
                    body = previewText(decision.title),
                    target = NotificationTarget.Approvals
                )
            )
        }
        return NotificationPlan(posts, cancels)
    }

    private fun planPendingApprovals(
        accountId: String,
        pending: List<SyncedApproval>,
        approvalsVisible: Boolean,
        botName: String
    ): NotificationPlan {
        val prefix = "$PREFIX_APPROVAL$accountId:"
        val pendingIds = pending.mapTo(hashSetOf()) { "$prefix${it.id}" }
        val cancels = notifiedIds.filter { it.startsWith(prefix) && it !in pendingIds }
        notifiedIds.removeAll(cancels.toSet())
        val posts = mutableListOf<LocalNotificationItem>()
        for (approval in pending) {
            val id = "$prefix${approval.id}"
            if (!remember(id)) continue
            if (approvalsVisible) continue
            posts.add(
                LocalNotificationItem(
                    id = id,
                    kind = LocalNotificationKind.APPROVAL,
                    title = tr("$botName 需要安全审批"),
                    body = previewText(approval.title),
                    target = NotificationTarget.Approvals
                )
            )
        }
        return NotificationPlan(posts, cancels)
    }

    private fun planIncomingMessage(
        botId: String,
        botName: String,
        message: SyncedMessage,
        chatVisible: Boolean
    ): LocalNotificationItem? {
        if (message.isUser) return null
        val body = previewText(message.text)
        if (body.isEmpty()) return null
        val id = "$PREFIX_MESSAGE$botId:${message.id}"
        if (!remember(id)) return null
        if (chatVisible) return null
        return LocalNotificationItem(
            id = id,
            kind = LocalNotificationKind.MESSAGE,
            title = botName,
            body = body,
            target = NotificationTarget.BotChat(botId)
        )
    }

    private fun planIncomingRoomMessage(
        roomId: String,
        roomTitle: String,
        message: SyncedRoomMessage,
        roomVisible: Boolean
    ): LocalNotificationItem? {
        if (message.isUser || message.notice == true) return null
        val body = previewText(message.text)
        if (body.isEmpty()) return null
        val id = "$PREFIX_ROOM$roomId:${message.id}"
        if (!remember(id)) return null
        if (roomVisible) return null
        return LocalNotificationItem(
            id = id,
            kind = LocalNotificationKind.MESSAGE,
            title = roomTitle,
            body = previewText("${message.author}: $body", BODY_MAX_CHARS + message.author.length + 2),
            target = NotificationTarget.RoomChat(roomId)
        )
    }

    private fun prime(snapshot: WorkspaceSnapshot, supportsDecisionInbox: Boolean, nowMs: Double) {
        primeDecisions(snapshot.decisions.orEmpty().filter { it.isPending(nowMs) })
        if (!supportsDecisionInbox) {
            for ((accountId, list) in snapshot.approvals) {
                primeApprovals(accountId, list.filter { it.status == "pending" })
            }
        }
        for ((botId, list) in snapshot.messages) {
            list.forEach { remember("$PREFIX_MESSAGE$botId:${it.id}") }
        }
        for (room in snapshot.rooms) {
            room.messages.forEach { remember("$PREFIX_ROOM${room.id}:${it.id}") }
        }
    }

    private fun primeDecisions(pending: List<SyncedDecision>) {
        pending.forEach { remember("$PREFIX_DECISION${it.id}") }
    }

    private fun primeApprovals(accountId: String, pending: List<SyncedApproval>) {
        pending.forEach { remember("$PREFIX_APPROVAL$accountId:${it.id}") }
    }

    private fun clearPrefix(prefix: String): List<String> {
        val cleared = notifiedIds.filter { it.startsWith(prefix) }
        notifiedIds.removeAll(cleared.toSet())
        return cleared
    }

    /** Returns true when [id] was newly recorded, false if it had already been seen. */
    private fun remember(id: String): Boolean {
        if (!notifiedIds.add(id)) return false
        while (notifiedIds.size > maxTrackedIds) {
            val eldest = notifiedIds.iterator()
            if (!eldest.hasNext()) break
            eldest.next()
            eldest.remove()
        }
        return true
    }

    companion object {
        const val PREFIX_DECISION = "decision:"
        const val PREFIX_APPROVAL = "approval:"
        const val PREFIX_MESSAGE = "msg:"
        const val PREFIX_ROOM = "room:"
        const val BODY_MAX_CHARS = 120

        fun previewText(raw: String, maxChars: Int = BODY_MAX_CHARS): String =
            raw.replace(Regex("\\s+"), " ").trim().take(maxChars)

        /** Deterministic positive Android notification id for a stable dedupe key. */
        fun androidNotificationId(id: String): Int =
            (id.hashCode() and 0x7FFFFFFF).coerceAtLeast(1)
    }
}
