package com.qybaihe.botark

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationNavReducerTest {
    @Test
    fun repeatTapsOnSameTargetProduceDistinctEventsWithIncreasingNonces() {
        val reducer = NotificationNavReducer()
        val first = reducer.reduce(NotificationNavReducer.TAB_APPROVALS, null, null)
        val second = reducer.reduce(NotificationNavReducer.TAB_APPROVALS, null, null)
        val third = reducer.reduce(NotificationNavReducer.TAB_APPROVALS, null, null)
        assertEquals(NavTab.APPROVALS, first?.target?.tab)
        assertEquals(first?.target, second?.target)
        // Distinct data-class instances so Compose state/LaunchedEffect re-runs on every tap.
        assertNotEquals(first, second)
        assertNotEquals(second, third)
        assertTrue(first!!.nonce < second!!.nonce)
        assertTrue(second.nonce < third!!.nonce)
        assertEquals(3L, reducer.lastNonce)
    }

    @Test
    fun mapsBotRoomAndSyncTargetsAndClearsBlankIds() {
        val reducer = NotificationNavReducer()
        val bot = reducer.reduce(NotificationNavReducer.TAB_CHATS, "bot_1", "ignored_room")
        assertEquals(NotificationNavTarget(NavTab.CHATS, botId = "bot_1"), bot?.target)

        val chatsRoot = reducer.reduce(NotificationNavReducer.TAB_CHATS, "  ", null)
        assertEquals(NotificationNavTarget(NavTab.CHATS, botId = null), chatsRoot?.target)

        val room = reducer.reduce(NotificationNavReducer.TAB_ROOMS, "ignored_bot", "room_9")
        assertEquals(NotificationNavTarget(NavTab.ROOMS, roomId = "room_9"), room?.target)

        val sync = reducer.reduce(NotificationNavReducer.TAB_SYNC, null, null)
        assertEquals(NavTab.SYNC, sync?.target?.tab)

        val home = reducer.reduce(NotificationNavReducer.TAB_HOME, null, null)
        assertEquals(NavTab.HOME, home?.target?.tab)
    }

    @Test
    fun ignoresUnknownTabsWithoutAdvancingNonce() {
        val reducer = NotificationNavReducer()
        assertNull(reducer.reduce(null, "bot_1", null))
        assertNull(reducer.reduce("unknown", null, null))
        assertEquals(0L, reducer.lastNonce)
        val valid = reducer.reduce(NotificationNavReducer.TAB_APPROVALS, null, null)
        assertEquals(1L, valid?.nonce)
    }
}
