package com.qybaihe.botark

import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.MOBILE_CAP_DECISIONS
import com.qybaihe.botark.model.MOBILE_CAP_SECRET_INPUT
import com.qybaihe.botark.service.DesktopBridgeClient
import com.qybaihe.botark.service.ReconnectBackoffPolicy
import com.qybaihe.botark.viewmodel.BotArkUiState
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReconnectBackoffTest {
    @Test
    fun backoffEscalatesWithJitterAndResetsOnlyAfterStableWebSocket() {
        var now = 1_000_000L
        val low = ReconnectBackoffPolicy(randomUnit = { 0.0 }, nowMs = { now })
        val mid = ReconnectBackoffPolicy(randomUnit = { 0.5 }, nowMs = { now })
        val high = ReconnectBackoffPolicy(randomUnit = { 1.0 }, nowMs = { now })

        val expectedSteps = listOf(3_000L, 6_000L, 12_000L, 24_000L, 30_000L, 30_000L)
        for (step in expectedSteps) {
            assertEquals((step * 0.8).toLong(), low.nextDelayMs())
            assertEquals(step, mid.nextDelayMs())
            assertEquals((step * 1.2).toLong(), high.nextDelayMs())
        }
        assertEquals(6, mid.attempt)

        // HTTP snapshot success + a brief WS session (<30s) must not reset backoff.
        mid.markHandshakeOpened()
        now += 400
        mid.markInboundFrame()
        assertTrue(mid.receivedFirstFrame)
        now += 29_500
        assertFalse(mid.resetIfStable())
        assertEquals(6, mid.attempt)
        mid.markDisconnected()
        assertEquals(30_000L, mid.nextDelayMs())
        assertEquals(7, mid.attempt)

        // A WS session that stays open >= 30s resets backoff to step 1.
        now += 10_000
        mid.markHandshakeOpened()
        now += 30_000
        assertTrue(mid.resetIfStable())
        assertEquals(0, mid.attempt)
        assertEquals(3_000L, mid.nextDelayMs())
    }

    @Test
    fun syncingStateKeepsHttpCommandsAvailableWithoutClaimingLiveBridge() {
        val syncing = BridgeConnectionState.Syncing("Mac", "192.168.1.20")
        assertFalse(syncing.isBridgeConnected)
        assertTrue(syncing.isDesktopReachable)
        assertTrue(BridgeConnectionState.Connected("Mac", "192.168.1.20").isBridgeConnected)
        assertFalse(BridgeConnectionState.Offline("Mac").isDesktopReachable)
        assertFalse(BridgeConnectionState.Connecting.isDesktopReachable)

        val state = BotArkUiState(
            connectionState = syncing,
            desktopCapabilities = setOf(MOBILE_CAP_DECISIONS, MOBILE_CAP_SECRET_INPUT)
        )
        assertTrue(state.supportsDecisionInbox)
        assertTrue(state.supportsSecretInput)
        assertFalse(state.copy(connectionState = BridgeConnectionState.Offline("Mac")).supportsDecisionInbox)
    }

    @Test
    fun dedicatedWebSocketClientDisablesReadTimeoutAndPingsEvery15Seconds() {
        val bridge = DesktopBridgeClient()
        assertEquals(0, bridge.wsClient.readTimeoutMillis)
        assertEquals(15_000, bridge.wsClient.pingIntervalMillis)
    }

    @Test
    fun disconnectDiagnosticsNeverLeakTokensIpsOrPaths() {
        val failure = IOException("Failed to connect ws://192.168.1.50:19472/ws?token=super-secret-token /data/user/0/secret")
        val summary = DesktopBridgeClient.describeWebSocketDisconnect(
            closeCode = 1006,
            closeReason = "token=super-secret-token 192.168.1.50",
            error = failure,
            httpStatus = 401
        )
        assertTrue(summary.contains("close=1006 (abnormal)"))
        assertTrue(summary.contains("HTTP 401"))
        assertTrue(summary.contains("IOException"))
        assertFalse(summary.contains("super-secret-token"))
        assertFalse(summary.contains("192.168.1.50"))
        assertFalse(summary.contains("/data/user"))

        val revoked = DesktopBridgeClient.describeWebSocketDisconnect(closeCode = 4001, closeReason = "Revoked")
        assertTrue(revoked.contains("close=4001 (revoked)"))
        assertTrue(revoked.contains("Revoked"))
    }

    @Test
    fun syncingLabelsTranslateToJapaneseAndKorean() {
        assertEquals("Mac · 同期中", UiText.tr("Mac · 同步中", isJapanese = true))
        assertEquals("Mac · 동기화 중", UiText.tr("Mac · 同步中", AppLanguage.KO))
        assertEquals("Mac · 同期中 · 4 名のメンバー", UiText.tr("Mac · 同步中 · 4 位成员", isJapanese = true))
        assertEquals("Mac · 동기화 중 · 멤버 4명", UiText.tr("Mac · 同步中 · 4 位成员", AppLanguage.KO))
    }
}
