import SwiftUI
import UIKit

/// Multiline composer input backed by `UITextView` so the app can:
/// 1. Observe `markedTextRange` and never hijack Japanese / Chinese / Korean IME composition
///    (and never overwrite `textView.text` mid-composition, which would drop marked text).
/// 2. Place the caret precisely for `{{cursor}}` after inserting a prompt template.
struct ComposerTextView: UIViewRepresentable {
    @Binding var text: String
    let placeholder: String
    var isEnabled: Bool = true
    @Binding var isComposing: Bool
    /// One-shot UTF-16 caret offset requested by the parent; reset to `nil` once applied.
    @Binding var pendingCaretUTF16: Int?

    private static let fontSize: CGFloat = 14
    private static let maxVisibleLines: CGFloat = 5
    private static let verticalInset: CGFloat = 8

    static var composerFont: UIFont {
        UIFont(name: "PlusJakartaSans-Regular", size: fontSize) ?? UIFont.systemFont(ofSize: fontSize)
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> UITextView {
        let textView = UITextView()
        textView.delegate = context.coordinator
        textView.font = Self.composerFont
        textView.textColor = .label
        textView.backgroundColor = .clear
        textView.textContainerInset = UIEdgeInsets(top: Self.verticalInset, left: 0, bottom: Self.verticalInset, right: 0)
        textView.textContainer.lineFragmentPadding = 0
        textView.isScrollEnabled = false
        textView.returnKeyType = .default
        textView.autocorrectionType = .default
        textView.adjustsFontForContentSizeCategory = false
        textView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let placeholderLabel = UILabel()
        placeholderLabel.font = Self.composerFont
        placeholderLabel.textColor = .placeholderText
        placeholderLabel.numberOfLines = 1
        placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
        textView.addSubview(placeholderLabel)
        NSLayoutConstraint.activate([
            placeholderLabel.leadingAnchor.constraint(equalTo: textView.leadingAnchor),
            placeholderLabel.trailingAnchor.constraint(lessThanOrEqualTo: textView.trailingAnchor),
            placeholderLabel.topAnchor.constraint(equalTo: textView.topAnchor, constant: Self.verticalInset)
        ])
        context.coordinator.placeholderLabel = placeholderLabel
        context.coordinator.apply(text: text, to: textView, force: true)
        return textView
    }

    func updateUIView(_ textView: UITextView, context: Context) {
        context.coordinator.parent = self
        textView.isEditable = isEnabled
        textView.isSelectable = isEnabled
        context.coordinator.placeholderLabel?.text = placeholder
        context.coordinator.apply(text: text, to: textView, force: false)
        context.coordinator.placeholderLabel?.isHidden = !textView.text.isEmpty
        context.coordinator.applyPendingCaretIfNeeded(to: textView)
        context.coordinator.updateHeight(for: textView)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? uiView.bounds.width
        guard width > 0 else { return nil }
        return CGSize(width: width, height: Self.clampedHeight(for: uiView, width: width))
    }

    static func clampedHeight(for textView: UITextView, width: CGFloat) -> CGFloat {
        let lineHeight = ceil(composerFont.lineHeight)
        let minHeight = ceil(lineHeight + verticalInset * 2)
        let maxHeight = ceil(lineHeight * maxVisibleLines + verticalInset * 2)
        let fitting = textView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        textView.isScrollEnabled = fitting > maxHeight + 0.5
        return min(maxHeight, max(minHeight, fitting))
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerTextView
        weak var placeholderLabel: UILabel?
        private var applyingCaret = false

        init(_ parent: ComposerTextView) {
            self.parent = parent
        }

        func apply(text: String, to textView: UITextView, force: Bool) {
            // Never overwrite non-empty text while an IME has marked text: doing so cancels
            // Japanese/Chinese/Korean composition mid-syllable. Clearing (e.g. after send)
            // must always apply so sent text cannot resurrect when composition ends.
            guard force || text.isEmpty || textView.markedTextRange == nil else { return }
            guard textView.text != text else { return }
            let previousSelection = textView.selectedRange
            textView.text = text
            let maxLocation = (text as NSString).length
            let clamped = min(previousSelection.location, maxLocation)
            textView.selectedRange = NSRange(location: max(0, clamped), length: 0)
        }

        func applyPendingCaretIfNeeded(to textView: UITextView) {
            guard let requested = parent.pendingCaretUTF16, !applyingCaret else { return }
            applyingCaret = true
            if textView.markedTextRange == nil {
                let length = (textView.text as NSString).length
                let location = min(max(0, requested), length)
                textView.selectedRange = NSRange(location: location, length: 0)
                if !textView.isFirstResponder && textView.isEditable {
                    textView.becomeFirstResponder()
                }
                textView.scrollRangeToVisible(NSRange(location: location, length: 0))
            }
            DispatchQueue.main.async { [weak self] in
                self?.parent.pendingCaretUTF16 = nil
                self?.applyingCaret = false
            }
        }

        func updateHeight(for textView: UITextView) {
            let width = textView.bounds.width
            guard width > 0 else { return }
            _ = ComposerTextView.clampedHeight(for: textView, width: width)
            textView.invalidateIntrinsicContentSize()
        }

        private func syncCompositionState(_ textView: UITextView) {
            let composing = textView.markedTextRange != nil
            if parent.isComposing != composing {
                parent.isComposing = composing
            }
        }

        func textViewDidChange(_ textView: UITextView) {
            placeholderLabel?.isHidden = !textView.text.isEmpty
            syncCompositionState(textView)
            if parent.text != textView.text {
                parent.text = textView.text
            }
            updateHeight(for: textView)
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            syncCompositionState(textView)
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if parent.isComposing { parent.isComposing = false }
        }
    }
}
