import Foundation

public enum PlatformId: String, Codable, CaseIterable, Identifiable, Sendable {
    case metaMuse = "meta-muse"
    case grok = "grok"
    case dot = "dot"
    case hark = "hark"
    case hermes = "hermes"
    case antigravity = "antigravity"
    case cue = "cue"
    case orca = "orca"
    case dsBot = "ds-bot"
    case qwen = "qwen"
    case doubao = "doubao"
    case today = "today"
    case gemini = "gemini"
    case geminiWeb = "gemini-web"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .metaMuse: return "Meta Muse"
        case .grok: return "Grok Bot"
        case .dot: return "ChatGPT Dot"
        case .hark: return "Hark"
        case .hermes: return "Hermes"
        case .antigravity: return "Antigravity"
        case .cue: return "Cue (Manus)"
        case .orca: return "Orca"
        case .dsBot: return "DS Bot"
        case .qwen: return "Qwen"
        case .doubao: return "Doubao"
        case .today: return "Today"
        case .gemini: return "Gemini"
        case .geminiWeb: return "Gemini Web"
        }
    }

    public var shortLabel: String {
        switch self {
        case .metaMuse: return "Muse"
        case .grok: return "Grok"
        case .dot: return "Dot"
        case .hark: return "Hark"
        case .hermes: return "Hermes"
        case .antigravity: return "Antigravity"
        case .cue: return "Cue"
        case .orca: return "Orca"
        case .dsBot: return "DSH"
        case .qwen: return "Qwen"
        case .doubao: return "Doubao"
        case .today: return "Today"
        case .gemini: return "Gemini"
        case .geminiWeb: return "Gemini Web"
        }
    }

    public var assetImageName: String {
        switch self {
        case .metaMuse: return "PlatformMuse"
        case .grok: return "PlatformGrok"
        case .dot: return "PlatformDot"
        case .hark: return "PlatformHark"
        case .hermes: return "PlatformHermes"
        case .antigravity: return "PlatformAntigravity"
        case .cue: return "PlatformCue"
        case .orca: return "PlatformOrca"
        case .dsBot: return "PlatformDsBot"
        case .qwen: return "PlatformQwen"
        case .doubao: return "PlatformDoubao"
        case .today: return "PlatformToday"
        case .gemini: return "PlatformGemini"
        case .geminiWeb: return "PlatformGeminiWeb"
        }
    }

    public var supportsQuickNewSession: Bool {
        switch self {
        case .metaMuse, .grok, .hermes, .antigravity, .qwen, .doubao, .gemini, .geminiWeb:
            return true
        case .dot, .hark, .cue, .orca, .dsBot, .today:
            return false
        }
    }

    public var supportsCollabRooms: Bool {
        self != .orca && self != .today
    }

    public var defaultHomeUrl: String {
        switch self {
        case .antigravity: return "https://antigravity.google.com"
        case .metaMuse: return "https://muse.ai"
        case .grok: return "https://grok.com"
        case .dot: return "https://chatgpt.com/dots"
        case .hark: return "https://app.hark.com"
        case .cue: return "https://cue.im"
        case .orca: return "https://orca.dev/docs/bots"
        case .qwen: return "https://dashscope.console.aliyun.com"
        case .doubao: return "https://ark.volcengine.com"
        case .today: return "https://today.ai"
        case .gemini, .geminiWeb: return "https://gemini.google.com/app"
        case .dsBot, .hermes: return ""
        }
    }

    public var standaloneSubtitle: String {
        switch self {
        case .antigravity: return String(localized: "Google Cloud Agent")
        case .metaMuse: return String(localized: "Meta Personal Agent")
        case .grok: return "xAI Grok"
        case .dot: return "OpenAI Dot"
        case .hark: return String(localized: "Hark Personal Assistant")
        case .cue: return String(localized: "Manus Cue Personal Agent")
        case .hermes: return String(localized: "Open-Source SSE Gateway")
        case .orca: return "Orca Desktop Agent"
        case .dsBot: return "DeepSeek Harness"
        case .qwen: return "Alibaba DashScope"
        case .doubao: return "Volcengine Ark"
        case .today: return "Today Personal Assistant"
        case .gemini: return "Google Gemini API"
        case .geminiWeb: return "Google Gemini Web"
        }
    }

    public var standaloneTag: String {
        self == .hermes ? String(localized: "Direct Connection") : String(localized: "Standalone Sign-In")
    }

    /// Standalone add-bot picker order. Orca is intentionally excluded: it is
    /// configured on the desktop (via the `orca` CLI) and only synced to the
    /// phone, so it must not be offered for on-device account creation.
    public static let pickerOrder: [PlatformId] = [
        .antigravity, .metaMuse, .grok, .dot, .hark, .cue, .hermes
    ]
}

public enum ConnectionStatus: String, Codable, Sendable {
    case online
    case busy
    case attention
    case offline
    case error

    public var isLive: Bool {
        self == .online || self == .busy || self == .attention
    }

    public var label: String {
        switch self {
        case .online: return String(localized: "Online")
        case .busy: return String(localized: "Running")
        case .attention: return String(localized: "Needs Approval")
        case .offline: return String(localized: "Offline")
        case .error: return String(localized: "Error")
        }
    }
}

public struct SyncedGroup: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let collapsed: Bool

    public init(id: String, name: String, collapsed: Bool = false) {
        self.id = id
        self.name = name
        self.collapsed = collapsed
    }

    static let standaloneDefault = SyncedGroup(id: "grp_standalone", name: "Personal Agents")

    func displayName(in bundle: Bundle = .main) -> String {
        // Older snapshots stored the default in the language active at creation.
        // User-named groups, including names received from a desktop, are data.
        guard id == Self.standaloneDefault.id,
              name == Self.standaloneDefault.name || name == "个人智能体" || name == "개인 에이전트" else { return name }
        return bundle.localizedString(forKey: Self.standaloneDefault.name, value: nil, table: nil)
    }
}

public struct SyncedAccount: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let platformId: PlatformId
    public var displayName: String
    public var handle: String
    public var status: ConnectionStatus
    public var statusDetail: String?

    public init(
        id: String,
        platformId: PlatformId,
        displayName: String,
        handle: String,
        status: ConnectionStatus,
        statusDetail: String? = nil
    ) {
        self.id = id
        self.platformId = platformId
        self.displayName = displayName
        self.handle = handle
        self.status = status
        self.statusDetail = statusDetail
    }
}

public struct SyncedBot: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let platformId: PlatformId
    public var name: String
    public var avatar: String?
    public var avatarShape: String?
    public var avatarColor: String?
    public var emoji: String?
    public var groupId: String
    public var pinned: Bool?
    public var activeAccountId: String
    public var activeSessionId: String?
    public var standaloneUrl: String?
    public var lastActivityAt: Double

    public var isStandaloneWeb: Bool {
        guard let url = standaloneUrl?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
        return !url.isEmpty
    }

    public init(
        id: String,
        platformId: PlatformId,
        name: String,
        avatar: String? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil,
        emoji: String? = nil,
        groupId: String,
        pinned: Bool? = nil,
        activeAccountId: String,
        activeSessionId: String? = nil,
        standaloneUrl: String? = nil,
        lastActivityAt: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.id = id
        self.platformId = platformId
        self.name = name
        self.avatar = avatar
        self.avatarShape = avatarShape
        self.avatarColor = avatarColor
        self.emoji = emoji
        self.groupId = groupId
        self.pinned = pinned
        self.activeAccountId = activeAccountId
        self.activeSessionId = activeSessionId
        self.standaloneUrl = standaloneUrl
        self.lastActivityAt = lastActivityAt
    }
}

public struct SyncedToolCall: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public var toolType: String?
    public var status: String
    public var summary: String?

    public init(id: String, name: String, toolType: String? = nil, status: String, summary: String? = nil) {
        self.id = id
        self.name = name
        self.toolType = toolType
        self.status = status
        self.summary = summary
    }
}

public struct SyncedMediaPart: Codable, Equatable, Sendable {
    public let kind: String
    public let path: String
    public var name: String?
    public var mimeType: String?

    public init(kind: String, path: String, name: String? = nil, mimeType: String? = nil) {
        self.kind = kind
        self.path = path
        self.name = name
        self.mimeType = mimeType
    }
}

public struct MobileOutboundAttachment: Codable, Equatable, Sendable {
    public let name: String
    public let mimeType: String
    public let dataUrl: String
    public var size: Int?

    public init(name: String, mimeType: String, dataUrl: String, size: Int? = nil) {
        self.name = name
        self.mimeType = mimeType
        self.dataUrl = dataUrl
        self.size = size
    }
}

public struct SyncedMessage: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let botId: String
    public let accountId: String
    public let role: String // "user" | "bot"
    public var text: String
    public var createdAt: Double
    public var delivery: String?
    public var error: String?
    public var tools: [SyncedToolCall]?
    public var media: [SyncedMediaPart]?
    var isLocalRelayMessage = false

    private enum CodingKeys: String, CodingKey {
        case id, botId, accountId, role, text, createdAt, delivery, error, tools, media
    }

    public var isUser: Bool { role == "user" }

    public init(
        id: String,
        botId: String,
        accountId: String,
        role: String,
        text: String,
        createdAt: Double,
        delivery: String? = nil,
        error: String? = nil,
        tools: [SyncedToolCall]? = nil,
        media: [SyncedMediaPart]? = nil
    ) {
        self.id = id
        self.botId = botId
        self.accountId = accountId
        self.role = role
        self.text = text
        self.createdAt = createdAt
        self.delivery = delivery
        self.error = error
        self.tools = tools
        self.media = media
    }
}

public struct SyncedApprovalOptionDetail: Codable, Equatable, Sendable {
    public let kind: String
    public let label: String?
    public let labelKind: String?
    public let scope: String?
    public let opensUrl: String?

    public init(kind: String, label: String? = nil, labelKind: String? = nil, scope: String? = nil, opensUrl: String? = nil) {
        self.kind = kind
        self.label = label
        self.labelKind = labelKind
        self.scope = scope
        self.opensUrl = opensUrl
    }
}

public struct SyncedApproval: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public var status: String
    public var title: String
    public var detail: String?
    public var approvalType: String?
    public var host: String?
    public var decisionOptions: [String]?
    public var reason: String?
    /// decisions-v1 enriched metadata (omitted by older desktops and for legacy clients).
    public var hasExplicitTitle: Bool?
    public var decisionOptionDetails: [SyncedApprovalOptionDetail]?
    public var createdAt: Double?
    public var expiresAt: Double?

    public init(
        id: String,
        status: String = "pending",
        title: String,
        detail: String? = nil,
        approvalType: String? = nil,
        host: String? = nil,
        decisionOptions: [String]? = nil,
        reason: String? = nil,
        hasExplicitTitle: Bool? = nil,
        decisionOptionDetails: [SyncedApprovalOptionDetail]? = nil,
        createdAt: Double? = nil,
        expiresAt: Double? = nil
    ) {
        self.id = id
        self.status = status
        self.title = title
        self.detail = detail
        self.approvalType = approvalType
        self.host = host
        self.decisionOptions = decisionOptions
        self.reason = reason
        self.hasExplicitTitle = hasExplicitTitle
        self.decisionOptionDetails = decisionOptionDetails
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }
}

public struct SyncedDecisionOption: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let style: String?
    public let decision: String?
    public let scope: String?
    public let opensUrl: String?
    public let labelVariant: String?
    public let serviceName: String?

    public init(
        id: String,
        label: String,
        style: String? = nil,
        decision: String? = nil,
        scope: String? = nil,
        opensUrl: String? = nil,
        labelVariant: String? = nil,
        serviceName: String? = nil
    ) {
        self.id = id
        self.label = label
        self.style = style
        self.decision = decision
        self.scope = scope
        self.opensUrl = opensUrl
        self.labelVariant = labelVariant
        self.serviceName = serviceName
    }

    /// Localizes known canonical kinds while preserving server-supplied custom labels verbatim.
    public var displayLabel: String {
        let kind = decision ?? id
        switch kind {
        case "allow_once":
            if label != "Allow once" { return label }
            return String(localized: "Allow once")
        case "approve":
            if label != "Approve" { return label }
            return String(localized: "Approve")
        case "allow_session":
            if label != "Allow for this task" { return label }
            return String(localized: "Allow for this task")
        case "allow_always":
            if labelVariant == "uploads" || label == "Always allow uploads to this site" {
                return String(localized: "Always allow uploads to this site")
            }
            if labelVariant == "site" || (scope == "destination_domain" && label == "Always allow this site") {
                return String(localized: "Always allow this site")
            }
            if labelVariant == "item" || (scope == "entity" && label == "Always allow for this item") {
                return String(localized: "Always allow for this item")
            }
            if labelVariant == "connector_service", let serviceName, !serviceName.isEmpty {
                return String.localizedStringWithFormat(String(localized: "Always allow all %@ actions"), serviceName)
            }
            if labelVariant == "connector_all" || (scope == "connector_all_actions" && label == "Always allow all connector actions") {
                return String(localized: "Always allow all connector actions")
            }
            if labelVariant == "always" {
                return String(localized: "Always allow")
            }
            if label != "Always allow" { return label }
            return String(localized: "Always allow")
        case "deny":
            if label != "Deny" { return label }
            return String(localized: "Deny")
        case "reject":
            if label != "Reject" { return label }
            return String(localized: "Reject")
        case "deny_always":
            if label != "Always deny" { return label }
            return String(localized: "Always deny")
        case "confirm":
            if label != "Confirm" { return label }
            return String(localized: "Confirm")
        case "cancel":
            if label != "Cancel" { return label }
            return String(localized: "Cancel")
        default:
            return label
        }
    }
}

/// Metadata only — describes a DS Bot `request_secret` card; never carries a value.
public struct SyncedDecisionSecretInput: Codable, Equatable, Sendable {
    public let requestId: String
    public let name: String
    public let kind: String
    public let delivery: String
    public let botName: String
    public let purpose: String?
    public let minLength: Int
    public let allowsScope: Bool
    public let locked: Bool?
    public let readOnly: Bool?

    public init(
        requestId: String,
        name: String,
        kind: String,
        delivery: String,
        botName: String,
        purpose: String? = nil,
        minLength: Int = 4,
        allowsScope: Bool = false,
        locked: Bool? = nil,
        readOnly: Bool? = nil
    ) {
        self.requestId = requestId
        self.name = name
        self.kind = kind
        self.delivery = delivery
        self.botName = botName
        self.purpose = purpose
        self.minLength = minLength
        self.allowsScope = allowsScope
        self.locked = locked
        self.readOnly = readOnly
    }
    public var canFillOrAllow: Bool { locked != true && readOnly != true }
    public var canCancel: Bool { readOnly != true }
}

/// Metadata-only preview of an agent-authored Mini App awaiting approval. Never carries secrets.
public struct SyncedMiniAppDecision: Codable, Equatable, Sendable {
    public static let codePreviewMaxChars = 4_096

    public let appId: String
    public let name: String
    public let description: String
    public let digest: String
    public let isUpdate: Bool
    public let permissions: [String]
    public let codePreview: String?

    public init(
        appId: String,
        name: String,
        description: String = "",
        digest: String = "",
        isUpdate: Bool = false,
        permissions: [String] = [],
        codePreview: String? = nil
    ) {
        self.appId = appId
        self.name = name
        self.description = description
        self.digest = digest
        self.isUpdate = isUpdate
        self.permissions = permissions
        self.codePreview = codePreview.map { String($0.prefix(Self.codePreviewMaxChars)) }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            appId: try container.decodeIfPresent(String.self, forKey: .appId) ?? "",
            name: try container.decodeIfPresent(String.self, forKey: .name) ?? "",
            description: try container.decodeIfPresent(String.self, forKey: .description) ?? "",
            digest: try container.decodeIfPresent(String.self, forKey: .digest) ?? "",
            isUpdate: try container.decodeIfPresent(Bool.self, forKey: .isUpdate) ?? false,
            permissions: try container.decodeIfPresent([String].self, forKey: .permissions) ?? [],
            codePreview: try container.decodeIfPresent(String.self, forKey: .codePreview)
        )
    }

    public var shortDigest: String {
        digest.count > 12 ? String(digest.prefix(12)) : digest
    }
}

public enum DecisionLeadingIcon: Equatable, Sendable {
    case platform(PlatformId)
    case symbol(String)
}

public struct SyncedDecision: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let source: String
    public let botId: String?
    public let roomId: String?
    public let accountId: String
    /// Raw platform wire ID kept as String so internal/future sources never fail snapshot decoding.
    public let platformId: String
    public let approvalId: String?
    public let title: String
    public let detail: String?
    public let createdAt: Double
    public let expiresAt: Double?
    public let status: String
    public let resolvedOptionId: String?
    public let options: [SyncedDecisionOption]
    public let secretInput: SyncedDecisionSecretInput?
    public let callerLabel: String?
    /// Human-readable origin such as "Dispatch MCP", "Password Vault", "Mini App", or "Peer Sync".
    public let sourceName: String?
    public let miniApp: SyncedMiniAppDecision?

    public var platform: PlatformId? { PlatformId(rawValue: platformId) }

    public init(
        id: String,
        source: String,
        botId: String? = nil,
        roomId: String? = nil,
        accountId: String,
        platformId: String,
        approvalId: String? = nil,
        title: String,
        detail: String? = nil,
        createdAt: Double,
        expiresAt: Double? = nil,
        status: String = "pending",
        resolvedOptionId: String? = nil,
        options: [SyncedDecisionOption],
        secretInput: SyncedDecisionSecretInput? = nil,
        callerLabel: String? = nil,
        sourceName: String? = nil,
        miniApp: SyncedMiniAppDecision? = nil
    ) {
        self.id = id
        self.source = source
        self.botId = botId
        self.roomId = roomId
        self.accountId = accountId
        self.platformId = platformId
        self.approvalId = approvalId
        self.title = title
        self.detail = detail
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.status = status
        self.resolvedOptionId = resolvedOptionId
        self.options = options
        self.secretInput = secretInput
        self.callerLabel = callerLabel
        self.sourceName = sourceName
        self.miniApp = miniApp
    }

    public func isPending(nowMs: Double = Date().timeIntervalSince1970 * 1000) -> Bool {
        guard status == "pending" else { return false }
        if let expiresAt, expiresAt > 0, expiresAt <= nowMs { return false }
        return true
    }

    public var sourceBadge: String {
        if let sourceName = sourceName?.trimmingCharacters(in: .whitespacesAndNewlines), !sourceName.isEmpty {
            return sourceName
        }
        switch source {
        case "hermes": return "Hermes"
        case "muse-sentinel": return "Muse Sentinel"
        case "ds-bot-secret": return "DS Bot"
        default: return "BotArk"
        }
    }

    /// Platform icon for bot-backed approvals; a source-specific SF Symbol for internal/MCP/vault/mini-app cards.
    public var leadingIcon: DecisionLeadingIcon {
        if miniApp != nil { return .symbol("puzzlepiece.extension") }
        if secretInput != nil { return .platform(platform ?? .dsBot) }
        if let lowered = sourceName?.lowercased() {
            if lowered.contains("mini app") { return .symbol("puzzlepiece.extension") }
            if lowered.contains("vault") || lowered.contains("password") { return .symbol("key.fill") }
            if lowered.contains("peer") { return .symbol("person.2.wave.2") }
            if lowered.contains("dispatch") || lowered.contains("mcp") { return .symbol("shield.lefthalf.filled") }
        }
        if source == "internal" { return .symbol("shield.lefthalf.filled") }
        if let platform { return .platform(platform) }
        switch source {
        case "hermes": return .platform(.hermes)
        case "muse-sentinel": return .platform(.metaMuse)
        case "ds-bot-secret": return .platform(.dsBot)
        default: return .symbol("shield.lefthalf.filled")
        }
    }
}

public struct SyncedRoomMember: Codable, Identifiable, Equatable, Sendable {
    public let botId: String
    public let name: String
    /// Raw platform wire ID kept as String so unknown platforms never break snapshot decoding.
    public let platformId: String?
    public let role: String
    public let state: String
    public let detail: String?

    public var id: String { botId }
    public var platform: PlatformId? { platformId.flatMap(PlatformId.init(rawValue:)) }
    public var isCoordinator: Bool { role == "coordinator" }

    public init(
        botId: String,
        name: String,
        platformId: String? = nil,
        role: String = "member",
        state: String = "idle",
        detail: String? = nil
    ) {
        self.botId = botId
        self.name = name
        self.platformId = platformId
        self.role = role
        self.state = state
        self.detail = detail
    }
}

public struct SyncedRoomReference: Codable, Equatable, Sendable {
    public let label: String
    public let text: String

    public init(label: String, text: String) {
        self.label = label
        self.text = text
    }
}

public struct SyncedRoomMessage: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let author: String
    public let authorBotId: String?
    public var text: String
    public let createdAt: Double?
    public let notice: Bool?
    public let final: Bool?
    public let handoffBotIds: [String]?
    public let media: [SyncedMediaPart]?
    public let references: [SyncedRoomReference]?
    public var delivery: String?
    public var error: String?
    var isLocalRelayMessage = false

    private enum CodingKeys: String, CodingKey {
        case id, author, authorBotId, text, createdAt, notice, final, handoffBotIds, media, references, delivery, error
    }

    public var isUser: Bool {
        authorBotId == nil && (author == "User" || author.hasPrefix("Slack "))
    }

    public init(
        id: String,
        author: String,
        authorBotId: String? = nil,
        text: String,
        createdAt: Double? = nil,
        notice: Bool? = nil,
        final: Bool? = nil,
        handoffBotIds: [String]? = nil,
        media: [SyncedMediaPart]? = nil,
        references: [SyncedRoomReference]? = nil,
        delivery: String? = nil,
        error: String? = nil
    ) {
        self.id = id
        self.author = author
        self.authorBotId = authorBotId
        self.text = text
        self.createdAt = createdAt
        self.notice = notice
        self.final = final
        self.handoffBotIds = handoffBotIds
        self.media = media
        self.references = references
        self.delivery = delivery
        self.error = error
    }
}

public struct SyncedRoomTask: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let assigneeBotId: String
    public let assigneeName: String
    public let prompt: String
    public let assignedBy: String
    public let state: String
    public let updatedAt: Double?

    public init(
        id: String,
        assigneeBotId: String,
        assigneeName: String,
        prompt: String,
        assignedBy: String,
        state: String,
        updatedAt: Double? = nil
    ) {
        self.id = id
        self.assigneeBotId = assigneeBotId
        self.assigneeName = assigneeName
        self.prompt = prompt
        self.assignedBy = assignedBy
        self.state = state
        self.updatedAt = updatedAt
    }
}

public struct SyncedRoomTaskCounts: Codable, Equatable, Sendable {
    public let open: Int
    public let working: Int
    public let done: Int
    public let failed: Int
    public let total: Int

    public init(open: Int = 0, working: Int = 0, done: Int = 0, failed: Int = 0, total: Int = 0) {
        self.open = open
        self.working = working
        self.done = done
        self.failed = failed
        self.total = total
    }
}

public struct SyncedRoomBranchOrigin: Codable, Equatable, Sendable {
    public let parentRoomId: String
    public let parentMessageId: String
    public let parentRoomTitle: String?
    public let branchedAt: Double?
    public let branchedAtMessageCount: Int?

    public init(
        parentRoomId: String,
        parentMessageId: String,
        parentRoomTitle: String? = nil,
        branchedAt: Double? = nil,
        branchedAtMessageCount: Int? = nil
    ) {
        self.parentRoomId = parentRoomId
        self.parentMessageId = parentMessageId
        self.parentRoomTitle = parentRoomTitle
        self.branchedAt = branchedAt
        self.branchedAtMessageCount = branchedAtMessageCount
    }
}

/// Bounded per-room local memory mirrored from the desktop (all fields default defensively
/// so compact or partial desktop payloads still decode).
public struct SyncedRoomMemory: Codable, Equatable, Sendable {
    public let coveredCount: Int
    public let foldedCount: Int
    public let decisions: [String]
    public let artifacts: [String]
    public let digest: [String]
    public let archivedDecisions: [String]
    public let notes: String?
    public let updatedAtMs: Double

    public init(
        coveredCount: Int = 0,
        foldedCount: Int = 0,
        decisions: [String] = [],
        artifacts: [String] = [],
        digest: [String] = [],
        archivedDecisions: [String] = [],
        notes: String? = nil,
        updatedAtMs: Double = 0
    ) {
        self.coveredCount = coveredCount
        self.foldedCount = foldedCount
        self.decisions = decisions
        self.artifacts = artifacts
        self.digest = digest
        self.archivedDecisions = archivedDecisions
        self.notes = notes
        self.updatedAtMs = updatedAtMs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            coveredCount: try container.decodeIfPresent(Int.self, forKey: .coveredCount) ?? 0,
            foldedCount: try container.decodeIfPresent(Int.self, forKey: .foldedCount) ?? 0,
            decisions: try container.decodeIfPresent([String].self, forKey: .decisions) ?? [],
            artifacts: try container.decodeIfPresent([String].self, forKey: .artifacts) ?? [],
            digest: try container.decodeIfPresent([String].self, forKey: .digest) ?? [],
            archivedDecisions: try container.decodeIfPresent([String].self, forKey: .archivedDecisions) ?? [],
            notes: try container.decodeIfPresent(String.self, forKey: .notes),
            updatedAtMs: try container.decodeIfPresent(Double.self, forKey: .updatedAtMs) ?? 0
        )
    }

    public var isEmpty: Bool {
        decisions.isEmpty && artifacts.isEmpty && digest.isEmpty && archivedDecisions.isEmpty &&
        (notes?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }
}

public struct SyncedRoomPromptBudget: Codable, Equatable, Sendable {
    public let preset: String
    public let maxChars: Int?
    public let memoryMaxChars: Int?
    public let recentWindow: Int?
    public let maxMessageChars: Int?

    public init(
        preset: String = "default",
        maxChars: Int? = nil,
        memoryMaxChars: Int? = nil,
        recentWindow: Int? = nil,
        maxMessageChars: Int? = nil
    ) {
        self.preset = preset
        self.maxChars = maxChars
        self.memoryMaxChars = memoryMaxChars
        self.recentWindow = recentWindow
        self.maxMessageChars = maxMessageChars
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            preset: try container.decodeIfPresent(String.self, forKey: .preset) ?? "default",
            maxChars: try container.decodeIfPresent(Int.self, forKey: .maxChars),
            memoryMaxChars: try container.decodeIfPresent(Int.self, forKey: .memoryMaxChars),
            recentWindow: try container.decodeIfPresent(Int.self, forKey: .recentWindow),
            maxMessageChars: try container.decodeIfPresent(Int.self, forKey: .maxMessageChars)
        )
    }

    public var presetLabel: String {
        switch preset {
        case "compact": return String(localized: "Compact")
        case "default": return String(localized: "Default")
        case "large": return String(localized: "Large")
        case "custom": return String(localized: "Custom")
        default: return preset
        }
    }
}

public struct SyncedRoom: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let pinned: Bool?
    public let mode: String
    public let coordinatorId: String?
    public let goal: String
    public let isFinal: Bool
    public let running: Bool
    public let speaker: String?
    public let turn: Int?
    public let turnLimit: Int
    public let error: String?
    public let taskCounts: SyncedRoomTaskCounts
    public let members: [SyncedRoomMember]
    public let tasks: [SyncedRoomTask]
    public var messages: [SyncedRoomMessage]
    public let liveReply: SyncedRoomMessage?
    public let branchOrigin: SyncedRoomBranchOrigin?
    public let memory: SyncedRoomMemory?
    public let promptBudget: SyncedRoomPromptBudget?
    public let updatedAtMs: Double

    public init(
        id: String,
        title: String,
        pinned: Bool? = nil,
        mode: String = "auto",
        coordinatorId: String? = nil,
        goal: String = "",
        isFinal: Bool = false,
        running: Bool = false,
        speaker: String? = nil,
        turn: Int? = nil,
        turnLimit: Int = 6,
        error: String? = nil,
        taskCounts: SyncedRoomTaskCounts = SyncedRoomTaskCounts(),
        members: [SyncedRoomMember] = [],
        tasks: [SyncedRoomTask] = [],
        messages: [SyncedRoomMessage] = [],
        liveReply: SyncedRoomMessage? = nil,
        branchOrigin: SyncedRoomBranchOrigin? = nil,
        memory: SyncedRoomMemory? = nil,
        promptBudget: SyncedRoomPromptBudget? = nil,
        updatedAtMs: Double = 0
    ) {
        self.id = id
        self.title = title
        self.pinned = pinned
        self.mode = mode
        self.coordinatorId = coordinatorId
        self.goal = goal
        self.isFinal = isFinal
        self.running = running
        self.speaker = speaker
        self.turn = turn
        self.turnLimit = turnLimit
        self.error = error
        self.taskCounts = taskCounts
        self.members = members
        self.tasks = tasks
        self.messages = messages
        self.liveReply = liveReply
        self.branchOrigin = branchOrigin
        self.memory = memory
        self.promptBudget = promptBudget
        self.updatedAtMs = updatedAtMs
    }

    public var displayText: String {
        goal.isEmpty ? title : goal
    }
}

public struct WorkspaceSnapshot: Codable, Equatable, Sendable {
    public var version: Int
    public var updatedAtMs: Double
    public var hostName: String
    public var selectedBotId: String?
    public var groups: [SyncedGroup]
    public var bots: [SyncedBot]
    public var accounts: [String: SyncedAccount]
    public var messages: [String: [SyncedMessage]]
    public var approvals: [String: [SyncedApproval]]
    public var rooms: [SyncedRoom]?
    public var decisions: [SyncedDecision]?

    public static let empty = WorkspaceSnapshot(
        version: 1,
        updatedAtMs: 0,
        hostName: "",
        selectedBotId: nil,
        groups: [],
        bots: [],
        accounts: [:],
        messages: [:],
        approvals: [:],
        rooms: [],
        decisions: nil
    )

    public var collaborationRooms: [SyncedRoom] { rooms ?? [] }

    mutating func carryLocalRelayMessages(from current: WorkspaceSnapshot) {
        for bot in bots {
            guard let previous = current.bots.first(where: { $0.id == bot.id }),
                  previous.activeAccountId == bot.activeAccountId,
                  previous.activeSessionId == bot.activeSessionId else { continue }
            let receivedIds = Set(messages[bot.id, default: []].map(\.id))
            let pending = current.messages[bot.id, default: []].filter {
                $0.isLocalRelayMessage && !receivedIds.contains($0.id)
            }
            if !pending.isEmpty { messages[bot.id, default: []].append(contentsOf: pending) }
        }
        guard let currentRooms = current.rooms, var nextRooms = rooms else { return }
        let currentById = Dictionary(uniqueKeysWithValues: currentRooms.map { ($0.id, $0) })
        for idx in nextRooms.indices {
            guard let previous = currentById[nextRooms[idx].id] else { continue }
            let receivedIds = Set(nextRooms[idx].messages.map(\.id))
            let pending = previous.messages.filter { $0.isLocalRelayMessage && !receivedIds.contains($0.id) }
            if !pending.isEmpty { nextRooms[idx].messages.append(contentsOf: pending) }
        }
        rooms = nextRooms
    }

    var withoutLocalRelayMessages: WorkspaceSnapshot {
        var result = self
        result.messages = messages.mapValues { $0.filter { !$0.isLocalRelayMessage } }
        result.rooms = rooms?.map { room in
            var copy = room
            copy.messages = room.messages.filter { !$0.isLocalRelayMessage }
            return copy
        }
        return result
    }
}

public struct WorkspaceSnapshotMessagesPatch: Codable, Equatable, Sendable {
    public let upsert: [String: [SyncedMessage]]
    public let remove: [String]

    public init(upsert: [String: [SyncedMessage]] = [:], remove: [String] = []) {
        self.upsert = upsert
        self.remove = remove
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            upsert: try container.decodeIfPresent([String: [SyncedMessage]].self, forKey: .upsert) ?? [:],
            remove: try container.decodeIfPresent([String].self, forKey: .remove) ?? []
        )
    }
}

/// Either a full `SyncedRoom` or a partial dirty-field delta keyed by `id`.
public struct SyncedRoomPatch: Codable, Equatable, Sendable {
    public let id: String
    public let title: String?
    public let pinned: Bool?
    public let mode: String?
    public let coordinatorId: String?
    public let goal: String?
    public let isFinal: Bool?
    public let running: Bool?
    public let speaker: String?
    public let turn: Int?
    public let turnLimit: Int?
    public let error: String?
    public let taskCounts: SyncedRoomTaskCounts?
    public let members: [SyncedRoomMember]?
    public let tasks: [SyncedRoomTask]?
    public let messages: [SyncedRoomMessage]?
    public let liveReply: SyncedRoomMessage?
    public let branchOrigin: SyncedRoomBranchOrigin?
    public let memory: SyncedRoomMemory?
    public let promptBudget: SyncedRoomPromptBudget?
    public let updatedAtMs: Double?

    public init(room: SyncedRoom) {
        self.id = room.id
        self.title = room.title
        self.pinned = room.pinned
        self.mode = room.mode
        self.coordinatorId = room.coordinatorId
        self.goal = room.goal
        self.isFinal = room.isFinal
        self.running = room.running
        self.speaker = room.speaker
        self.turn = room.turn
        self.turnLimit = room.turnLimit
        self.error = room.error
        self.taskCounts = room.taskCounts
        self.members = room.members
        self.tasks = room.tasks
        self.messages = room.messages
        self.liveReply = room.liveReply
        self.branchOrigin = room.branchOrigin
        self.memory = room.memory
        self.promptBudget = room.promptBudget
        self.updatedAtMs = room.updatedAtMs
    }

    /// Mirrors `isFullSyncedRoom` in `src/shared/mobileSync.ts`: every non-optional room field is present.
    public var fullRoom: SyncedRoom? {
        guard let title, let mode, let goal, let isFinal, let running, let turnLimit,
              let taskCounts, let members, let tasks, let messages, let updatedAtMs else {
            return nil
        }
        return SyncedRoom(
            id: id,
            title: title,
            pinned: pinned,
            mode: mode,
            coordinatorId: coordinatorId,
            goal: goal,
            isFinal: isFinal,
            running: running,
            speaker: speaker,
            turn: turn,
            turnLimit: turnLimit,
            error: error,
            taskCounts: taskCounts,
            members: members,
            tasks: tasks,
            messages: messages,
            liveReply: liveReply,
            branchOrigin: branchOrigin,
            memory: memory,
            promptBudget: promptBudget,
            updatedAtMs: updatedAtMs
        )
    }

    public func applying(to base: SyncedRoom) -> SyncedRoom {
        if let full = fullRoom { return full }
        return SyncedRoom(
            id: base.id,
            title: title ?? base.title,
            pinned: pinned ?? base.pinned,
            mode: mode ?? base.mode,
            coordinatorId: coordinatorId ?? base.coordinatorId,
            goal: goal ?? base.goal,
            isFinal: isFinal ?? base.isFinal,
            running: running ?? base.running,
            speaker: speaker ?? base.speaker,
            turn: turn ?? base.turn,
            turnLimit: turnLimit ?? base.turnLimit,
            error: error ?? base.error,
            taskCounts: taskCounts ?? base.taskCounts,
            members: members ?? base.members,
            tasks: tasks ?? base.tasks,
            messages: messages ?? base.messages,
            liveReply: liveReply ?? base.liveReply,
            branchOrigin: branchOrigin ?? base.branchOrigin,
            memory: memory ?? base.memory,
            promptBudget: promptBudget ?? base.promptBudget,
            updatedAtMs: updatedAtMs ?? base.updatedAtMs
        )
    }
}

public struct WorkspaceSnapshotRoomsPatch: Codable, Equatable, Sendable {
    public let upsert: [SyncedRoomPatch]
    public let remove: [String]

    public init(upsert: [SyncedRoomPatch] = [], remove: [String] = []) {
        self.upsert = upsert
        self.remove = remove
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            upsert: try container.decodeIfPresent([SyncedRoomPatch].self, forKey: .upsert) ?? [],
            remove: try container.decodeIfPresent([String].self, forKey: .remove) ?? []
        )
    }
}

/// Dirty-section snapshot delta mirroring `MobileWorkspaceSnapshotPatch` in `src/shared/mobileSync.ts`.
public struct WorkspaceSnapshotPatch: Codable, Equatable, Sendable {
    public let epoch: String
    public let baseRevision: Int
    public let revision: Int
    public let updatedAtMs: Double
    public let selectedBotId: String?
    /// Distinguishes `"selectedBotId": null` (clear selection) from an omitted key (keep base selection).
    public let hasSelectedBotId: Bool
    public let groups: [SyncedGroup]?
    public let bots: [SyncedBot]?
    public let accounts: [String: SyncedAccount]?
    public let approvals: [String: [SyncedApproval]]?
    public let messages: WorkspaceSnapshotMessagesPatch?
    public let rooms: WorkspaceSnapshotRoomsPatch?
    public let decisions: [SyncedDecision]?

    private enum CodingKeys: String, CodingKey {
        case epoch, baseRevision, revision, updatedAtMs, selectedBotId
        case groups, bots, accounts, approvals, messages, rooms, decisions
    }

    public init(
        epoch: String,
        baseRevision: Int,
        revision: Int,
        updatedAtMs: Double,
        selectedBotId: String? = nil,
        hasSelectedBotId: Bool = false,
        groups: [SyncedGroup]? = nil,
        bots: [SyncedBot]? = nil,
        accounts: [String: SyncedAccount]? = nil,
        approvals: [String: [SyncedApproval]]? = nil,
        messages: WorkspaceSnapshotMessagesPatch? = nil,
        rooms: WorkspaceSnapshotRoomsPatch? = nil,
        decisions: [SyncedDecision]? = nil
    ) {
        self.epoch = epoch
        self.baseRevision = baseRevision
        self.revision = revision
        self.updatedAtMs = updatedAtMs
        self.selectedBotId = selectedBotId
        self.hasSelectedBotId = hasSelectedBotId || selectedBotId != nil
        self.groups = groups
        self.bots = bots
        self.accounts = accounts
        self.approvals = approvals
        self.messages = messages
        self.rooms = rooms
        self.decisions = decisions
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.epoch = try container.decode(String.self, forKey: .epoch)
        self.baseRevision = try container.decode(Int.self, forKey: .baseRevision)
        self.revision = try container.decode(Int.self, forKey: .revision)
        self.updatedAtMs = try container.decodeIfPresent(Double.self, forKey: .updatedAtMs) ?? 0
        self.hasSelectedBotId = container.contains(.selectedBotId)
        self.selectedBotId = try container.decodeIfPresent(String.self, forKey: .selectedBotId)
        self.groups = try container.decodeIfPresent([SyncedGroup].self, forKey: .groups)
        self.bots = try container.decodeIfPresent([SyncedBot].self, forKey: .bots)
        self.accounts = try container.decodeIfPresent([String: SyncedAccount].self, forKey: .accounts)
        self.approvals = try container.decodeIfPresent([String: [SyncedApproval]].self, forKey: .approvals)
        self.messages = try container.decodeIfPresent(WorkspaceSnapshotMessagesPatch.self, forKey: .messages)
        self.rooms = try container.decodeIfPresent(WorkspaceSnapshotRoomsPatch.self, forKey: .rooms)
        self.decisions = try container.decodeIfPresent([SyncedDecision].self, forKey: .decisions)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(epoch, forKey: .epoch)
        try container.encode(baseRevision, forKey: .baseRevision)
        try container.encode(revision, forKey: .revision)
        try container.encode(updatedAtMs, forKey: .updatedAtMs)
        if hasSelectedBotId {
            try container.encode(selectedBotId, forKey: .selectedBotId)
        }
        try container.encodeIfPresent(groups, forKey: .groups)
        try container.encodeIfPresent(bots, forKey: .bots)
        try container.encodeIfPresent(accounts, forKey: .accounts)
        try container.encodeIfPresent(approvals, forKey: .approvals)
        try container.encodeIfPresent(messages, forKey: .messages)
        try container.encodeIfPresent(rooms, forKey: .rooms)
        try container.encodeIfPresent(decisions, forKey: .decisions)
    }
}

/// Applies a dirty-section delta immutably, mirroring `applyMobileSnapshotPatch` in `src/shared/mobileSync.ts`.
public func applySnapshotPatch(
    base: WorkspaceSnapshot,
    patch: WorkspaceSnapshotPatch
) -> WorkspaceSnapshot {
    var messages = base.messages
    if let patchMessages = patch.messages {
        var next = base.messages
        for botId in patchMessages.remove {
            next.removeValue(forKey: botId)
        }
        for (botId, list) in patchMessages.upsert {
            next[botId] = list
        }
        messages = next
    }

    var rooms = base.rooms
    if let patchRooms = patch.rooms {
        let removed = Set(patchRooms.remove)
        var upsertById: [String: SyncedRoomPatch] = [:]
        for delta in patchRooms.upsert {
            upsertById[delta.id] = delta
        }
        var seen = Set<String>()
        var merged: [SyncedRoom] = []
        for room in base.rooms ?? [] {
            if removed.contains(room.id) { continue }
            seen.insert(room.id)
            if let delta = upsertById[room.id] {
                merged.append(delta.applying(to: room))
            } else {
                merged.append(room)
            }
        }
        for delta in patchRooms.upsert where !seen.contains(delta.id) && !removed.contains(delta.id) {
            if let full = delta.fullRoom {
                merged.append(full)
            }
        }
        rooms = merged
    }

    var next = base
    next.version = 1
    next.updatedAtMs = patch.updatedAtMs
    if patch.hasSelectedBotId {
        next.selectedBotId = patch.selectedBotId
    }
    if let groups = patch.groups { next.groups = groups }
    if let bots = patch.bots { next.bots = bots }
    if let accounts = patch.accounts { next.accounts = accounts }
    if let approvals = patch.approvals { next.approvals = approvals }
    next.messages = messages
    next.rooms = rooms
    if let decisions = patch.decisions { next.decisions = decisions }
    return next
}

public enum SnapshotPatchApplyResult: Equatable, Sendable {
    case applied(WorkspaceSnapshot)
    case ignoredDuplicate
    case requiresFullSnapshot
}

/// Tracks the desktop's `(epoch, revision)` so `snapshot_patch` frames apply only when they
/// continue directly from the snapshot in hand; any epoch change or revision gap asks for a full resync.
public struct SnapshotRevisionTracker: Equatable, Sendable {
    public private(set) var epoch: String?
    public private(set) var revision: Int?

    public init(epoch: String? = nil, revision: Int? = nil) {
        self.epoch = epoch
        self.revision = revision
    }

    public mutating func recordFullSnapshot(revision: Int?, epoch: String? = nil) {
        self.revision = revision
        self.epoch = revision == nil ? nil : epoch
    }

    public mutating func reset() {
        epoch = nil
        revision = nil
    }

    public mutating func apply(
        _ patch: WorkspaceSnapshotPatch,
        to base: WorkspaceSnapshot
    ) -> SnapshotPatchApplyResult {
        guard let currentRevision = revision else { return .requiresFullSnapshot }
        guard patch.revision > patch.baseRevision else { return .requiresFullSnapshot }
        if let knownEpoch = epoch {
            if patch.epoch != knownEpoch { return .requiresFullSnapshot }
            if patch.revision <= currentRevision { return .ignoredDuplicate }
        }
        guard patch.baseRevision == currentRevision else { return .requiresFullSnapshot }
        let applied = applySnapshotPatch(base: base, patch: patch)
        epoch = patch.epoch
        revision = patch.revision
        return .applied(applied)
    }
}

public struct DirectHermesCredential: Codable, Identifiable, Equatable, Sendable {
    public var id: String { accountId }
    public let accountId: String
    public var botId: String?
    public var botName: String?
    public var baseUrl: String
    public var apiKey: String?
    public var model: String?
    public var displayName: String?

    public init(
        accountId: String,
        botId: String? = nil,
        botName: String? = nil,
        baseUrl: String,
        apiKey: String? = nil,
        model: String? = nil,
        displayName: String? = nil
    ) {
        self.accountId = accountId
        self.botId = botId
        self.botName = botName
        self.baseUrl = baseUrl
        self.apiKey = apiKey
        self.model = model
        self.displayName = displayName
    }
}

public enum RoomReplyMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case auto
    case manual

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .auto: return String(localized: "Auto Handoff")
        case .manual: return String(localized: "Manual @")
        }
    }
}

public struct CreateRoomRequest: Encodable, Equatable, Sendable {
    public static let minMembers = 2
    public static let maxMembers = 6
    public static let minTurnLimit = 1
    public static let maxTurnLimit = 24
    public static let defaultTurnLimit = 8
    public static let titleMaxChars = 120
    public static let goalMaxChars = 8_000

    public let title: String?
    public let goal: String?
    public let memberIds: [String]
    public let mode: String
    public let turnLimit: Int
    public let clientRequestId: String

    public init(
        title: String? = nil,
        goal: String? = nil,
        memberIds: [String],
        mode: RoomReplyMode = .auto,
        turnLimit: Int = CreateRoomRequest.defaultTurnLimit,
        clientRequestId: String
    ) {
        let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedGoal = goal?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.title = trimmedTitle?.isEmpty == false ? trimmedTitle : nil
        self.goal = trimmedGoal?.isEmpty == false ? trimmedGoal : nil
        self.memberIds = memberIds
        self.mode = mode.rawValue
        self.turnLimit = turnLimit
        self.clientRequestId = clientRequestId
    }
}

public struct RoomCreateRequestTracker: Sendable {
    private struct FormSignature: Hashable, Sendable {
        let title: String
        let goal: String
        let memberIds: [String]
        let mode: RoomReplyMode
        let turnLimit: Int
    }

    private var idsBySignature: [FormSignature: String] = [:]

    public init() {}

    public static func makeClientRequestId() -> String {
        "ios_roomcreate_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
    }

    public mutating func clientRequestId(
        title: String,
        goal: String,
        memberIds: [String],
        mode: RoomReplyMode,
        turnLimit: Int
    ) -> String {
        let signature = FormSignature(
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            goal: goal.trimmingCharacters(in: .whitespacesAndNewlines),
            memberIds: memberIds,
            mode: mode,
            turnLimit: turnLimit
        )
        if let existing = idsBySignature[signature] {
            return existing
        }
        let nextId = Self.makeClientRequestId()
        idsBySignature[signature] = nextId
        return nextId
    }
}

public struct CreateRoomApiResponse: Decodable, Sendable {
    public let ok: Bool
    public let roomId: String?
    public let room: SyncedRoom?
    public let code: String?
    public let message: String?
}

public struct SendConclusionRequest: Encodable, Equatable, Sendable {
    public let messageId: String

    public init(messageId: String) {
        self.messageId = messageId
    }
}

public struct SendConclusionApiResponse: Decodable, Equatable, Sendable {
    public let ok: Bool?
    public let messageId: String?
    public let parentRoomId: String?
    public let code: String?
    public let message: String?

    public init(
        ok: Bool? = nil,
        messageId: String? = nil,
        parentRoomId: String? = nil,
        code: String? = nil,
        message: String? = nil
    ) {
        self.ok = ok
        self.messageId = messageId
        self.parentRoomId = parentRoomId
        self.code = code
        self.message = message
    }
}

public struct DecideDecisionRequest: Encodable, Equatable, Sendable {
    public let optionId: String
    public let clientRequestId: String
    /// Write-only secret value for DS Bot `request_secret`; never stored on device.
    public let secretValue: String?
    public let secretScope: String?

    public init(
        optionId: String,
        clientRequestId: String,
        secretValue: String? = nil,
        secretScope: String? = nil
    ) {
        self.optionId = optionId
        self.clientRequestId = clientRequestId
        self.secretValue = secretValue
        self.secretScope = secretScope
    }
}

public struct DecideDecisionApiResponse: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let decisionId: String?
    public let optionId: String?
    public let status: String?
    public let alreadyResolved: Bool?
    public let code: String?
    public let message: String?
}

/// Reuses one idempotency key across retries of the same `[decisionId, optionId]` tap.
public struct DecisionRequestTracker: Sendable {
    private var idsByTarget: [String: String] = [:]

    public init() {}

    public static func makeClientRequestId() -> String {
        "ios_decide_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
    }

    public mutating func clientRequestId(decisionId: String, optionId: String) -> String {
        let key = "\(decisionId)\u{1F}\(optionId)"
        if let existing = idsByTarget[key] { return existing }
        let next = Self.makeClientRequestId()
        idsByTarget[key] = next
        return next
    }

    public mutating func clear(decisionId: String) {
        idsByTarget = idsByTarget.filter { !$0.key.hasPrefix("\(decisionId)\u{1F}") }
    }
}

public struct PairedDesktopInfo: Codable, Equatable, Sendable {
    public var deviceId: String
    public var deviceToken: String
    public var hostName: String
    public var activeHost: String
    public var candidateHosts: [String]
    public var port: Int
    public var fingerprint: String
    public var pairedAtMs: Double
    public var serverCapabilities: [String]?

    public init(
        deviceId: String,
        deviceToken: String,
        hostName: String,
        activeHost: String,
        candidateHosts: [String],
        port: Int,
        fingerprint: String,
        pairedAtMs: Double,
        serverCapabilities: [String]? = nil
    ) {
        self.deviceId = deviceId
        self.deviceToken = deviceToken
        self.hostName = hostName
        self.activeHost = activeHost
        self.candidateHosts = candidateHosts
        self.port = port
        self.fingerprint = fingerprint
        self.pairedAtMs = pairedAtMs
        self.serverCapabilities = serverCapabilities
    }
}

public struct PairingPayload: Equatable, Sendable {
    public let version: Int
    public let hosts: [String]
    public let port: Int
    public let token: String
    public let key: String
    public let name: String
    public let fp: String

    public static func parse(_ raw: String) -> PairingPayload? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "botark",
              components.host?.lowercased() == "pair" else {
            return nil
        }
        var map: [String: String] = [:]
        for item in components.queryItems ?? [] {
            if let value = item.value {
                map[item.name] = value
            }
        }
        let hosts = (map["hosts"] ?? "")
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !hosts.isEmpty,
              let port = Int(map["port"] ?? ""),
              port > 0, port <= 65535,
              let token = map["token"], !token.isEmpty,
              let key = map["key"], !key.isEmpty else {
            return nil
        }
        let version = Int(map["v"] ?? "1") ?? 1
        let name = (map["name"]?.isEmpty == false ? map["name"]! : "BotArk Desktop")
        let fp = map["fp"] ?? ""
        return PairingPayload(
            version: version,
            hosts: hosts,
            port: port,
            token: token,
            key: key,
            name: name,
            fp: fp
        )
    }
}

public struct PairApiResponse: Codable, Sendable {
    public let ok: Bool
    public let message: String?
    public let deviceId: String?
    public let deviceToken: String?
    public let hostName: String?
    public let fp: String?
    public let snapshot: WorkspaceSnapshot?
    public let directCredentialsEnc: String?
    public let capabilities: [String]?
}

public struct OfflineSyncOuterBundle: Codable, Sendable {
    public let format: String
    public let cipher: String
    public let hostName: String?
    public let fingerprint: String?
    public let exportedAtMs: Double?
    public let payload: String
}

public struct OfflineSyncInnerPayload: Codable, Sendable {
    public let version: Int
    public let exportedAtMs: Double
    public let hostName: String
    public let snapshot: WorkspaceSnapshot
    public let directCredentials: [DirectHermesCredential]?
}

public struct MobileWsEnvelope: Codable, Sendable {
    public let type: String
    public let snapshot: WorkspaceSnapshot?
    public let snapshotRevision: Int?
    public let snapshotEpoch: String?
    public let patch: WorkspaceSnapshotPatch?
    public let botId: String?
    public let accountId: String?
    public let messageId: String?
    public let text: String?
    public let tools: [SyncedToolCall]?
    public let media: [SyncedMediaPart]?
    public let message: SyncedMessage?
    public let isTyping: Bool?
    public let status: ConnectionStatus?
    public let detail: String?
    public let pending: [SyncedApproval]?
    public let decisions: [SyncedDecision]?
    public let capabilities: [String]?
}
