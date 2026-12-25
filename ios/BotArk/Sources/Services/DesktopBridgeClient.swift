import Foundation
import OSLog
import UIKit

public struct WebSocketDisconnectDiagnostic: Equatable, Sendable {
    public let closeCode: Int
    public let errorDomain: String?
    public let errorCode: Int?
    public let summary: String

    public init(closeCode: Int, errorDomain: String?, errorCode: Int?, summary: String) {
        self.closeCode = closeCode
        self.errorDomain = errorDomain
        self.errorCode = errorCode
        self.summary = summary
    }

    /// Builds a surface-safe diagnostic from WS close state + error without exposing
    /// `NSError.userInfo` URLs (which contain the bearer token and LAN IP) or paths.
    public static func describe(
        closeCode: URLSessionWebSocketTask.CloseCode,
        closeReason: Data?,
        error: Error?
    ) -> WebSocketDisconnectDiagnostic {
        let rawClose = closeCode.rawValue
        let nsError = error as NSError?
        let domain = nsError?.domain
        let code = nsError?.code
        var parts: [String] = ["close=\(rawClose)\(Self.closeCodeLabel(rawClose))"]
        if let domain, let code {
            parts.append("\(domain) code=\(code)")
        }
        if let detail = Self.safeErrorDetail(domain: domain, code: code, closeReason: closeReason) {
            parts.append(detail)
        }
        return WebSocketDisconnectDiagnostic(
            closeCode: rawClose,
            errorDomain: domain,
            errorCode: code,
            summary: parts.joined(separator: " · ")
        )
    }

    private static func closeCodeLabel(_ code: Int) -> String {
        switch code {
        case 1000: return " (normal)"
        case 1001: return " (going away)"
        case 1002: return " (protocol error)"
        case 1006: return " (abnormal)"
        case 1007: return " (invalid payload)"
        case 1008: return " (policy violation)"
        case 1009: return " (message too big)"
        case 1011: return " (server error)"
        case 1012: return " (service restart)"
        case 1013: return " (try again later)"
        case 4001: return " (revoked)"
        default: return ""
        }
    }

    private static func safeErrorDetail(domain: String?, code: Int?, closeReason: Data?) -> String? {
        if let closeReason, let reason = String(data: closeReason, encoding: .utf8),
           reason == "Revoked" || reason == "client_disconnect" {
            return reason
        }
        if domain == NSPOSIXErrorDomain, let code {
            return String(cString: strerror(Int32(code)))
        }
        if domain == NSURLErrorDomain, let code {
            let urlError = URLError.Code(rawValue: code)
            switch urlError {
            case .timedOut: return "Request timed out"
            case .cannotConnectToHost: return "Cannot connect to host"
            case .cannotFindHost: return "Cannot find host"
            case .networkConnectionLost: return "Network connection lost"
            case .notConnectedToInternet: return "Not connected to internet"
            case .badServerResponse: return "Bad server response"
            case .cancelled: return "Cancelled"
            default: return "URL error \(code)"
            }
        }
        return nil
    }
}

/// Forwards handshake / close delegate callbacks to the owning `DesktopBridgeClient` actor.
final class DesktopBridgeWebSocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    var onOpen: (@Sendable (URLSessionWebSocketTask) -> Void)?
    var onClose: (@Sendable (URLSessionWebSocketTask, URLSessionWebSocketTask.CloseCode, Data?) -> Void)?

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        onOpen?(webSocketTask)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        onClose?(webSocketTask, closeCode, reason)
    }
}

public enum DesktopBridgeError: LocalizedError {
    case noReachableHost([String])
    case invalidResponse(String)
    case unauthorized
    case serverError(String)

    public var errorDescription: String? {
        switch self {
        case .noReachableHost(let hosts):
            return String.localizedStringWithFormat(String(localized: "Could not reach the desktop (tried %@). Check that both devices share a network or Tailscale and that Mobile Sync is on."), hosts.joined(separator: ", "))
        case .invalidResponse(let msg):
            return String.localizedStringWithFormat(String(localized: "The desktop returned invalid data: %@"), msg)
        case .unauthorized:
            return String(localized: "This device is no longer authorized. Scan a new pairing code to reconnect.")
        case .serverError(let msg):
            return msg
        }
    }
}

/// Authoritative HTTP `/api/mobile/v1/snapshot` payload. Desktops advertising patch support
/// include `snapshotRevision` (and optionally `snapshotEpoch`) so `snapshot_patch` tracking can
/// resume immediately after an HTTP resync; older desktops omit both.
public struct DesktopSnapshotState: Sendable {
    public let snapshot: WorkspaceSnapshot
    public let capabilities: [String]
    public let snapshotRevision: Int?
    public let snapshotEpoch: String?

    public init(
        snapshot: WorkspaceSnapshot,
        capabilities: [String] = [],
        snapshotRevision: Int? = nil,
        snapshotEpoch: String? = nil
    ) {
        self.snapshot = snapshot
        self.capabilities = capabilities
        self.snapshotRevision = snapshotRevision
        self.snapshotEpoch = snapshotEpoch
    }
}

public actor DesktopBridgeClient {
    /// Sync capabilities advertised to the desktop via the `caps` query param and WS `hello`.
    /// `orca-platform-v1`: this build can decode platformId "orca" bots,
    /// accounts, and room members, so the desktop may include them in
    /// snapshots. Builds without the capability must never receive them
    /// (their closed PlatformId enum would fail snapshot decoding).
    /// `room-create-v1`: this build can create collaboration rooms on a desktop
    /// that echoes the same capability back in `/pair`, `/snapshot`, and WS snapshots.
    /// `decisions-v1`: this build renders unified Decision Inbox quick replies when
    /// the desktop echoes `decisions-v1`; older desktops omit it and get the legacy UI.
    /// `secret-input-v1`: this build renders masked write-only DS Bot secret inputs.
    /// `extended-platforms-v1`: this build decodes qwen, doubao, today, gemini, and gemini-web.
    /// `room-memory-v1`: this build renders room memory, prompt budget, branch origin, and references.
    /// `snapshot-patch-v1`: this build applies versioned `snapshot_patch` frames with full-snapshot fallback.
    /// `live-runs-v1`: this build renders the Live Runs overview and can stop runs via `/live-runs/:runId/stop`.
    public static let orcaPlatformCapability = "orca-platform-v1"
    public static let roomCreateCapability = "room-create-v1"
    public static let decisionsCapability = "decisions-v1"
    public static let secretInputCapability = "secret-input-v1"
    public static let extendedPlatformsCapability = "extended-platforms-v1"
    public static let roomMemoryCapability = "room-memory-v1"
    public static let snapshotPatchCapability = "snapshot-patch-v1"
    public static let liveRunsCapability = "live-runs-v1"

    public static let syncCapabilityList: [String] = [
        orcaPlatformCapability,
        roomCreateCapability,
        decisionsCapability,
        secretInputCapability,
        extendedPlatformsCapability,
        roomMemoryCapability,
        snapshotPatchCapability,
        liveRunsCapability
    ]

    static let syncCapabilities = syncCapabilityList.joined(separator: ",")

    /// Capability announcement sent once the live WebSocket handshake completes.
    static func makeHelloFrame() -> String {
        let payload: [String: Any] = ["type": "hello", "capabilities": syncCapabilityList]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else {
            return #"{"type":"hello"}"#
        }
        return text
    }

    /// Well above the desktop's largest inline-media snapshot frame (`MAX_WS_BUFFERED_BYTES` is 16 MiB,
    /// and an 8 MiB inline video base64-encodes to ~10.7 MiB). Apple's 1 MiB default kills large snapshots with EMSGSIZE.
    public static let maxWebSocketMessageSize = 64 * 1024 * 1024
    /// Aligned with the desktop heartbeat (`HEARTBEAT_INTERVAL_MS = 15_000` from #210).
    public static let webSocketPingInterval: TimeInterval = 15
    /// Steady-state silence ceiling after the first inbound frame; matches #210's 90s server heartbeat grace.
    public static let webSocketLivenessTimeout: TimeInterval = 90
    /// Generous window for the handshake + initial full snapshot so multi-MiB transfers on slow
    /// Tailscale/VPN links (<2–3 Mbps) never false-trip while bytes are still arriving.
    public static let webSocketInitialFrameTimeout: TimeInterval = 120

    private static let logger = Logger(subsystem: "com.qybaihe.botark.ios", category: "DesktopBridge")

    static func makeHttpSessionConfiguration() -> URLSessionConfiguration {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 12
        cfg.timeoutIntervalForResource = 60
        cfg.waitsForConnectivity = false
        return cfg
    }

    static func makeWebSocketSessionConfiguration() -> URLSessionConfiguration {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 15
        // Long-lived sockets must not inherit the 60s HTTP resource timeout; default is 7 days.
        cfg.timeoutIntervalForResource = 7 * 24 * 60 * 60
        cfg.waitsForConnectivity = false
        return cfg
    }

    private let session: URLSession
    private let wsSession: URLSession
    private let wsDelegate: DesktopBridgeWebSocketDelegate
    private let pingInterval: TimeInterval
    private let livenessTimeout: TimeInterval
    private let initialFrameTimeout: TimeInterval
    private let pingSender: @Sendable (URLSessionWebSocketTask) async throws -> Void
    private var wsTask: URLSessionWebSocketTask?
    private var wsGeneration: UInt64 = 0
    private var lastActivityAt = Date()
    private var receivedAnyFrame = false
    private var didNotifyOpen = false
    private var lastCloseDiagnostic: (code: URLSessionWebSocketTask.CloseCode, reason: Data?)?
    private var closeWaiters: [CheckedContinuation<Void, Never>] = []
    private var isWaitingForClose = false
    private var receiveTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?

    public convenience init() {
        let delegate = DesktopBridgeWebSocketDelegate()
        self.init(
            session: URLSession(configuration: Self.makeHttpSessionConfiguration()),
            wsSession: URLSession(
                configuration: Self.makeWebSocketSessionConfiguration(),
                delegate: delegate,
                delegateQueue: nil
            ),
            wsDelegate: delegate
        )
    }

    internal init(
        session: URLSession,
        wsSession: URLSession,
        wsDelegate: DesktopBridgeWebSocketDelegate = DesktopBridgeWebSocketDelegate(),
        pingInterval: TimeInterval = DesktopBridgeClient.webSocketPingInterval,
        livenessTimeout: TimeInterval = DesktopBridgeClient.webSocketLivenessTimeout,
        initialFrameTimeout: TimeInterval = DesktopBridgeClient.webSocketInitialFrameTimeout,
        pingSender: (@Sendable (URLSessionWebSocketTask) async throws -> Void)? = nil
    ) {
        self.session = session
        self.wsSession = wsSession
        self.wsDelegate = wsDelegate
        self.pingInterval = pingInterval
        self.livenessTimeout = livenessTimeout
        self.initialFrameTimeout = initialFrameTimeout
        self.pingSender = pingSender ?? { try await $0.send(.string("{\"type\":\"ping\"}")) }
    }

    internal var usesDedicatedWebSocketSession: Bool {
        session !== wsSession
    }

    internal func makeWebSocketTask(url: URL) -> URLSessionWebSocketTask {
        let task = wsSession.webSocketTask(with: url)
        task.maximumMessageSize = Self.maxWebSocketMessageSize
        return task
    }

    /// Probes all advertised LAN / Tailscale IP candidates in parallel and returns the fastest responsive host.
    public func probeBestHost(hosts: [String], port: Int) async -> String? {
        await withTaskGroup(of: String?.self) { group in
            for host in hosts {
                group.addTask { [session] in
                    guard let url = URL(string: "http://\(host):\(port)/api/mobile/v1/ping") else { return nil }
                    var req = URLRequest(url: url)
                    req.timeoutInterval = 3.0
                    do {
                        let (data, resp) = try await session.data(for: req)
                        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return nil }
                        if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                           obj["ok"] as? Bool == true {
                            return host
                        }
                        return nil
                    } catch {
                        return nil
                    }
                }
            }
            for await result in group {
                if let winner = result {
                    group.cancelAll()
                    return winner
                }
            }
            return nil
        }
    }

    /// Performs single-use QR pairing handshake and returns PairedDesktopInfo + initial snapshot + optional decrypted Hermes credentials.
    public func pair(
        payload: PairingPayload
    ) async throws -> (PairedDesktopInfo, WorkspaceSnapshot, [DirectHermesCredential]) {
        guard let activeHost = await probeBestHost(hosts: payload.hosts, port: payload.port) else {
            throw DesktopBridgeError.noReachableHost(payload.hosts)
        }
        guard let url = URL(string: "http://\(activeHost):\(payload.port)/api/mobile/v1/pair?caps=\(Self.syncCapabilities)") else {
            throw DesktopBridgeError.invalidResponse("Bad pair URL")
        }

        let (deviceName, deviceModel) = await MainActor.run {
            (UIDevice.current.name, UIDevice.current.model)
        }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "pairToken": payload.token,
            "deviceName": deviceName,
            "deviceModel": deviceModel
        ])

        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw DesktopBridgeError.invalidResponse("No HTTP status")
        }
        let decoded = try JSONDecoder().decode(PairApiResponse.self, from: data)
        guard http.statusCode == 200, decoded.ok,
              let deviceId = decoded.deviceId,
              let deviceToken = decoded.deviceToken else {
            throw DesktopBridgeError.serverError(decoded.message ?? String.localizedStringWithFormat(String(localized: "Pairing failed (HTTP %lld)"), http.statusCode))
        }

        var directCreds: [DirectHermesCredential] = []
        if let enc = decoded.directCredentialsEnc, !enc.isEmpty {
            if let plain = try? SyncCrypto.decryptAesGcmCombined(enc, keyBase64Url: payload.key),
               let parsed = try? JSONDecoder().decode([DirectHermesCredential].self, from: plain) {
                directCreds = parsed
            }
        }

        let info = PairedDesktopInfo(
            deviceId: deviceId,
            deviceToken: deviceToken,
            hostName: decoded.hostName ?? payload.name,
            activeHost: activeHost,
            candidateHosts: payload.hosts,
            port: payload.port,
            fingerprint: decoded.fp ?? payload.fp,
            pairedAtMs: Date().timeIntervalSince1970 * 1000,
            serverCapabilities: decoded.capabilities
        )
        return (info, decoded.snapshot ?? .empty, directCreds)
    }

    public func fetchSnapshot(desktop: PairedDesktopInfo) async throws -> WorkspaceSnapshot {
        try await fetchSnapshotState(desktop: desktop).snapshot
    }

    public func fetchSnapshotState(
        desktop: PairedDesktopInfo
    ) async throws -> DesktopSnapshotState {
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/snapshot?caps=\(Self.syncCapabilities)") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw DesktopBridgeError.invalidResponse("No HTTP status")
        }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        guard http.statusCode == 200 else {
            throw DesktopBridgeError.serverError(String.localizedStringWithFormat(String(localized: "Snapshot sync failed (HTTP %lld)"), http.statusCode))
        }
        let decoded = try JSONDecoder().decode(Wrapper.self, from: data)
        return DesktopSnapshotState(
            snapshot: decoded.snapshot,
            capabilities: decoded.capabilities ?? [],
            snapshotRevision: decoded.snapshotRevision,
            snapshotEpoch: decoded.snapshotEpoch
        )
    }

    struct Wrapper: Decodable {
        let ok: Bool
        let snapshot: WorkspaceSnapshot
        let capabilities: [String]?
        let snapshotRevision: Int?
        let snapshotEpoch: String?
    }

    public func sendMessage(
        desktop: PairedDesktopInfo,
        botId: String,
        text: String,
        clientMessageId: String,
        attachments: [MobileOutboundAttachment] = []
    ) async throws -> String? {
        let pathSegment = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#%"))
        let encodedBot = botId.addingPercentEncoding(withAllowedCharacters: pathSegment) ?? botId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/bots/\(encodedBot)/send") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        struct SendPayload: Encodable {
            let text: String
            let clientMessageId: String
            let attachments: [MobileOutboundAttachment]?
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(
            SendPayload(
                text: text,
                clientMessageId: clientMessageId,
                attachments: attachments.isEmpty ? nil : attachments
            )
        )
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw DesktopBridgeError.invalidResponse("No status") }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        struct SendResponse: Decodable { let messageId: String?; let message: String? }
        let payload = try? JSONDecoder().decode(SendResponse.self, from: data)
        guard http.statusCode == 200 else {
            throw DesktopBridgeError.serverError(payload?.message ?? String.localizedStringWithFormat(String(localized: "Sending failed (HTTP %lld)"), http.statusCode))
        }
        return payload?.messageId
    }

    public func stopGeneration(desktop: PairedDesktopInfo, botId: String) async {
        let encodedBot = botId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? botId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/bots/\(encodedBot)/stop") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        _ = try? await session.data(for: req)
    }

    public func startNewSession(desktop: PairedDesktopInfo, botId: String) async {
        let encodedBot = botId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? botId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/bots/\(encodedBot)/new-session") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        _ = try? await session.data(for: req)
    }

    public func sendRoomMessage(
        desktop: PairedDesktopInfo,
        roomId: String,
        text: String,
        clientMessageId: String
    ) async throws -> String? {
        let pathSegment = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#%"))
        let encodedRoom = roomId.addingPercentEncoding(withAllowedCharacters: pathSegment) ?? roomId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/rooms/\(encodedRoom)/send") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        struct SendPayload: Encodable {
            let text: String
            let clientMessageId: String
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(SendPayload(text: text, clientMessageId: clientMessageId))
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw DesktopBridgeError.invalidResponse("No status") }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        struct SendResponse: Decodable { let messageId: String?; let message: String? }
        let payload = try? JSONDecoder().decode(SendResponse.self, from: data)
        guard http.statusCode == 200 else {
            throw DesktopBridgeError.serverError(payload?.message ?? String.localizedStringWithFormat(String(localized: "Sending failed (HTTP %lld)"), http.statusCode))
        }
        return payload?.messageId
    }

    /// Advertises `syncCapabilities` so the 201 create-room echo keeps extended-platform member
    /// `platformId`s and room memory / prompt budget instead of stripping them until the next snapshot.
    static func makeCreateRoomRequest(
        desktop: PairedDesktopInfo,
        request requestBody: CreateRoomRequest
    ) throws -> URLRequest {
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/rooms?caps=\(Self.syncCapabilities)") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(requestBody)
        return req
    }

    public func createRoom(
        desktop: PairedDesktopInfo,
        request requestBody: CreateRoomRequest
    ) async throws -> CreateRoomApiResponse {
        let req = try Self.makeCreateRoomRequest(desktop: desktop, request: requestBody)
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw DesktopBridgeError.invalidResponse("No status") }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        let payload = try? JSONDecoder().decode(CreateRoomApiResponse.self, from: data)
        guard (200..<300).contains(http.statusCode),
              let payload, payload.ok,
              let roomId = payload.roomId, !roomId.isEmpty else {
            throw DesktopBridgeError.serverError(
                payload?.message ?? String.localizedStringWithFormat(String(localized: "Creating room failed (HTTP %lld)"), http.statusCode)
            )
        }
        return payload
    }

    public func stopRoom(desktop: PairedDesktopInfo, roomId: String) async {
        let encodedRoom = roomId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? roomId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/rooms/\(encodedRoom)/stop") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        _ = try? await session.data(for: req)
    }

    static func makeSendConclusionRequest(
        desktop: PairedDesktopInfo,
        roomId: String,
        messageId: String
    ) throws -> URLRequest {
        let pathSegment = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#%"))
        let encodedRoom = roomId.addingPercentEncoding(withAllowedCharacters: pathSegment) ?? roomId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/rooms/\(encodedRoom)/send-conclusion") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(SendConclusionRequest(messageId: messageId))
        return req
    }

    public func sendConclusionToParent(
        desktop: PairedDesktopInfo,
        roomId: String,
        messageId: String
    ) async throws -> SendConclusionApiResponse {
        let req = try Self.makeSendConclusionRequest(desktop: desktop, roomId: roomId, messageId: messageId)
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw DesktopBridgeError.invalidResponse("No status") }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        let payload = try? JSONDecoder().decode(SendConclusionApiResponse.self, from: data)
        guard (200..<300).contains(http.statusCode), payload?.ok != false else {
            throw DesktopBridgeError.serverError(
                payload?.message ?? String.localizedStringWithFormat(String(localized: "Sending conclusion failed (HTTP %lld)"), http.statusCode)
            )
        }
        return payload ?? SendConclusionApiResponse(ok: true)
    }

    public func decideApproval(
        desktop: PairedDesktopInfo,
        accountId: String,
        platformId: PlatformId,
        approvalId: String,
        decision: String
    ) async throws {
        let a = accountId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? accountId
        let p = approvalId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? approvalId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/approvals/\(a)/\(p)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "platformId": platformId.rawValue,
            "decision": decision
        ])
        let (_, resp) = try await session.data(for: req)
        if let http = resp as? HTTPURLResponse, http.statusCode == 401 {
            throw DesktopBridgeError.unauthorized
        }
    }

    public func decideDecision(
        desktop: PairedDesktopInfo,
        decisionId: String,
        optionId: String,
        clientRequestId: String,
        secretValue: String? = nil,
        secretScope: String? = nil
    ) async throws -> DecideDecisionApiResponse {
        let pathSegment = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#%"))
        let encodedId = decisionId.addingPercentEncoding(withAllowedCharacters: pathSegment) ?? decisionId
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/decisions/\(encodedId)/decide") else {
            throw DesktopBridgeError.invalidResponse("Invalid decision URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(
            DecideDecisionRequest(
                optionId: optionId,
                clientRequestId: clientRequestId,
                secretValue: secretValue,
                secretScope: secretScope
            )
        )
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw DesktopBridgeError.invalidResponse("No HTTP status")
        }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        let payload = try? JSONDecoder().decode(DecideDecisionApiResponse.self, from: data)
        guard (200..<300).contains(http.statusCode), let payload, payload.ok else {
            throw DesktopBridgeError.serverError(
                payload?.message ?? String.localizedStringWithFormat(String(localized: "Decision failed (HTTP %lld)"), http.statusCode)
            )
        }
        return payload
    }

    private static func encodePathSegment(_ raw: String) -> String {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#%"))
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }

    /// `POST /api/mobile/v1/live-runs/:runId/stop` with Bearer auth and an empty body.
    static func makeStopLiveRunRequest(desktop: PairedDesktopInfo, runId: String) throws -> URLRequest {
        let encodedRun = encodePathSegment(runId)
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/live-runs/\(encodedRun)/stop") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        return req
    }

    public func stopLiveRun(desktop: PairedDesktopInfo, runId: String) async throws -> StopLiveRunApiResponse {
        let req = try Self.makeStopLiveRunRequest(desktop: desktop, runId: runId)
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw DesktopBridgeError.invalidResponse("No status") }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        let payload = try? JSONDecoder().decode(StopLiveRunApiResponse.self, from: data)
        if http.statusCode == 404, payload?.isRunNotFound == true, let payload {
            return payload
        }
        guard http.statusCode == 200, let payload, payload.ok else {
            throw DesktopBridgeError.serverError(
                payload?.message ?? String.localizedStringWithFormat(String(localized: "Stopping run failed (HTTP %lld)"), http.statusCode)
            )
        }
        return payload
    }

    /// `GET /api/mobile/v1/prompt-templates` with Bearer auth.
    static func makeFetchPromptTemplatesRequest(desktop: PairedDesktopInfo) throws -> URLRequest {
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/prompt-templates") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        return req
    }

    public func fetchPromptTemplates(desktop: PairedDesktopInfo) async throws -> [SyncedPromptTemplate] {
        let req = try Self.makeFetchPromptTemplatesRequest(desktop: desktop)
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw DesktopBridgeError.invalidResponse("No status") }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        let payload = try? JSONDecoder().decode(PromptTemplatesApiResponse.self, from: data)
        guard http.statusCode == 200, let payload, payload.ok else {
            throw DesktopBridgeError.serverError(
                payload?.message ?? String.localizedStringWithFormat(String(localized: "Loading prompt templates failed (HTTP %lld)"), http.statusCode)
            )
        }
        return payload.templates ?? []
    }

    /// Advertises `syncCapabilities` so the desktop's per-request `allowedPlatforms` includes Orca and
    /// extended platforms (qwen, doubao, today, gemini, gemini-web) instead of failing closed with 404.
    private static func makeExportRequest(
        desktop: PairedDesktopInfo,
        collection: String,
        id: String,
        format: TranscriptExportFormat
    ) throws -> URLRequest {
        let encodedId = encodePathSegment(id)
        guard let url = URL(string: "http://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/\(collection)/\(encodedId)/export?format=\(format.rawValue)&caps=\(Self.syncCapabilities)") else {
            throw DesktopBridgeError.invalidResponse("Invalid URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("Bearer \(desktop.deviceToken)", forHTTPHeaderField: "Authorization")
        return req
    }

    /// `GET /api/mobile/v1/bots/:botId/export?format=md|json&caps=...` with Bearer auth.
    static func makeExportBotRequest(
        desktop: PairedDesktopInfo,
        botId: String,
        format: TranscriptExportFormat
    ) throws -> URLRequest {
        try makeExportRequest(desktop: desktop, collection: "bots", id: botId, format: format)
    }

    /// `GET /api/mobile/v1/rooms/:roomId/export?format=md|json&caps=...` with Bearer auth.
    static func makeExportRoomRequest(
        desktop: PairedDesktopInfo,
        roomId: String,
        format: TranscriptExportFormat
    ) throws -> URLRequest {
        try makeExportRequest(desktop: desktop, collection: "rooms", id: roomId, format: format)
    }

    private func performExport(_ req: URLRequest) async throws -> TranscriptExportResult {
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw DesktopBridgeError.invalidResponse("No status") }
        if http.statusCode == 401 { throw DesktopBridgeError.unauthorized }
        struct ExportErrorResponse: Decodable { let message: String? }
        guard http.statusCode == 200 else {
            let payload = try? JSONDecoder().decode(ExportErrorResponse.self, from: data)
            throw DesktopBridgeError.serverError(
                payload?.message ?? String.localizedStringWithFormat(String(localized: "Export failed (HTTP %lld)"), http.statusCode)
            )
        }
        let result = try JSONDecoder().decode(TranscriptExportResult.self, from: data)
        guard result.ok else {
            throw DesktopBridgeError.serverError(String.localizedStringWithFormat(String(localized: "Export failed (HTTP %lld)"), http.statusCode))
        }
        return result
    }

    public func exportBot(
        desktop: PairedDesktopInfo,
        botId: String,
        format: TranscriptExportFormat
    ) async throws -> TranscriptExportResult {
        try await performExport(try Self.makeExportBotRequest(desktop: desktop, botId: botId, format: format))
    }

    public func exportRoom(
        desktop: PairedDesktopInfo,
        roomId: String,
        format: TranscriptExportFormat
    ) async throws -> TranscriptExportResult {
        try await performExport(try Self.makeExportRoomRequest(desktop: desktop, roomId: roomId, format: format))
    }

    /// Opens an authenticated live WebSocket stream to BotArk Desktop.
    /// `onOpen` fires once the HTTP 101 WebSocket handshake completes.
    /// `onEvent` receives every decoded envelope (including `pong` keepalives).
    /// `onDisconnect` receives a redacted diagnostic when the stream terminates.
    public func connectWebSocket(
        desktop: PairedDesktopInfo,
        onOpen: (@Sendable () -> Void)? = nil,
        onEvent: @escaping @Sendable (MobileWsEnvelope) -> Void,
        onDisconnect: @escaping @Sendable (WebSocketDisconnectDiagnostic) -> Void
    ) {
        disconnectWebSocket()
        guard let tokenParam = desktop.deviceToken.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "ws://\(desktop.activeHost):\(desktop.port)/api/mobile/v1/ws?token=\(tokenParam)&caps=\(Self.syncCapabilities)") else {
            onDisconnect(WebSocketDisconnectDiagnostic(
                closeCode: URLSessionWebSocketTask.CloseCode.invalid.rawValue,
                errorDomain: nil,
                errorCode: nil,
                summary: "close=0 · Invalid WebSocket URL"
            ))
            return
        }

        wsGeneration &+= 1
        let generation = wsGeneration
        let task = makeWebSocketTask(url: url)
        self.wsTask = task
        self.lastActivityAt = Date()
        self.receivedAnyFrame = false
        self.didNotifyOpen = false
        self.lastCloseDiagnostic = nil

        wsDelegate.onOpen = { [weak self] openedTask in
            Task {
                await self?.handleWebSocketOpen(openedTask, generation: generation, onOpen: onOpen)
            }
        }
        wsDelegate.onClose = { [weak self] closedTask, closeCode, reason in
            Task {
                await self?.recordWebSocketClose(closedTask, generation: generation, closeCode: closeCode, reason: reason)
            }
        }
        task.resume()

        self.receiveTask = Task { [weak self] in
            let decoder = JSONDecoder()
            while !Task.isCancelled {
                do {
                    let msg = try await task.receive()
                    let rawData: Data?
                    switch msg {
                    case .string(let s): rawData = Data(s.utf8)
                    case .data(let d): rawData = d
                    @unknown default: rawData = nil
                    }
                    guard let self, await self.isCurrentWebSocket(task, generation: generation) else { break }
                    await self.noteWebSocketActivity()
                    if let rawData {
                        do {
                            let env = try decoder.decode(MobileWsEnvelope.self, from: rawData)
                            onEvent(env)
                        } catch {
                            Self.logger.warning("WebSocket frame decode failed (\(rawData.count, privacy: .public) bytes, \((error as NSError).code, privacy: .public))")
                        }
                    }
                } catch {
                    if !Task.isCancelled,
                       let self,
                       await self.isCurrentWebSocket(task, generation: generation) {
                        let diagnostic = await self.finishWebSocket(task, generation: generation, error: error)
                        if let diagnostic {
                            Self.logger.warning("WebSocket disconnected: \(diagnostic.summary, privacy: .public)")
                            onDisconnect(diagnostic)
                        }
                    }
                    break
                }
            }
        }

        let pingEvery = self.pingInterval
        let livenessLimit = self.livenessTimeout
        let initialLimit = self.initialFrameTimeout
        let sendPing = self.pingSender
        self.pingTask = Task { [weak self] in
            while !Task.isCancelled {
                let nanos = UInt64(max(0.05, pingEvery) * 1_000_000_000)
                try? await Task.sleep(nanoseconds: nanos)
                guard !Task.isCancelled, let self,
                      await self.isCurrentWebSocket(task, generation: generation) else { break }
                if await self.hasWebSocketTimedOut(livenessLimit: livenessLimit, initialFrameLimit: initialLimit) {
                    let diagnostic = await self.failWebSocket(
                        task,
                        generation: generation,
                        error: NSError(domain: NSURLErrorDomain, code: URLError.timedOut.rawValue)
                    )
                    if let diagnostic {
                        Self.logger.warning("WebSocket liveness timeout: \(diagnostic.summary, privacy: .public)")
                        onDisconnect(diagnostic)
                    }
                    break
                }
                // Do not write before the HTTP 101 handshake completes.
                guard await self.isWebSocketOpenForPing() else { continue }
                do {
                    try await sendPing(task)
                } catch {
                    // A failed keepalive write means the transport is broken even if receive()
                    // has not thrown yet; tear down once so reconnect/backoff proceeds.
                    if !Task.isCancelled,
                       await self.isCurrentWebSocket(task, generation: generation) {
                        let diagnostic = await self.failWebSocket(task, generation: generation, error: error)
                        if let diagnostic {
                            Self.logger.warning("WebSocket ping failed: \(diagnostic.summary, privacy: .public)")
                            onDisconnect(diagnostic)
                        }
                    }
                    break
                }
            }
        }
    }

    public func disconnectWebSocket() {
        wsGeneration &+= 1
        wsDelegate.onOpen = nil
        wsDelegate.onClose = nil
        receiveTask?.cancel()
        receiveTask = nil
        pingTask?.cancel()
        pingTask = nil
        wsTask?.cancel(with: .normalClosure, reason: nil)
        wsTask = nil
        lastCloseDiagnostic = nil
        resumeAllCloseWaiters()
    }

    private func isCurrentWebSocket(_ task: URLSessionWebSocketTask, generation: UInt64) -> Bool {
        wsTask === task && wsGeneration == generation
    }

    private func noteWebSocketActivity() {
        lastActivityAt = Date()
        receivedAnyFrame = true
    }

    private func isWebSocketOpenForPing() -> Bool {
        didNotifyOpen
    }

    private func hasWebSocketTimedOut(livenessLimit: TimeInterval, initialFrameLimit: TimeInterval) -> Bool {
        let limit = receivedAnyFrame ? livenessLimit : max(livenessLimit, initialFrameLimit)
        return Date().timeIntervalSince(lastActivityAt) > limit
    }

    private func handleWebSocketOpen(
        _ task: URLSessionWebSocketTask,
        generation: UInt64,
        onOpen: (@Sendable () -> Void)?
    ) {
        guard isCurrentWebSocket(task, generation: generation), !didNotifyOpen else { return }
        didNotifyOpen = true
        lastActivityAt = Date()
        let hello = Self.makeHelloFrame()
        Task { try? await task.send(.string(hello)) }
        onOpen?()
    }

    private func recordWebSocketClose(
        _ task: URLSessionWebSocketTask,
        generation: UInt64,
        closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        guard isCurrentWebSocket(task, generation: generation) else { return }
        lastCloseDiagnostic = (closeCode, reason)
        resumeAllCloseWaiters()
    }

    private func finishWebSocket(
        _ task: URLSessionWebSocketTask,
        generation: UInt64,
        error: Error?
    ) async -> WebSocketDisconnectDiagnostic? {
        guard isCurrentWebSocket(task, generation: generation) else { return nil }
        // CFNetwork often throws ENOTCONN from receive() just before delivering
        // didCloseWith; give the delegate a brief single-flight window so the peer's
        // close code/reason is preserved without leaking concurrent waiters.
        if lastCloseDiagnostic == nil && task.closeCode == .invalid {
            if !isWaitingForClose {
                isWaitingForClose = true
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 200_000_000)
                    await self?.resumeAllCloseWaiters()
                }
            }
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                closeWaiters.append(continuation)
                if lastCloseDiagnostic != nil || task.closeCode != .invalid || !isCurrentWebSocket(task, generation: generation) {
                    resumeAllCloseWaiters()
                }
            }
        }
        guard isCurrentWebSocket(task, generation: generation) else { return nil }
        wsGeneration &+= 1
        pingTask?.cancel()
        pingTask = nil
        wsTask = nil
        resumeAllCloseWaiters()
        let code = lastCloseDiagnostic?.code ?? task.closeCode
        let reason = lastCloseDiagnostic?.reason ?? task.closeReason
        return WebSocketDisconnectDiagnostic.describe(closeCode: code, closeReason: reason, error: error)
    }

    private func resumeAllCloseWaiters() {
        isWaitingForClose = false
        let waiters = closeWaiters
        closeWaiters.removeAll()
        for waiter in waiters {
            waiter.resume()
        }
    }

    private func failWebSocket(
        _ task: URLSessionWebSocketTask,
        generation: UInt64,
        error: Error
    ) async -> WebSocketDisconnectDiagnostic? {
        let diagnostic = await finishWebSocket(task, generation: generation, error: error)
        guard diagnostic != nil else { return nil }
        receiveTask?.cancel()
        receiveTask = nil
        task.cancel(with: .goingAway, reason: nil)
        return diagnostic
    }
}
