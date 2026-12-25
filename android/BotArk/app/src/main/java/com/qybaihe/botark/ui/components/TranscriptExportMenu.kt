package com.qybaihe.botark.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkSansFamily

/** Top-bar overflow menu with transcript export (Markdown/JSON) and Copy as Markdown. */
@Composable
fun TranscriptExportMenu(
    enabled: Boolean,
    busy: Boolean,
    onExport: (format: String) -> Unit,
    onCopyMarkdown: () -> Unit
) {
    val palette = ArkColors.current
    var expanded by remember { mutableStateOf(false) }
    Box {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, CircleShape)
                .clickable(enabled = !busy) { expanded = true }
        ) {
            if (busy) {
                CircularProgressIndicator(
                    strokeWidth = 1.8.dp,
                    color = palette.textSecondary,
                    modifier = Modifier.size(15.dp)
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.MoreVert,
                    contentDescription = tr("导出对话"),
                    tint = if (enabled) palette.textPrimary else palette.textTertiary,
                    modifier = Modifier.size(17.dp)
                )
            }
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false }
        ) {
            DropdownMenuItem(
                text = { Text(tr("导出 Markdown…"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                enabled = enabled,
                onClick = {
                    expanded = false
                    onExport("md")
                }
            )
            DropdownMenuItem(
                text = { Text(tr("导出 JSON…"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                enabled = enabled,
                onClick = {
                    expanded = false
                    onExport("json")
                }
            )
            DropdownMenuItem(
                text = { Text(tr("复制为 Markdown"), fontSize = 13.5.sp, fontFamily = ArkSansFamily) },
                enabled = enabled,
                onClick = {
                    expanded = false
                    onCopyMarkdown()
                }
            )
        }
    }
}
