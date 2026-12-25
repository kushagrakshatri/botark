import SwiftUI
import UIKit

/// Shared `/` prompt-template state for the chat and room composers.
/// Selecting a template only ever edits the draft — it never sends.
@Observable
@MainActor
final class PromptTemplateComposerState {
    /// True while an IME (Japanese / Chinese / Korean) has uncommitted marked text.
    var isComposing = false
    /// One-shot UTF-16 caret offset handed to `ComposerTextView` for `{{cursor}}`.
    var pendingCaretUTF16: Int?
    /// Template awaiting `{{variable}}` values in the fill sheet.
    var fillingTemplate: SyncedPromptTemplate?

    func slashQuery(in draft: String) -> PromptTemplateEngine.SlashQuery? {
        PromptTemplateEngine.activeSlashQuery(in: draft, isComposing: isComposing)
    }

    func suggestions(in draft: String, templates: [SyncedPromptTemplate], limit: Int = 6) -> [SyncedPromptTemplate] {
        guard let query = slashQuery(in: draft) else { return [] }
        return PromptTemplateEngine.filter(templates, query: query.query, limit: limit)
    }

    /// Tap on a popup row: open the fill sheet when the template has user variables, else insert now.
    func select(
        _ template: SyncedPromptTemplate,
        draft: inout String,
        contextName: String,
        clipboardProvider: @MainActor () -> String? = { UIPasteboard.general.string }
    ) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if !template.fillableVariables.isEmpty {
            fillingTemplate = template
            return
        }
        insert(template, values: [:], draft: &draft, contextName: contextName, clipboardProvider: clipboardProvider)
    }

    /// Inserts the filled template into `draft` and requests caret placement. Never sends.
    func insert(
        _ template: SyncedPromptTemplate,
        values: [String: String],
        draft: inout String,
        contextName: String,
        clipboardProvider: @MainActor () -> String? = { UIPasteboard.general.string }
    ) {
        // Only read the system pasteboard when the template actually uses `{{clipboard}}`.
        let clipboard = PromptTemplateEngine.usesClipboard(template.body) ? (clipboardProvider() ?? "") : ""
        let context = PromptTemplateEngine.FillContext(
            date: PromptTemplateEngine.isoDateString(),
            botName: contextName,
            clipboard: clipboard
        )
        let result = PromptTemplateEngine.inserting(template: template, values: values, context: context, into: draft)
        draft = result.text
        pendingCaretUTF16 = result.caretUTF16
        fillingTemplate = nil
    }
}

/// Filtered popup shown above the composer while a leading `/query` is active.
struct PromptTemplateSlashPopup: View {
    let suggestions: [SyncedPromptTemplate]
    let query: String
    let onSelect: (SyncedPromptTemplate) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "slash.circle.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(ArkTheme.accent)
                Text(String(localized: "Prompt Templates"))
                    .font(ArkFont.semibold(11))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 4)
                Text(String(localized: "Inserts into draft"))
                    .font(ArkFont.regular(10))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 12)
            .padding(.top, 9)
            .padding(.bottom, 6)

            Divider().overlay(ArkTheme.hairline)

            if suggestions.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11))
                        .foregroundStyle(.tertiary)
                    Text(
                        query.isEmpty
                            ? String(localized: "No prompt templates on this desktop yet.")
                            : String(localized: "No matching templates")
                    )
                    .font(ArkFont.regular(12))
                    .foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 11)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(Array(suggestions.enumerated()), id: \.element.id) { idx, template in
                            Button {
                                onSelect(template)
                            } label: {
                                templateRow(template)
                            }
                            .buttonStyle(.plain)
                            if idx < suggestions.count - 1 {
                                Divider()
                                    .overlay(ArkTheme.hairline)
                                    .padding(.leading, 12)
                            }
                        }
                    }
                }
                .frame(maxHeight: 224)
            }
        }
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.9)
        )
        .shadow(color: .black.opacity(0.10), radius: 16, y: 6)
    }

    private func templateRow(_ template: SyncedPromptTemplate) -> some View {
        HStack(alignment: .center, spacing: 9) {
            VStack(alignment: .leading, spacing: 2.5) {
                HStack(spacing: 6) {
                    Text(template.title.isEmpty ? (template.trigger ?? template.id) : template.title)
                        .font(ArkFont.semibold(13))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if let trigger = template.trigger, !trigger.isEmpty {
                        Text("/\(trigger)")
                            .font(ArkFont.mono(10))
                            .foregroundStyle(ArkTheme.accent)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(ArkTheme.accent.opacity(0.10), in: Capsule())
                    }
                }
                if let description = template.description, !description.isEmpty {
                    Text(description)
                        .font(ArkFont.regular(11))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            if !template.fillableVariables.isEmpty {
                Image(systemName: "text.badge.plus")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ArkTheme.prismViolet)
                    .accessibilityLabel(String(localized: "Has variables to fill"))
            }
            Image(systemName: "return")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(.tertiary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .contentShape(Rectangle())
    }
}

/// Small sheet collecting `{{variable}}` values before inserting a template into the draft.
struct PromptTemplateFillSheet: View {
    let template: SyncedPromptTemplate
    let contextName: String
    let onInsert: ([String: String]) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var values: [String: String] = [:]
    /// Captured once when the sheet opens so typing in variable fields never re-reads the pasteboard.
    @State private var clipboardSnapshot = ""
    @FocusState private var focusedVariable: String?

    private var variables: [String] { template.fillableVariables }

    private var preview: String {
        PromptTemplateEngine.fill(
            body: template.body,
            values: values,
            context: PromptTemplateEngine.FillContext(
                date: PromptTemplateEngine.isoDateString(),
                botName: contextName,
                clipboard: clipboardSnapshot
            )
        ).text
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(template.title)
                            .font(ArkFont.bold(18))
                            .tracking(-0.3)
                        Text(String(localized: "Fill in the values below, then review the draft before sending."))
                            .font(ArkFont.regular(12.5))
                            .foregroundStyle(.secondary)
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(variables, id: \.self) { name in
                            VStack(alignment: .leading, spacing: 5) {
                                Text(name)
                                    .font(ArkFont.semibold(11.5))
                                    .foregroundStyle(.secondary)
                                TextField(
                                    String.localizedStringWithFormat(String(localized: "Value for %@"), name),
                                    text: Binding(
                                        get: { values[name] ?? "" },
                                        set: { values[name] = $0 }
                                    ),
                                    axis: .vertical
                                )
                                .font(ArkFont.regular(14))
                                .lineLimit(1...4)
                                .focused($focusedVariable, equals: name)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
                                )
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text(String(localized: "Preview"))
                            .font(ArkFont.semibold(11.5))
                            .foregroundStyle(.secondary)
                        Text(preview)
                            .font(ArkFont.regular(12.5))
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        let submitted = values
                        dismiss()
                        onInsert(submitted)
                    } label: {
                        HStack(spacing: 7) {
                            Image(systemName: "text.insert")
                                .font(.system(size: 13, weight: .semibold))
                            Text(String(localized: "Insert into Draft"))
                                .font(ArkFont.semibold(14))
                        }
                        .foregroundStyle(ArkTheme.onInk)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(ArkTheme.ink, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
                .padding(18)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(ArkTheme.canvas.ignoresSafeArea())
            .navigationTitle(String(localized: "Fill in Template Variables"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Cancel")) { dismiss() }
                }
            }
            .onAppear {
                if PromptTemplateEngine.usesClipboard(template.body) {
                    clipboardSnapshot = UIPasteboard.general.string ?? ""
                }
                focusedVariable = variables.first
            }
        }
        .presentationDetents([.medium, .large])
    }
}
