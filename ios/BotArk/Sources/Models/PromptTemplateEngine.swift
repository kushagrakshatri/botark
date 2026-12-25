import Foundation

/// Pure, view-independent prompt-template logic mirroring `src/shared/promptTemplates.ts`:
/// `/` slash queries at the start of a composer, `{{variable}}` extraction, single-pass
/// substitution, `{{cursor}}` caret offsets (UTF-16, matching `UITextView.selectedRange`),
/// and `{{date}}` / `{{bot}}` / `{{clipboard}}` context tokens. Insertion never sends.
public enum PromptTemplateEngine {
    public static let variableNameMaxChars = 64
    public static let contextVariables = ["date", "bot", "clipboard"]
    public static let cursorVariable = "cursor"
    public static let reservedVariables = contextVariables + [cursorVariable]

    public struct SlashQuery: Equatable, Sendable {
        /// Text typed after the leading `/` (may be empty).
        public let query: String
        /// UTF-16 offset immediately after the `/query` token; the token always starts at 0.
        public let replaceEndUTF16: Int

        public init(query: String, replaceEndUTF16: Int) {
            self.query = query
            self.replaceEndUTF16 = replaceEndUTF16
        }
    }

    public struct FillContext: Equatable, Sendable {
        public var date: String
        public var botName: String
        public var clipboard: String

        public init(date: String = "", botName: String = "", clipboard: String = "") {
            self.date = date
            self.botName = botName
            self.clipboard = clipboard
        }

        func value(for name: String) -> String {
            switch name {
            case "date": return date
            case "bot": return botName
            case "clipboard": return clipboard
            default: return ""
            }
        }
    }

    public struct FillResult: Equatable, Sendable {
        public let text: String
        /// UTF-16 caret offset: the first `{{cursor}}`, else the end of `text`.
        public let cursorOffset: Int
        /// User variables absent from `values`; their `{{name}}` spans stay verbatim.
        public let missing: [String]

        public init(text: String, cursorOffset: Int, missing: [String] = []) {
            self.text = text
            self.cursorOffset = cursorOffset
            self.missing = missing
        }
    }

    public struct InsertionResult: Equatable, Sendable {
        public let text: String
        public let caretUTF16: Int

        public init(text: String, caretUTF16: Int) {
            self.text = text
            self.caretUTF16 = caretUTF16
        }
    }

    private enum Token: Equatable {
        case text(String)
        case cursor
        case context(String)
        case variable(String)
    }

    private static let identifierCharacters: CharacterSet = CharacterSet.letters
        .union(.nonBaseCharacters)
        .union(.decimalDigits)

    private static func isIdentifierScalar(_ scalar: Unicode.Scalar) -> Bool {
        identifierCharacters.contains(scalar) || scalar == "_"
    }

    private static func isTriggerCharacter(_ char: Character) -> Bool {
        !char.unicodeScalars.isEmpty && char.unicodeScalars.allSatisfy {
            isIdentifierScalar($0) || $0 == "-"
        }
    }

    /// Validates a placeholder name already stripped of `{{` / `}}`. Allows Unicode letters,
    /// marks and digits plus `_`, `-`, `.` and inner spaces; rejects empty, control, braces and long names.
    public static func normalizeVariableName(_ raw: String) -> String? {
        let name = raw.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, name.count <= variableNameMaxChars else { return nil }
        var isFirst = true
        for char in name {
            for scalar in char.unicodeScalars {
                if isIdentifierScalar(scalar) { continue }
                if !isFirst && (scalar == " " || scalar == "." || scalar == "-") { continue }
                return nil
            }
            isFirst = false
        }
        return name
    }

    /// Single-pass scanner (no backtracking). `\{{` emits a literal `{{`; unclosed `{{`,
    /// empty `{{ }}` and invalid names stay literal; in `{{a{{b}}` the inner `{{b}}` is parsed.
    private static func tokenize(_ body: String) -> [Token] {
        var tokens: [Token] = []
        var text = ""
        func flush() {
            guard !text.isEmpty else { return }
            tokens.append(.text(text))
            text = ""
        }
        var pos = body.startIndex
        while pos < body.endIndex {
            guard let open = body.range(of: "{{", range: pos..<body.endIndex)?.lowerBound else {
                text += body[pos...]
                break
            }
            text += body[pos..<open]
            if text.hasSuffix("\\") {
                text.removeLast()
                text += "{{"
                pos = body.index(open, offsetBy: 2)
                continue
            }
            let afterOpen = body.index(open, offsetBy: 2)
            guard let close = body.range(of: "}}", range: afterOpen..<body.endIndex)?.lowerBound else {
                text += body[open...]
                break
            }
            let raw = String(body[afterOpen..<close])
            let afterClose = body.index(close, offsetBy: 2)
            if raw.contains("{{") {
                text += "{{"
                pos = afterOpen
                continue
            }
            guard let name = normalizeVariableName(raw) else {
                text += body[open..<afterClose]
                pos = afterClose
                continue
            }
            flush()
            if name == cursorVariable {
                tokens.append(.cursor)
            } else if contextVariables.contains(name) {
                tokens.append(.context(name))
            } else {
                tokens.append(.variable(name))
            }
            pos = afterClose
        }
        flush()
        return tokens
    }

    /// Unique user-fillable `{{variable}}` names in first-appearance order (reserved names excluded).
    public static func extractVariables(in body: String) -> [String] {
        var seen = Set<String>()
        var names: [String] = []
        for token in tokenize(body) {
            guard case .variable(let name) = token, seen.insert(name).inserted else { continue }
            names.append(name)
        }
        return names
    }

    /// True when `body` contains an unescaped `{{clipboard}}` / `{{ clipboard }}` token.
    public static func usesClipboard(_ body: String) -> Bool {
        tokenize(body).contains { $0 == .context("clipboard") }
    }

    /// Substitutes variables and context tokens in one pass. Substituted values are never
    /// re-scanned, so a value containing `{{cursor}}` stays plain text.
    public static func fill(
        body: String,
        values: [String: String] = [:],
        context: FillContext = FillContext()
    ) -> FillResult {
        var text = ""
        var cursorOffset: Int?
        var missing: [String] = []
        for token in tokenize(body) {
            switch token {
            case .text(let value):
                text += value
            case .cursor:
                if cursorOffset == nil { cursorOffset = text.utf16.count }
            case .context(let name):
                text += context.value(for: name)
            case .variable(let name):
                if let value = values[name] {
                    text += value
                } else {
                    missing.append(name)
                    text += "{{\(name)}}"
                }
            }
        }
        return FillResult(text: text, cursorOffset: cursorOffset ?? text.utf16.count, missing: missing)
    }

    /// Active `/query` at the very start of the composer draft. Returns `nil` while an IME
    /// (Japanese / Chinese / Korean) has marked (uncommitted) text so composition is never hijacked,
    /// and `nil` once the query contains whitespace or non-trigger characters.
    public static func activeSlashQuery(in text: String, isComposing: Bool) -> SlashQuery? {
        guard !isComposing, text.hasPrefix("/") else { return nil }
        let rest = text.dropFirst()
        for char in rest where !isTriggerCharacter(char) {
            return nil
        }
        return SlashQuery(query: String(rest), replaceEndUTF16: text.utf16.count)
    }

    public static func normalizeSearchQuery(_ query: String) -> String {
        var trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasPrefix("/") { trimmed.removeFirst() }
        return trimmed.lowercased()
    }

    /// Regex-free subsequence test safe for any user input (including CJK and regex metacharacters).
    static func isSubsequence(_ needle: String, of haystack: String) -> Bool {
        if needle.isEmpty { return true }
        var iterator = needle.makeIterator()
        var current = iterator.next()
        for char in haystack {
            if char == current { current = iterator.next() }
            if current == nil { return true }
        }
        return current == nil
    }

    /// Ranks templates for a slash query: exact trigger > trigger prefix > substring in
    /// trigger/title/description/category > subsequence in trigger/title. Stable within tiers.
    public static func filter(
        _ templates: [SyncedPromptTemplate],
        query: String,
        limit: Int = 50
    ) -> [SyncedPromptTemplate] {
        let term = normalizeSearchQuery(query)
        let maxCount = max(0, limit)
        guard maxCount > 0 else { return [] }
        if term.isEmpty { return Array(templates.prefix(maxCount)) }

        var ranked: [(template: SyncedPromptTemplate, tier: Int, index: Int)] = []
        for (index, template) in templates.enumerated() {
            let trigger = normalizeSearchQuery(template.trigger ?? "")
            let title = template.title.lowercased()
            let description = (template.description ?? "").lowercased()
            let category = (template.category ?? "").lowercased()

            let tier: Int
            if !trigger.isEmpty && trigger == term {
                tier = 4
            } else if !trigger.isEmpty && trigger.hasPrefix(term) {
                tier = 3
            } else if trigger.contains(term) || title.contains(term) || description.contains(term) || category.contains(term) {
                tier = 2
            } else if isSubsequence(term, of: trigger) || isSubsequence(term, of: title) {
                tier = 1
            } else {
                continue
            }
            ranked.append((template, tier, index))
        }
        ranked.sort { lhs, rhs in
            lhs.tier == rhs.tier ? lhs.index < rhs.index : lhs.tier > rhs.tier
        }
        return ranked.prefix(maxCount).map(\.template)
    }

    /// Replaces the active leading `/query` in `draft` with the filled template body (or appends
    /// when no slash query is active) and returns the new draft plus UTF-16 caret offset.
    /// Purely produces draft text — callers must never auto-send the result.
    public static func inserting(
        template: SyncedPromptTemplate,
        values: [String: String] = [:],
        context: FillContext = FillContext(),
        into draft: String
    ) -> InsertionResult {
        let filled = fill(body: template.body, values: values, context: context)
        if let active = activeSlashQuery(in: draft, isComposing: false) {
            let suffixStart = String.Index(utf16Offset: min(active.replaceEndUTF16, draft.utf16.count), in: draft)
            let suffix = String(draft[suffixStart...])
            return InsertionResult(text: filled.text + suffix, caretUTF16: filled.cursorOffset)
        }
        let separator = draft.isEmpty || draft.hasSuffix(" ") || draft.hasSuffix("\n") ? "" : " "
        let prefix = draft + separator
        return InsertionResult(text: prefix + filled.text, caretUTF16: prefix.utf16.count + filled.cursorOffset)
    }

    /// `yyyy-MM-dd` matching the desktop's `{{date}}` context value.
    public static func isoDateString(for date: Date = Date(), timeZone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }
}
