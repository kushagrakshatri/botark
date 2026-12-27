package com.qybaihe.botark

/** Compose-free mirror of [MainTab] so navigation reduction is unit-testable on the JVM. */
enum class NavTab { HOME, CHATS, ROOMS, APPROVALS, SYNC }

/** Where a notification tap (or debug intent) should land inside [MainActivity]. */
data class NotificationNavTarget(
    val tab: NavTab,
    val botId: String? = null,
    val roomId: String? = null
)

/**
 * A navigation request stamped with a monotonically increasing [nonce] so two
 * taps on the same notification target (e.g. approval #1, switch tab, approval #2)
 * produce distinct values and always re-trigger Compose navigation under `singleTask`.
 */
data class NotificationNavEvent(
    val target: NotificationNavTarget,
    val nonce: Long
)

class NotificationNavReducer {
    private var counter: Long = 0L

    val lastNonce: Long get() = counter

    fun reduce(tabExtra: String?, botIdExtra: String?, roomIdExtra: String?): NotificationNavEvent? {
        val target = when (tabExtra) {
            TAB_HOME -> NotificationNavTarget(NavTab.HOME)
            TAB_APPROVALS -> NotificationNavTarget(NavTab.APPROVALS)
            TAB_CHATS -> NotificationNavTarget(
                tab = NavTab.CHATS,
                botId = botIdExtra?.takeIf { it.isNotBlank() }
            )
            TAB_ROOMS -> NotificationNavTarget(
                tab = NavTab.ROOMS,
                roomId = roomIdExtra?.takeIf { it.isNotBlank() }
            )
            TAB_SYNC -> NotificationNavTarget(NavTab.SYNC)
            else -> return null
        }
        counter += 1
        return NotificationNavEvent(target = target, nonce = counter)
    }

    companion object {
        const val TAB_HOME = "home"
        const val TAB_APPROVALS = "approvals"
        const val TAB_CHATS = "chats"
        const val TAB_ROOMS = "rooms"
        const val TAB_SYNC = "sync"
    }
}
