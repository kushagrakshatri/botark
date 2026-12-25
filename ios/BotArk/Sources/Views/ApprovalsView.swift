import SwiftUI
import UIKit

struct ApprovalsView: View {
    @Bindable var store: BotArkStore

    private var useDecisions: Bool { store.supportsDecisionInbox }
    private var standaloneApprovals: [PendingApprovalItem] {
        useDecisions ? store.standalonePendingApprovals : []
    }
    private var visibleCount: Int {
        useDecisions ? store.inboxBadgeCount : store.pendingApprovals.count
    }
    private var hasContent: Bool {
        if useDecisions {
            return !store.pendingDecisions.isEmpty || !standaloneApprovals.isEmpty || !store.decisionFeedback.isEmpty
        }
        return !store.pendingApprovals.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(useDecisions ? String(localized: "Decision Inbox") : String(localized: "Approvals"))
                    .font(ArkFont.bold(19))
                    .tracking(-0.4)
                if visibleCount > 0 {
                    Text("\(visibleCount)")
                        .font(ArkFont.mono(11))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(ArkTheme.amber, in: Capsule())
                }
                Spacer()
            }
            .padding(.horizontal, 18)
            .padding(.top, 10)
            .padding(.bottom, 12)

            if !hasContent {
                VStack(spacing: 10) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 34, weight: .light))
                        .foregroundStyle(.tertiary)
                    Text(useDecisions ? String(localized: "No Pending Decisions") : String(localized: "No Pending Approvals"))
                        .font(ArkFont.medium(14))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.bottom, 70)
            } else {
                ScrollView {
                    LazyVStack(spacing: 11) {
                        if useDecisions {
                            ForEach(store.pendingDecisions) { decision in
                                decisionCard(decision)
                            }
                            ForEach(feedbackOnlyEntries, id: \.0) { entry in
                                feedbackCard(id: entry.0, feedback: entry.1)
                            }
                            ForEach(standaloneApprovals) { item in
                                approvalCard(item)
                            }
                        } else {
                            ForEach(store.pendingApprovals) { item in
                                approvalCard(item)
                            }
                        }
                    }
                    .padding(.horizontal, 18)
                    .padding(.bottom, 86)
                }
            }
        }
        .background(ArkTheme.canvas.ignoresSafeArea())
    }

    private var feedbackOnlyEntries: [(String, DecisionCardFeedback)] {
        let pendingIds = Set(store.pendingDecisions.map(\.id))
        return store.decisionFeedback
            .filter { !pendingIds.contains($0.key) }
            .sorted { $0.key < $1.key }
    }

    @ViewBuilder
    private func decisionCard(_ decision: SyncedDecision) -> some View {
        if decision.secretInput != nil {
            SecretInputDecisionCard(decision: decision, store: store)
        } else {
            standardDecisionCard(decision)
        }
    }

    @ViewBuilder
    private func standardDecisionCard(_ decision: SyncedDecision) -> some View {
        let isBusy = store.decidingDecisionIds.contains(decision.id)
        let feedback = store.decisionFeedback[decision.id]

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                decisionLeadingIcon(decision)
                Text(store.botName(for: decision))
                    .font(ArkFont.semibold(13))
                    .lineLimit(1)
                Text(decision.sourceBadge)
                    .font(ArkFont.medium(10))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(ArkTheme.subtleFill, in: Capsule())
                Spacer()
                Text(elapsedLabel(sinceMs: decision.createdAt))
                    .font(ArkFont.mono(10.5))
                    .foregroundStyle(.tertiary)
            }

            Text(decision.title)
                .font(ArkFont.semibold(14))

            if let caller = decision.callerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !caller.isEmpty {
                Label(
                    String.localizedStringWithFormat(String(localized: "Requested by %@"), caller),
                    systemImage: "person.crop.circle"
                )
                .font(ArkFont.medium(11))
                .foregroundStyle(.secondary)
                .lineLimit(2)
            }

            if let detail = decision.detail, !detail.isEmpty {
                Text(detail)
                    .font(ArkFont.mono(11))
                    .foregroundStyle(.secondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let miniApp = decision.miniApp {
                MiniAppDecisionSection(miniApp: miniApp)
            }

            if let feedback {
                feedbackBanner(feedback)
            }

            if !decision.options.isEmpty {
                DecisionFlowLayout(spacing: 7) {
                    ForEach(decision.options) { option in
                        decisionOptionButton(
                            decision: decision,
                            option: option,
                            isBusy: isBusy,
                            submittingOptionId: store.decidingOptionByDecisionId[decision.id]
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .shadow(color: ArkTheme.cardShadow, radius: 10, y: 4)
    }

    @ViewBuilder
    private func decisionLeadingIcon(_ decision: SyncedDecision) -> some View {
        switch decision.leadingIcon {
        case .platform(let platform):
            PlatformIconView(platform: platform, size: 17)
        case .symbol(let name):
            Image(systemName: name)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(ArkTheme.accent)
                .frame(width: 17, height: 17)
                .background(ArkTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        }
    }

    private func decisionOptionButton(
        decision: SyncedDecision,
        option: SyncedDecisionOption,
        isBusy: Bool,
        submittingOptionId: String?
    ) -> some View {
        let style = option.style ?? "default"
        let fill: Color = style == "primary" ? ArkTheme.ink : style == "danger" ? ArkTheme.rose.opacity(0.10) : ArkTheme.subtleFill
        let fg: Color = style == "primary" ? ArkTheme.onInk : style == "danger" ? ArkTheme.rose : .primary
        let isSubmittingThis = isBusy && submittingOptionId == option.id

        return Button {
            guard !isBusy else { return }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            Task { await store.decideDecision(decision, option: option) }
        } label: {
            HStack(spacing: 5) {
                if isSubmittingThis {
                    ProgressView()
                        .controlSize(.mini)
                }
                Text(option.displayLabel)
                    .font(ArkFont.semibold(11.5))
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
            }
            .foregroundStyle(fg)
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(fill, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .opacity(isBusy && !isSubmittingThis ? 0.55 : 1)
    }

    @ViewBuilder
    private func feedbackBanner(_ feedback: DecisionCardFeedback) -> some View {
        switch feedback {
        case .resolved(let optionLabel):
            Label(
                String.localizedStringWithFormat(String(localized: "Resolved · %@"), optionLabel),
                systemImage: "checkmark.circle.fill"
            )
            .font(ArkFont.medium(11.5))
            .foregroundStyle(.green)
        case .alreadyResolved:
            Label(String(localized: "Already resolved"), systemImage: "checkmark.circle")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.secondary)
        case .expired:
            Label(String(localized: "Expired"), systemImage: "clock")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.secondary)
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(ArkTheme.rose)
        }
    }

    private func feedbackCard(id: String, feedback: DecisionCardFeedback) -> some View {
        HStack(spacing: 8) {
            feedbackBanner(feedback)
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .id(id)
    }

    private func elapsedLabel(sinceMs: Double) -> String {
        guard sinceMs > 0 else { return "" }
        let seconds = max(0, Date().timeIntervalSince1970 - sinceMs / 1000)
        if seconds < 45 { return String(localized: "just now") }
        if seconds < 3600 { return String.localizedStringWithFormat(String(localized: "%lldm ago"), Int(seconds / 60)) }
        if seconds < 86_400 { return String.localizedStringWithFormat(String(localized: "%lldh ago"), Int(seconds / 3600)) }
        return String.localizedStringWithFormat(String(localized: "%lldd ago"), Int(seconds / 86_400))
    }

    private func approvalCard(_ item: PendingApprovalItem) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                PlatformIconView(platform: item.platformId, size: 17)
                Text(item.botName)
                    .font(ArkFont.semibold(13))
                PlatformBadgePill(platform: item.platformId)
                Spacer()
                if let host = item.approval.host, !host.isEmpty {
                    Text(host)
                        .font(ArkFont.mono(10.5))
                        .foregroundStyle(.tertiary)
                }
            }

            Text(item.approval.title)
                .font(ArkFont.semibold(14))

            if let detail = item.approval.detail, !detail.isEmpty {
                Text(detail)
                    .font(ArkFont.mono(11))
                    .foregroundStyle(.secondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            HStack(spacing: 7) {
                pillButton(String(localized: "Allow"), fill: ArkTheme.ink, fg: ArkTheme.onInk) { decide(item, decision: "allow_once") }
                pillButton(String(localized: "This Session"), fill: ArkTheme.subtleFill, fg: .primary) { decide(item, decision: "allow_session") }
                pillButton(String(localized: "Always"), fill: ArkTheme.subtleFill, fg: .primary) { decide(item, decision: "allow_always") }
                Spacer()
                pillButton(String(localized: "Deny"), fill: ArkTheme.rose.opacity(0.10), fg: ArkTheme.rose) { decide(item, decision: "deny") }
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .shadow(color: ArkTheme.cardShadow, radius: 10, y: 4)
    }

    private func pillButton(_ label: String, fill: Color, fg: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(ArkFont.semibold(11.5))
                .foregroundStyle(fg)
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(fill, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func decide(_ item: PendingApprovalItem, decision: String) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task { await store.decideApproval(item: item, decision: decision) }
    }
}


/// Left-to-right wrapping layout so 4+ or long quick-reply buttons wrap onto multiple rows.
private struct DecisionFlowLayout: Layout {
    var spacing: CGFloat = 7

    private func measuredSize(for subview: Subviews.Element, maxWidth: CGFloat) -> CGSize {
        let natural = subview.sizeThatFits(.unspecified)
        guard natural.width > maxWidth else { return natural }
        return subview.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var maxUsedWidth: CGFloat = 0

        for subview in subviews {
            let size = measuredSize(for: subview, maxWidth: maxWidth)
            if x > 0, x + size.width > maxWidth {
                maxUsedWidth = max(maxUsedWidth, x - spacing)
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        maxUsedWidth = max(maxUsedWidth, max(0, x - spacing))
        return CGSize(width: proposal.width ?? maxUsedWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = measuredSize(for: subview, maxWidth: bounds.width)
            if x > bounds.minX, x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}


/// Masked write-only DS Bot `request_secret` card. The typed value lives only in local
/// `@State`, is sent once to the authenticated desktop `/decisions/:id/decide` endpoint,
/// and is cleared on completion or disappearance — never cached to disk or sent as chat.
private struct SecretInputDecisionCard: View {
    let decision: SyncedDecision
    @Bindable var store: BotArkStore

    @State private var draft: String = ""
    @State private var scope: String = "all"
    @State private var replacing: Bool = false
    @State private var localSubmitting: Bool = false

    private var meta: SyncedDecisionSecretInput { decision.secretInput! }
    private var isBusy: Bool { localSubmitting || store.decidingDecisionIds.contains(decision.id) }
    private var canWrite: Bool { store.supportsSecretInput && meta.canFillOrAllow }
    private var filling: Bool { (meta.kind == "fill" || replacing) && canWrite }
    private var trimmedCount: Int { draft.trimmingCharacters(in: .whitespacesAndNewlines).count }
    private var ready: Bool { canWrite && trimmedCount >= max(1, meta.minLength) }
    private var platform: PlatformId { decision.platform ?? .dsBot }

    private var title: String {
        meta.kind == "allow"
            ? String.localizedStringWithFormat(String(localized: "Let %@ use %@?"), meta.botName, meta.name)
            : String.localizedStringWithFormat(String(localized: "%@ needs a key"), meta.botName)
    }

    private var deliveryNote: String {
        switch meta.delivery {
        case "ref":
            return String(localized: "One-time reference: deleted on first use and expires in 24 hours. Never sent as a chat message.")
        case "file":
            return String.localizedStringWithFormat(
                String(localized: "Saved to a private temporary file deleted after 24 hours. %@ receives only the file path."),
                meta.botName
            )
        default:
            return String.localizedStringWithFormat(
                String(localized: "%@ never sees the value. It is delivered directly to the DS Bot vault."),
                meta.botName
            )
        }
    }

    private var submitLabel: String {
        switch meta.delivery {
        case "ref": return String(localized: "Provide once")
        case "file": return String(localized: "Save to file")
        default: return String(localized: "Save")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                PlatformIconView(platform: platform, size: 17)
                Text(meta.botName)
                    .font(ArkFont.semibold(13))
                Text(decision.sourceBadge)
                    .font(ArkFont.medium(10))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(ArkTheme.subtleFill, in: Capsule())
                Spacer()
                Image(systemName: "lock.shield")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            }

            Text(title)
                .font(ArkFont.semibold(14))

            HStack(spacing: 6) {
                Text(meta.name)
                    .font(ArkFont.mono(11.5))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                if let purpose = meta.purpose, !purpose.isEmpty {
                    Text(purpose)
                        .font(ArkFont.medium(11.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                }
            }

            if !store.supportsSecretInput {
                Label(
                    String.localizedStringWithFormat(
                        String(localized: "Enter %@ securely in BotArk on the desktop or in DS Bot; values are never sent as chat messages."),
                        meta.name
                    ),
                    systemImage: "desktopcomputer"
                )
                .font(ArkFont.medium(11))
                .foregroundStyle(ArkTheme.amber)
            } else if meta.readOnly == true {
                Label(String(localized: "DS Bot is currently read-only. Answer the card in the DS Bot native client."), systemImage: "lock.fill")
                    .font(ArkFont.medium(11))
                    .foregroundStyle(ArkTheme.amber)
            } else if meta.locked == true {
                Label(String(localized: "The DS Bot secrets store is locked. Unlock it on the desktop first."), systemImage: "lock.fill")
                    .font(ArkFont.medium(11))
                    .foregroundStyle(ArkTheme.amber)
            }

            if filling {
                ZStack(alignment: .topLeading) {
                    if draft.isEmpty {
                        Text(String.localizedStringWithFormat(String(localized: "Value of %@"), meta.name))
                            .font(ArkFont.medium(13))
                            .foregroundStyle(.tertiary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .allowsHitTesting(false)
                    }
                    MultilineSecureTextView(text: $draft, isDisabled: isBusy)
                        .frame(minHeight: 48, maxHeight: 140)
                }
                .background(ArkTheme.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
                )

                if meta.allowsScope {
                    Picker(String(localized: "Who may use it"), selection: $scope) {
                        Text(String(localized: "All Bots")).tag("all")
                        Text(String.localizedStringWithFormat(String(localized: "Only %@"), meta.botName)).tag("bot")
                    }
                    .pickerStyle(.segmented)
                    .disabled(isBusy)
                }
            }

            Label(deliveryNote, systemImage: "lock")
                .font(ArkFont.medium(11))
                .foregroundStyle(.secondary)

            if filling && !draft.isEmpty && trimmedCount < meta.minLength {
                Text(String.localizedStringWithFormat(String(localized: "At least %lld characters."), meta.minLength))
                    .font(ArkFont.medium(11))
                    .foregroundStyle(ArkTheme.amber)
            }

            if let feedback = store.decisionFeedback[decision.id] {
                ApprovalsFeedbackBannerView(feedback: feedback)
            }

            HStack(spacing: 8) {
                if meta.kind == "allow" && !replacing && canWrite {
                    Button(String(localized: "Replace value")) { replacing = true }
                        .font(ArkFont.medium(11.5))
                        .foregroundStyle(.secondary)
                        .disabled(isBusy)
                }
                Spacer()
                if let cancelOption = decision.options.first(where: { $0.id == "cancel" }) {
                    Button(String(localized: "Cancel")) {
                        guard !isBusy, meta.canCancel else { return }
                        draft = ""
                        Task { await store.decideDecision(decision, option: cancelOption) }
                    }
                    .font(ArkFont.semibold(11.5))
                    .foregroundStyle(ArkTheme.rose)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(ArkTheme.rose.opacity(0.10), in: Capsule())
                    .buttonStyle(.plain)
                    .disabled(isBusy || !meta.canCancel)
                }
                if filling {
                    Button {
                        submitSecret()
                    } label: {
                        HStack(spacing: 5) {
                            if isBusy { ProgressView().controlSize(.mini) }
                            Text(submitLabel).font(ArkFont.semibold(11.5))
                        }
                        .foregroundStyle(ArkTheme.onInk)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 6)
                        .background(ArkTheme.ink, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!ready || isBusy)
                    .opacity(!ready || isBusy ? 0.45 : 1)
                } else if meta.kind == "allow", let allowOption = decision.options.first(where: { $0.id == "allow" }) {
                    Button(String(localized: "Allow")) {
                        guard !isBusy, canWrite else { return }
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        Task { await store.decideDecision(decision, option: allowOption) }
                    }
                    .font(ArkFont.semibold(11.5))
                    .foregroundStyle(ArkTheme.onInk)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 6)
                    .background(ArkTheme.ink, in: Capsule())
                    .buttonStyle(.plain)
                    .disabled(isBusy || !canWrite)
                }
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .shadow(color: ArkTheme.cardShadow, radius: 10, y: 4)
        .onDisappear {
            draft = ""
        }
    }

    private func submitSecret() {
        guard ready, canWrite, !isBusy else { return }
        let fillOption = meta.kind == "allow"
            ? decision.options.first(where: { $0.id == "replace" })
            : decision.options.first(where: { $0.id == "fill" })
        guard let fillOption else { return }
        let valueToSend = draft
        let scopeToSend = meta.allowsScope ? scope : nil
        localSubmitting = true
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task {
            await store.decideDecision(
                decision,
                option: fillOption,
                secretValue: valueToSend,
                secretScope: scopeToSend
            )
            draft = ""
            localSubmitting = false
        }
    }
}

/// Expandable metadata card for agent-authored Mini App approvals (digest, permissions, code preview).
private struct MiniAppDecisionSection: View {
    let miniApp: SyncedMiniAppDecision
    @State private var expanded = true
    @State private var showCode = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "puzzlepiece.extension.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ArkTheme.prismViolet)
                    Text(miniApp.name.isEmpty ? String(localized: "Mini App") : miniApp.name)
                        .font(ArkFont.semibold(12))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Text(miniApp.isUpdate ? String(localized: "Update") : String(localized: "New"))
                        .font(ArkFont.semibold(9.5))
                        .foregroundStyle(miniApp.isUpdate ? ArkTheme.amber : ArkTheme.emerald)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background((miniApp.isUpdate ? ArkTheme.amber : ArkTheme.emerald).opacity(0.12), in: Capsule())
                    Spacer(minLength: 4)
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(String(localized: "Mini App details"))

            if expanded {
                if !miniApp.description.isEmpty {
                    Text(miniApp.description)
                        .font(ArkFont.regular(11.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(4)
                }

                if !miniApp.digest.isEmpty {
                    Text(String.localizedStringWithFormat(String(localized: "Digest %@"), miniApp.shortDigest))
                        .font(ArkFont.mono(10))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }

                if !miniApp.permissions.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(String(localized: "Permissions"))
                            .font(ArkFont.semibold(10))
                            .foregroundStyle(.secondary)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 5) {
                                ForEach(Array(miniApp.permissions.enumerated()), id: \.offset) { _, permission in
                                    Text(permission)
                                        .font(ArkFont.mono(9.5))
                                        .foregroundStyle(ArkTheme.prismViolet)
                                        .padding(.horizontal, 6.5)
                                        .padding(.vertical, 2.5)
                                        .background(ArkTheme.prismViolet.opacity(0.10), in: Capsule())
                                }
                            }
                        }
                    }
                }

                if let code = miniApp.codePreview, !code.isEmpty {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) { showCode.toggle() }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "chevron.left.forwardslash.chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                            Text(showCode ? String(localized: "Hide code preview") : String(localized: "Show code preview"))
                                .font(ArkFont.medium(11))
                        }
                        .foregroundStyle(ArkTheme.accent)
                    }
                    .buttonStyle(.plain)

                    if showCode {
                        ScrollView([.horizontal, .vertical], showsIndicators: true) {
                            Text(code)
                                .font(ArkFont.mono(10))
                                .foregroundStyle(.primary)
                                .textSelection(.enabled)
                                .padding(8)
                        }
                        .frame(maxHeight: 180)
                        .background(ArkTheme.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
                        )
                    }
                }
            }
        }
        .padding(10)
        .background(ArkTheme.prismViolet.opacity(0.05), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ArkTheme.prismViolet.opacity(0.18), lineWidth: 0.8)
        )
    }
}

private struct ApprovalsFeedbackBannerView: View {
    let feedback: DecisionCardFeedback

    var body: some View {
        switch feedback {
        case .resolved(let optionLabel):
            Label(String.localizedStringWithFormat(String(localized: "Resolved · %@"), optionLabel), systemImage: "checkmark.circle.fill")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.green)
        case .alreadyResolved:
            Label(String(localized: "Already resolved"), systemImage: "checkmark.circle")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.secondary)
        case .expired:
            Label(String(localized: "Expired"), systemImage: "clock")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.secondary)
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(ArkTheme.rose)
        }
    }
}


/// Multiline masked editor (`UITextView.isSecureTextEntry = true`) so PEM / OpenSSH
/// private keys keep every newline and trailing newline on paste without exposing plaintext.
private struct MultilineSecureTextView: UIViewRepresentable {
    @Binding var text: String
    var isDisabled: Bool = false

    func makeCoordinator() -> Coordinator {
        Coordinator(text: $text)
    }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isSecureTextEntry = true
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.smartDashesType = .no
        view.smartQuotesType = .no
        view.smartInsertDeleteType = .no
        view.textContentType = .none
        view.font = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        view.backgroundColor = .clear
        view.textColor = .label
        view.textContainerInset = UIEdgeInsets(top: 8, left: 8, bottom: 8, right: 8)
        view.delegate = context.coordinator
        return view
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        if uiView.text != text {
            uiView.text = text
        }
        uiView.isEditable = !isDisabled
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        @Binding var text: String

        init(text: Binding<String>) {
            _text = text
        }

        func textViewDidChange(_ textView: UITextView) {
            text = textView.text ?? ""
        }
    }
}
