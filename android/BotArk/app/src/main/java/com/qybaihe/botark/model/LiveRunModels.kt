package com.qybaihe.botark.model

import com.qybaihe.botark.tr

/** Client-side cap for an untrusted `lastSummary` string shown in the Live Runs card. */
const val LIVE_RUN_SUMMARY_MAX_CHARS = 160

/** Strips control/bidi characters, collapses whitespace and caps length on a code-point boundary. */
fun sanitizeLiveRunSummary(raw: String?, maxChars: Int = LIVE_RUN_SUMMARY_MAX_CHARS): String? {
    if (raw.isNullOrBlank() || maxChars <= 0) return null
    val cleaned = buildString(raw.length) {
        var pendingSpace = false
        for (ch in raw) {
            val cp = ch.code
            val bidi = cp == 0x061C || cp == 0x200E || cp == 0x200F ||
                cp in 0x202A..0x202E || cp in 0x2066..0x2069
            if (bidi || (ch.isISOControl() && !ch.isWhitespace())) continue
            if (ch.isWhitespace()) {
                pendingSpace = isNotEmpty()
            } else {
                if (pendingSpace) append(' ')
                pendingSpace = false
                append(ch)
            }
        }
    }
    if (cleaned.isEmpty()) return null
    if (cleaned.codePointCount(0, cleaned.length) <= maxChars) return cleaned
    val end = cleaned.offsetByCodePoints(0, maxChars)
    return cleaned.substring(0, end)
}

/** Localized phase pill text; unknown future phases fall back to a generic running label. */
fun liveRunPhaseLabel(phase: String): String = when (phase) {
    "queued" -> tr("排队中")
    "connecting" -> tr("连接中")
    "streaming" -> tr("回复中")
    "waiting_tool" -> tr("等待工具")
    "waiting_approval" -> tr("等待审批")
    "retrying" -> tr("重试中")
    else -> tr("运行中")
}

/** Phase tone bucket used by the Live Runs card (`neutral`, `busy`, `online`, `attention`). */
fun liveRunPhaseTone(phase: String): String = when (phase) {
    "queued" -> "neutral"
    "connecting", "waiting_tool" -> "busy"
    "streaming" -> "online"
    "waiting_approval", "retrying" -> "attention"
    else -> "busy"
}

/** Ticking elapsed clock (`M:SS`, or `H:MM:SS` past an hour); clamps negative/invalid starts to `0:00`. */
fun formatLiveRunElapsed(startedAtMs: Long, nowMs: Long): String {
    if (startedAtMs <= 0L) return "0:00"
    val totalSeconds = ((nowMs - startedAtMs).coerceAtLeast(0L)) / 1000L
    val hours = totalSeconds / 3600L
    val minutes = (totalSeconds % 3600L) / 60L
    val seconds = totalSeconds % 60L
    val ss = seconds.toString().padStart(2, '0')
    return if (hours > 0L) {
        "$hours:${minutes.toString().padStart(2, '0')}:$ss"
    } else {
        "$minutes:$ss"
    }
}

/** Deterministic ordering: stuck runs first, then approval/retry waits, then longest-running. */
fun sortLiveRuns(runs: List<SyncedLiveRun>): List<SyncedLiveRun> =
    runs.sortedWith(
        compareBy<SyncedLiveRun> { run ->
            when {
                run.stuck -> 0
                run.phase == "waiting_approval" -> 1
                run.phase == "retrying" -> 2
                else -> 3
            }
        }.thenBy { it.startedAt }.thenBy { it.runId }
    )

/** Strips directory segments, control characters and leading dots from a desktop-supplied export filename. */
fun sanitizeExportFilename(raw: String?, fallback: String): String {
    val cleaned = raw.orEmpty()
        .substringAfterLast('/')
        .substringAfterLast('\\')
        .filter { !it.isISOControl() && it != ':' && it != '*' && it != '?' && it != '"' && it != '<' && it != '>' && it != '|' }
        .trim()
        .trimStart('.')
        .take(120)
        .trim()
    return cleaned.ifBlank { fallback }
}
