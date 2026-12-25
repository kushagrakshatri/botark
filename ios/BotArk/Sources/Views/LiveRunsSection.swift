import SwiftUI
import UIKit

/// Live Runs overview card shown at the top of the Chats and Rooms tabs whenever the paired
/// desktop reports `activeRuns` (`live-runs-v1`). Hidden when empty.
struct LiveRunsSection: View {
    @Bindable var store: BotArkStore
    let onOpenBot: (String) -> Void
    let onOpenRoom: (String) -> Void

    @State private var pendingStopRun: SyncedLiveRun?
    @State private var notice: (text: String, isError: Bool)?
    @State private var noticeTask: Task<Void, Never>?

    private var runs: [SyncedLiveRun] { store.activeLiveRuns }

    var body: some View {
        Group {
            // Keep the notice visible even after stopping the last run empties the card.
            if !runs.isEmpty || notice != nil {
                VStack(alignment: .leading, spacing: 7) {
                    if !runs.isEmpty {
                        header

                        // One shared 1s timeline keeps every elapsed label ticking without per-row timers.
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            let nowMs = context.date.timeIntervalSince1970 * 1000
                            VStack(spacing: 0) {
                                ForEach(Array(runs.enumerated()), id: \.element.id) { idx, run in
                                    runRow(run, nowMs: nowMs)
                                    if idx < runs.count - 1 {
                                        Divider()
                                            .overlay(ArkTheme.hairline)
                                            .padding(.leading, 48)
                                    }
                                }
                            }
                            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 18, style: .continuous)
                                    .strokeBorder(
                                        runs.contains(where: \.stuck) ? ArkTheme.amber.opacity(0.45) : ArkTheme.hairline,
                                        lineWidth: runs.contains(where: \.stuck) ? 1.1 : 0.8
                                    )
                            )
                            .shadow(color: ArkTheme.cardShadow, radius: 10, y: 4)
                        }
                    }

                    if let notice {
                        HStack(spacing: 6) {
                            Image(systemName: notice.isError ? "exclamationmark.circle.fill" : "info.circle.fill")
                                .font(.system(size: 11, weight: .semibold))
                            Text(notice.text)
                                .font(ArkFont.medium(11.5))
                                .lineLimit(2)
                            Spacer(minLength: 4)
                        }
                        .foregroundStyle(notice.isError ? ArkTheme.rose : .secondary)
                        .padding(.horizontal, 4)
                        .transition(.opacity)
                    }
                }
                .confirmationDialog(
                    String(localized: "Stop this run?"),
                    isPresented: Binding(
                        get: { pendingStopRun != nil },
                        set: { if !$0 { pendingStopRun = nil } }
                    ),
                    titleVisibility: .visible,
                    presenting: pendingStopRun
                ) { run in
                    Button(String(localized: "Stop Run"), role: .destructive) {
                        pendingStopRun = nil
                        confirmStop(run)
                    }
                    Button(String(localized: "Cancel"), role: .cancel) {
                        pendingStopRun = nil
                    }
                } message: { run in
                    Text(
                        String.localizedStringWithFormat(
                            String(localized: "%@ will be interrupted immediately and any partial reply will be discarded."),
                            run.displayTitle
                        )
                    )
                }
            }
        }
        .onDisappear {
            noticeTask?.cancel()
            noticeTask = nil
        }
    }

    private var header: some View {
        let stuckCount = runs.filter(\.stuck).count
        return HStack(spacing: 6) {
            Image(systemName: "bolt.fill")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(ArkTheme.accent)
            Text(String(localized: "Live Runs"))
                .font(ArkFont.semibold(11.5))
                .foregroundStyle(.secondary)
            Text("\(runs.count)")
                .font(ArkFont.mono(10.5))
                .foregroundStyle(.tertiary)
            if stuckCount > 0 {
                Text(String.localizedStringWithFormat(String(localized: "%lld stuck"), stuckCount))
                    .font(ArkFont.semibold(9.5))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(ArkTheme.amber, in: Capsule())
            }
            Spacer()
        }
        .padding(.horizontal, 2)
    }

    private func runRow(_ run: SyncedLiveRun, nowMs: Double) -> some View {
        let isStopping = store.stoppingLiveRunIds.contains(run.runId)
        let canStop = store.connectionState.isDesktopReachable && !isStopping

        return HStack(alignment: .center, spacing: 10) {
            Button {
                jump(to: run)
            } label: {
                HStack(alignment: .top, spacing: 10) {
                    leadingIcon(for: run)

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 5) {
                            Text(run.displayTitle.isEmpty ? String(localized: "Untitled Run") : run.displayTitle)
                                .font(ArkFont.semibold(13.5))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if run.stuck {
                                stuckBadge
                            }
                        }

                        HStack(spacing: 5) {
                            if run.isRoom {
                                kindPill(String(localized: "Room"), color: ArkTheme.prismViolet)
                            }
                            if let platform = run.platformId {
                                PlatformBadgePill(platform: platform)
                            }
                            LivingPulseDot(
                                color: phaseColor(run.phase, stuck: run.stuck),
                                size: 5,
                                animated: !run.stuck && store.connectionState.isDesktopReachable
                            )
                            Text(run.localizedPhaseLabel)
                                .font(ArkFont.medium(11.5))
                                .foregroundStyle(phaseColor(run.phase, stuck: run.stuck))
                                .lineLimit(1)
                            Text("·")
                                .font(ArkFont.regular(11))
                                .foregroundStyle(.tertiary)
                            Text(LiveRunElapsedFormatter.string(startedAtMs: run.startedAt, nowMs: nowMs))
                                .font(ArkFont.mono(11))
                                .foregroundStyle(.secondary)
                                .fixedSize()
                                .accessibilityLabel(
                                    String.localizedStringWithFormat(
                                        String(localized: "Elapsed %@"),
                                        LiveRunElapsedFormatter.string(startedAtMs: run.startedAt, nowMs: nowMs)
                                    )
                                )
                        }

                        if let summary = run.sanitizedSummary {
                            Text(summary)
                                .font(ArkFont.regular(11.5))
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }

                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(String(localized: "Jump to"))

            stopButton(run: run, isStopping: isStopping, canStop: canStop)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 11)
    }

    private func stopButton(run: SyncedLiveRun, isStopping: Bool, canStop: Bool) -> some View {
        Button {
            guard canStop else { return }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            pendingStopRun = run
        } label: {
            HStack(spacing: 4) {
                if isStopping {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(ArkTheme.rose)
                } else {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 9, weight: .bold))
                }
                Text(isStopping ? String(localized: "Stopping…") : String(localized: "Stop"))
                    .font(ArkFont.semibold(11))
            }
            .foregroundStyle(ArkTheme.rose)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(ArkTheme.rose.opacity(canStop || isStopping ? 0.12 : 0.06), in: Capsule())
            .overlay(Capsule().strokeBorder(ArkTheme.rose.opacity(canStop ? 0.28 : 0.12), lineWidth: 0.8))
        }
        .buttonStyle(.plain)
        .disabled(!canStop)
        .opacity(canStop || isStopping ? 1 : 0.6)
        .accessibilityLabel(
            String.localizedStringWithFormat(String(localized: "Stop %@"), run.displayTitle)
        )
    }

    private var stuckBadge: some View {
        HStack(spacing: 3) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 8.5, weight: .bold))
            Text(String(localized: "Stuck"))
                .font(ArkFont.semibold(9.5))
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(ArkTheme.amber, in: Capsule())
        .fixedSize()
    }

    private func kindPill(_ title: String, color: Color) -> some View {
        Text(title)
            .font(ArkFont.semibold(10))
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
            .foregroundStyle(color)
    }

    @ViewBuilder
    private func leadingIcon(for run: SyncedLiveRun) -> some View {
        let tint = run.platformId?.brandColor ?? (run.isRoom ? ArkTheme.prismViolet : ArkTheme.accent)
        ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(tint.opacity(0.12))
            if let platform = run.platformId {
                PlatformIconView(platform: platform, size: 20)
            } else {
                Image(systemName: run.isRoom ? "person.3.fill" : "bolt.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(tint)
            }
        }
        .frame(width: 34, height: 34)
    }

    private func phaseColor(_ phase: String, stuck: Bool) -> Color {
        if stuck { return ArkTheme.amber }
        switch phase {
        case "waiting_approval", "retrying": return ArkTheme.amber
        case "streaming", "waiting_tool": return ArkTheme.accent
        default: return .secondary
        }
    }

    private func jump(to run: SyncedLiveRun) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if run.isRoom {
            if let roomId = run.roomId, store.snapshot.collaborationRooms.contains(where: { $0.id == roomId }) {
                onOpenRoom(roomId)
                return
            }
        } else if let botId = run.botId, store.snapshot.bots.contains(where: { $0.id == botId }) {
            onOpenBot(botId)
            return
        }
        showNotice(String(localized: "This conversation or room no longer exists."), isError: false)
    }

    private func confirmStop(_ run: SyncedLiveRun) {
        Task {
            guard let result = await store.stopLiveRun(run) else { return }
            switch result {
            case .stopped:
                break
            case .alreadyFinished:
                showNotice(String(localized: "This run already finished."), isError: false)
            case .failed(let message):
                showNotice(message, isError: true)
            }
        }
    }

    private func showNotice(_ text: String, isError: Bool) {
        noticeTask?.cancel()
        withAnimation(.easeInOut(duration: 0.18)) {
            notice = (text, isError)
        }
        noticeTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: 0.2)) {
                notice = nil
            }
        }
    }
}
