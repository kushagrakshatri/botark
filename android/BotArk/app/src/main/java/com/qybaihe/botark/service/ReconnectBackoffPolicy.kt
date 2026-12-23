package com.qybaihe.botark.service

import kotlin.math.min
import kotlin.math.pow

/**
 * Exponential reconnect backoff (3s → 6s → 12s → 24s → 30s cap) with ±20% jitter.
 * HTTP snapshot success never resets [attempt]; only a WebSocket that stays open
 * for at least [stabilityThresholdMs] (30s) resets it.
 */
class ReconnectBackoffPolicy(
    val baseDelayMs: Long = DEFAULT_BASE_DELAY_MS,
    val maxDelayMs: Long = DEFAULT_MAX_DELAY_MS,
    val stabilityThresholdMs: Long = DEFAULT_STABILITY_THRESHOLD_MS,
    private val randomUnit: () -> Double = { Math.random() },
    private val nowMs: () -> Long = System::currentTimeMillis
) {
    var attempt: Int = 0
        private set
    var connectedAtMs: Long? = null
        private set
    var receivedFirstFrame: Boolean = false
        private set

    fun baseStepMs(forAttempt: Int): Long {
        val exponent = (forAttempt - 1).coerceIn(0, 16)
        return min(maxDelayMs.toDouble(), baseDelayMs * 2.0.pow(exponent)).toLong()
    }

    fun jitterBoundsMs(forAttempt: Int): Pair<Long, Long> {
        val base = baseStepMs(forAttempt)
        return ((base * (1.0 - JITTER_FRACTION)).toLong() to (base * (1.0 + JITTER_FRACTION)).toLong())
    }

    fun nextDelayMs(): Long {
        attempt += 1
        val (lower, upper) = jitterBoundsMs(attempt)
        val unit = randomUnit().coerceIn(0.0, 1.0)
        return lower + ((upper - lower) * unit).toLong()
    }

    fun markHandshakeOpened(atMs: Long = nowMs()) {
        if (connectedAtMs == null) connectedAtMs = atMs
        receivedFirstFrame = false
    }

    fun markInboundFrame(atMs: Long = nowMs()) {
        receivedFirstFrame = true
        resetIfStable(atMs)
    }

    fun resetIfStable(atMs: Long = nowMs()): Boolean {
        val opened = connectedAtMs ?: return false
        if (atMs - opened < stabilityThresholdMs) return false
        attempt = 0
        return true
    }

    fun markDisconnected() {
        connectedAtMs = null
        receivedFirstFrame = false
    }

    fun reset() {
        attempt = 0
        connectedAtMs = null
        receivedFirstFrame = false
    }

    companion object {
        const val DEFAULT_BASE_DELAY_MS = 3_000L
        const val DEFAULT_MAX_DELAY_MS = 30_000L
        const val DEFAULT_STABILITY_THRESHOLD_MS = 30_000L
        const val JITTER_FRACTION = 0.2
    }
}
