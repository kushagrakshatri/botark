import SwiftUI
import UIKit

/// Writes exported transcripts into a private temp directory using a sanitized server filename
/// and removes them once the share sheet finishes.
public enum TranscriptExportFileWriter {
    public static let maxFilenameUTF8Bytes = 180

    /// Defensive re-sanitization of the server-provided filename: drops directory components,
    /// path-hostile/control/bidi characters, leading dots, caps UTF-8 length, and enforces the format extension.
    public static func sanitizedFilename(_ raw: String, format: TranscriptExportFormat) -> String {
        let lastComponent = raw
            .split(whereSeparator: { $0 == "/" || $0 == "\\" })
            .last
            .map(String.init) ?? ""
        var cleaned = ""
        for scalar in lastComponent.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) { continue }
            switch scalar.value {
            case 0x061C, 0x200E, 0x200F, 0x202A...0x202E, 0x2066...0x2069:
                continue
            default:
                break
            }
            if scalar == ":" || scalar == "*" || scalar == "?" || scalar == "\"" || scalar == "<" || scalar == ">" || scalar == "|" {
                cleaned.append("_")
            } else {
                cleaned.unicodeScalars.append(scalar)
            }
        }
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix(".") { cleaned.removeFirst() }

        // Replace any trailing extension with the export format's own extension.
        if let dot = cleaned.lastIndex(of: "."), dot > cleaned.startIndex,
           cleaned.index(after: dot) < cleaned.endIndex {
            cleaned = String(cleaned[..<dot])
        }
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix(".") { cleaned.removeFirst() }
        if cleaned.isEmpty { cleaned = "transcript" }

        let ext = ".\(format.fileExtension)"
        var stemBytes = 0
        var stem = ""
        for char in cleaned {
            let width = String(char).utf8.count
            if stemBytes + width > maxFilenameUTF8Bytes - ext.utf8.count { break }
            stem.append(char)
            stemBytes += width
        }
        if stem.isEmpty { stem = "transcript" }
        return stem + ext
    }

    @discardableResult
    public static func writeTemporaryFile(
        result: TranscriptExportResult,
        format: TranscriptExportFormat,
        in baseDirectory: URL = FileManager.default.temporaryDirectory
    ) throws -> URL {
        let directory = baseDirectory
            .appendingPathComponent("BotArkExports", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(sanitizedFilename(result.filename, format: format))
        try Data(result.content.utf8).write(to: url, options: [.atomic, .completeFileProtection])
        return url
    }

    /// Removes the exported file and its unique parent directory.
    public static func cleanup(_ url: URL) {
        let parent = url.deletingLastPathComponent()
        try? FileManager.default.removeItem(at: url)
        if parent.lastPathComponent != "BotArkExports",
           parent.deletingLastPathComponent().lastPathComponent == "BotArkExports" {
            try? FileManager.default.removeItem(at: parent)
        }
    }
}

struct ActivityShareSheet: UIViewControllerRepresentable {
    let items: [Any]
    let onFinish: () -> Void

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        controller.completionWithItemsHandler = { _, _, _, _ in
            onFinish()
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

/// Shared state for Export Markdown / Export JSON / Copy as Markdown in chat and room headers.
@Observable
@MainActor
final class TranscriptExportPresenter {
    struct ShareFile: Identifiable {
        let id = UUID()
        let url: URL
        let truncated: Bool
    }

    struct Banner: Equatable {
        enum Kind: Equatable { case success, info, error }
        let text: String
        let kind: Kind
    }

    var isBusy = false
    var shareFile: ShareFile?
    var banner: Banner?
    private var bannerTask: Task<Void, Never>?

    func exportAndShare(
        format: TranscriptExportFormat,
        loader: @escaping @MainActor (TranscriptExportFormat) async throws -> TranscriptExportResult
    ) {
        guard !isBusy else { return }
        isBusy = true
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        Task {
            defer { isBusy = false }
            do {
                let result = try await loader(format)
                let url = try TranscriptExportFileWriter.writeTemporaryFile(result: result, format: format)
                shareFile = ShareFile(url: url, truncated: result.truncated)
            } catch {
                showBanner(
                    String.localizedStringWithFormat(String(localized: "Could not export transcript: %@"), error.localizedDescription),
                    kind: .error
                )
            }
        }
    }

    func copyMarkdown(
        loader: @escaping @MainActor (TranscriptExportFormat) async throws -> TranscriptExportResult
    ) {
        guard !isBusy else { return }
        isBusy = true
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        Task {
            defer { isBusy = false }
            do {
                let result = try await loader(.md)
                UIPasteboard.general.string = result.content
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                if result.truncated {
                    showBanner(String(localized: "Copied as Markdown · Shortened to fit mobile sync limits"), kind: .info)
                } else {
                    showBanner(String(localized: "Copied as Markdown"), kind: .success)
                }
            } catch {
                showBanner(
                    String.localizedStringWithFormat(String(localized: "Could not copy Markdown: %@"), error.localizedDescription),
                    kind: .error
                )
            }
        }
    }

    func finishSharing() {
        guard let file = shareFile else { return }
        TranscriptExportFileWriter.cleanup(file.url)
        shareFile = nil
        // Show the truncation notice after the share sheet closes so it is not covered by it.
        if file.truncated {
            showBanner(String(localized: "Export was shortened to fit mobile sync limits."), kind: .info)
        }
    }

    func cancelBanner() {
        bannerTask?.cancel()
        bannerTask = nil
    }

    private func showBanner(_ text: String, kind: Banner.Kind) {
        bannerTask?.cancel()
        withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) {
            banner = Banner(text: text, kind: kind)
        }
        bannerTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 2_800_000_000)
            guard !Task.isCancelled, let self else { return }
            withAnimation(.easeInOut(duration: 0.2)) {
                self.banner = nil
            }
        }
    }
}

/// Ellipsis menu button shared by `ChatView` and `RoomChatView` headers.
struct TranscriptExportMenuButton: View {
    let isEnabled: Bool
    let presenter: TranscriptExportPresenter
    let loader: @MainActor (TranscriptExportFormat) async throws -> TranscriptExportResult

    var body: some View {
        Menu {
            Button {
                presenter.exportAndShare(format: .md, loader: loader)
            } label: {
                Label(String(localized: "Export Markdown…"), systemImage: "doc.richtext")
            }
            Button {
                presenter.exportAndShare(format: .json, loader: loader)
            } label: {
                Label(String(localized: "Export JSON…"), systemImage: "curlybraces")
            }
            Divider()
            Button {
                presenter.copyMarkdown(loader: loader)
            } label: {
                Label(String(localized: "Copy as Markdown"), systemImage: "doc.on.doc")
            }
        } label: {
            Group {
                if presenter.isBusy {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(isEnabled ? .primary : .tertiary)
                }
            }
            .frame(width: 34, height: 34)
            .background(ArkTheme.surface, in: Circle())
            .overlay(Circle().strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
        }
        .disabled(!isEnabled || presenter.isBusy)
        .accessibilityLabel(String(localized: "Export transcript"))
    }
}

private struct TranscriptExportOverlayModifier: ViewModifier {
    let presenter: TranscriptExportPresenter

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                if let banner = presenter.banner {
                    bannerView(banner)
                        .padding(.top, 56)
                        .padding(.horizontal, 24)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .sheet(item: Binding(
                get: { presenter.shareFile },
                set: { if $0 == nil { presenter.finishSharing() } }
            )) { file in
                ActivityShareSheet(items: [file.url]) {
                    presenter.finishSharing()
                }
            }
            .onDisappear {
                presenter.cancelBanner()
                presenter.finishSharing()
            }
    }

    private func bannerView(_ banner: TranscriptExportPresenter.Banner) -> some View {
        let tint: Color = {
            switch banner.kind {
            case .success: return ArkTheme.emerald
            case .info: return ArkTheme.amber
            case .error: return ArkTheme.rose
            }
        }()
        let icon: String = {
            switch banner.kind {
            case .success: return "checkmark.circle.fill"
            case .info: return "info.circle.fill"
            case .error: return "exclamationmark.circle.fill"
            }
        }()
        return HStack(spacing: 7) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(tint)
            Text(banner.text)
                .font(ArkFont.medium(12))
                .foregroundStyle(.primary)
                .multilineTextAlignment(.leading)
                .lineLimit(3)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 9)
        .background(ArkTheme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(tint.opacity(0.35), lineWidth: 0.9))
        .shadow(color: .black.opacity(0.12), radius: 14, y: 5)
    }
}

extension View {
    func transcriptExportOverlay(_ presenter: TranscriptExportPresenter) -> some View {
        modifier(TranscriptExportOverlayModifier(presenter: presenter))
    }
}
