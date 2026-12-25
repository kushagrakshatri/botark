package com.qybaihe.botark.service

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import com.qybaihe.botark.model.TranscriptExportApiResponse
import com.qybaihe.botark.model.sanitizeExportFilename
import com.qybaihe.botark.tr
import java.io.File

/**
 * Materializes desktop transcript exports under `cacheDir/exports/` (the only
 * directory exposed by the app's [FileProvider]) and hands them to the system
 * share sheet or clipboard.
 */
object TranscriptShare {
    private const val EXPORT_DIR = "exports"
    private const val STALE_EXPORT_MS = 24L * 60L * 60L * 1000L

    fun writeExportFile(
        context: Context,
        export: TranscriptExportApiResponse,
        fallbackStem: String
    ): File {
        val dir = File(context.cacheDir, EXPORT_DIR).apply { mkdirs() }
        pruneStaleExports(dir)
        val ext = if (export.format == "json") "json" else "md"
        val name = sanitizeExportFilename(export.filename, "$fallbackStem.$ext")
        val file = File(dir, name)
        file.writeText(export.content, Charsets.UTF_8)
        return file
    }

    fun shareExportFile(context: Context, file: File, mimeType: String) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        val mime = mimeType.substringBefore(';').trim().ifBlank { "text/plain" }
        val send = Intent(Intent.ACTION_SEND).apply {
            type = mime
            putExtra(Intent.EXTRA_STREAM, uri)
            clipData = ClipData.newRawUri(file.name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(send, tr("导出对话")).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(chooser)
    }

    fun copyToClipboard(context: Context, label: String, text: String) {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        clipboard.setPrimaryClip(ClipData.newPlainText(label, text))
    }

    /** Reads plain text from the system clipboard; returns null when unavailable or non-text. */
    fun readClipboardText(context: Context): String? {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return null
        val clip = runCatching { clipboard.primaryClip }.getOrNull() ?: return null
        if (clip.itemCount <= 0) return null
        return runCatching { clip.getItemAt(0).coerceToText(context)?.toString() }
            .getOrNull()
            ?.takeIf { it.isNotEmpty() }
    }

    private fun pruneStaleExports(dir: File) {
        val cutoff = System.currentTimeMillis() - STALE_EXPORT_MS
        runCatching {
            dir.listFiles()?.forEach { file ->
                if (file.isFile && file.lastModified() < cutoff) file.delete()
            }
        }
    }
}
