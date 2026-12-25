package com.qybaihe.botark.ui.components

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.qybaihe.botark.model.PromptTemplateContext
import com.qybaihe.botark.model.PromptTemplateInsertion
import com.qybaihe.botark.model.SlashQuery
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.model.extractPromptTemplateVariables
import com.qybaihe.botark.model.fillPromptTemplate
import com.qybaihe.botark.model.insertPromptTemplate
import com.qybaihe.botark.model.normalizePromptTrigger
import com.qybaihe.botark.model.promptTemplateUsesClipboard
import com.qybaihe.botark.service.TranscriptShare
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** A picked template waiting for its `{{variable}}` values before insertion into the draft. */
data class PendingTemplateFill(
    val template: SyncedPromptTemplate,
    val slash: SlashQuery,
    val baseText: String,
    val variables: List<String>
)

/** Matches the desktop slash menu: variables are always derived from the body, never trusted blindly. */
fun resolveTemplateVariables(template: SyncedPromptTemplate): List<String> =
    extractPromptTemplateVariables(template.body).ifEmpty { template.variables }

/**
 * Fills [template] with [values] plus composer context and replaces the active
 * `/query` span in [baseText]. The clipboard is read only when the body uses
 * `{{clipboard}}`. Returns plain draft text + caret — never auto-sends.
 */
fun buildTemplateInsertion(
    context: Context,
    template: SyncedPromptTemplate,
    slash: SlashQuery,
    baseText: String,
    values: Map<String, String>,
    botName: String
): PromptTemplateInsertion {
    val clipboard = if (promptTemplateUsesClipboard(template.body)) {
        TranscriptShare.readClipboardText(context).orEmpty()
    } else {
        ""
    }
    val date = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(Date())
    val filled = fillPromptTemplate(
        body = template.body,
        values = values,
        context = PromptTemplateContext(date = date, botName = botName, clipboard = clipboard)
    )
    return insertPromptTemplate(baseText, slash, filled)
}

@Composable
fun PromptTemplateSlashPopup(
    templates: List<SyncedPromptTemplate>,
    onPick: (SyncedPromptTemplate) -> Unit,
    modifier: Modifier = Modifier
) {
    if (templates.isEmpty()) return
    val palette = ArkColors.current
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .shadow(8.dp, shape, ambientColor = Color.Black.copy(alpha = 0.08f))
            .clip(shape)
            .background(palette.surface)
            .border(0.9.dp, palette.hairline, shape)
    ) {
        templates.take(6).forEachIndexed { idx, template ->
            PromptTemplateRow(template = template, onClick = { onPick(template) })
            if (idx < templates.take(6).lastIndex) {
                HorizontalDivider(
                    thickness = 0.6.dp,
                    color = palette.hairline,
                    modifier = Modifier.padding(start = 12.dp)
                )
            }
        }
    }
}

@Composable
private fun PromptTemplateRow(template: SyncedPromptTemplate, onClick: () -> Unit) {
    val palette = ArkColors.current
    val trigger = normalizePromptTrigger(template.trigger.orEmpty())
    val preview = template.description?.trim()?.takeIf { it.isNotEmpty() }
        ?: template.body.replace('\n', ' ').trim()
    Column(
        verticalArrangement = Arrangement.spacedBy(2.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 9.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            if (trigger.isNotEmpty()) {
                Text(
                    text = "/$trigger",
                    fontSize = 10.5.sp,
                    fontFamily = ArkMonoFamily,
                    color = palette.accent,
                    maxLines = 1,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.accent.copy(alpha = 0.10f))
                        .padding(horizontal = 6.dp, vertical = 1.5.dp)
                )
            }
            Text(
                text = template.title,
                fontSize = 13.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
        }
        if (preview.isNotEmpty()) {
            Text(
                text = preview,
                fontSize = 11.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

/** Collects `{{variable}}` values before inserting a template into the draft; never sends. */
@Composable
fun PromptTemplateFillDialog(
    template: SyncedPromptTemplate,
    variables: List<String>,
    onDismiss: () -> Unit,
    onInsert: (Map<String, String>) -> Unit
) {
    val palette = ArkColors.current
    val values = remember(template.id) { mutableStateMapOf<String, String>() }
    var initialized by remember(template.id) { mutableStateOf(false) }
    if (!initialized) {
        variables.forEach { values[it] = "" }
        initialized = true
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = template.title,
                fontSize = 16.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        },
        text = {
            Column(
                verticalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp)
                    .verticalScroll(rememberScrollState())
            ) {
                variables.forEach { name ->
                    OutlinedTextField(
                        value = values[name].orEmpty(),
                        onValueChange = { values[name] = it },
                        label = { Text(name, fontSize = 12.sp, fontFamily = ArkSansFamily) },
                        minLines = 1,
                        maxLines = 4,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { onInsert(values.toMap()) }) {
                Text(tr("插入"), color = palette.accent)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(tr("取消")) }
        }
    )
}
