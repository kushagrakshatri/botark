import CryptoKit
import Foundation
import Network
import XCTest
@testable import BotArk

private actor MockDesktopBridge: DesktopBridgeServing {
    struct SocketCallbacks {
        let onOpen: (@Sendable () -> Void)?
        let onEvent: @Sendable (MobileWsEnvelope) -> Void
        let onDisconnect: @Sendable (WebSocketDisconnectDiagnostic) -> Void
    }

    var snapshotShouldFail = false
    var sockets: [SocketCallbacks] = []
    var fetchCount = 0

    func pair(
        payload: PairingPayload
    ) async throws -> (PairedDesktopInfo, WorkspaceSnapshot, [DirectHermesCredential]) {
        throw DesktopBridgeError.invalidResponse("Not used")
    }

    func probeBestHost(hosts: [String], port: Int) async -> String? {
        hosts.first
    }

    func fetchSnapshotState(
        desktop: PairedDesktopInfo
    ) async throws -> (snapshot: WorkspaceSnapshot, capabilities: [String]) {
        fetchCount += 1
        if snapshotShouldFail {
            throw DesktopBridgeError.serverError("HTTP 503")
        }
        var snap = WorkspaceSnapshot.empty
        snap.hostName = desktop.hostName
        return (snap, [DesktopBridgeClient.roomCreateCapability, DesktopBridgeClient.decisionsCapability])
    }

    func sendMessage(
        desktop: PairedDesktopInfo,
        botId: String,
        text: String,
        clientMessageId: String,
        attachments: [MobileOutboundAttachment]
    ) async throws -> String? { clientMessageId }
    func stopGeneration(desktop: PairedDesktopInfo, botId: String) async {}
    func startNewSession(desktop: PairedDesktopInfo, botId: String) async {}
    func sendRoomMessage(
        desktop: PairedDesktopInfo,
        roomId: String,
        text: String,
        clientMessageId: String
    ) async throws -> String? { clientMessageId }
    func stopRoom(desktop: PairedDesktopInfo, roomId: String) async {}
    func createRoom(
        desktop: PairedDesktopInfo,
        request requestBody: CreateRoomRequest
    ) async throws -> CreateRoomApiResponse {
        CreateRoomApiResponse(ok: true, roomId: "r1", room: nil, code: nil, message: nil)
    }
    func decideApproval(
        desktop: PairedDesktopInfo,
        accountId: String,
        platformId: PlatformId,
        approvalId: String,
        decision: String
    ) async throws {}
    func decideDecision(
        desktop: PairedDesktopInfo,
        decisionId: String,
        optionId: String,
        clientRequestId: String,
        secretValue: String?,
        secretScope: String?
    ) async throws -> DecideDecisionApiResponse {
        DecideDecisionApiResponse(ok: true, decisionId: decisionId, optionId: optionId, status: "resolved", alreadyResolved: false, code: nil, message: nil)
    }

    func connectWebSocket(
        desktop: PairedDesktopInfo,
        onOpen: (@Sendable () -> Void)?,
        onEvent: @escaping @Sendable (MobileWsEnvelope) -> Void,
        onDisconnect: @escaping @Sendable (WebSocketDisconnectDiagnostic) -> Void
    ) async {
        sockets.append(SocketCallbacks(onOpen: onOpen, onEvent: onEvent, onDisconnect: onDisconnect))
    }

    func disconnectWebSocket() async {}
}

final class DesktopBridgeReconnectTests: XCTestCase {
    func testDedicatedWebSocketSessionConfigurationAndMaximumMessageSize() async {
        let client = DesktopBridgeClient()
        let dedicated = await client.usesDedicatedWebSocketSession
        XCTAssertTrue(dedicated)

        let httpCfg = DesktopBridgeClient.makeHttpSessionConfiguration()
        let wsCfg = DesktopBridgeClient.makeWebSocketSessionConfiguration()
        XCTAssertEqual(httpCfg.timeoutIntervalForResource, 60)
        XCTAssertGreaterThan(wsCfg.timeoutIntervalForResource, 60 * 60)
        XCTAssertGreaterThanOrEqual(wsCfg.timeoutIntervalForRequest, 12)
        XCTAssertFalse(wsCfg.waitsForConnectivity)

        let url = URL(string: "ws://127.0.0.1:19472/api/mobile/v1/ws")!
        let task = await client.makeWebSocketTask(url: url)
        XCTAssertEqual(task.maximumMessageSize, DesktopBridgeClient.maxWebSocketMessageSize)
        XCTAssertGreaterThan(task.maximumMessageSize, 16 * 1024 * 1024)
        await client.disconnectWebSocket()
    }

    func testBackoffEscalatesWithJitterAndResetsOnlyAfterStableWebSocket() {
        let t0 = Date(timeIntervalSince1970: 1_000)
        var low = ReconnectBackoffPolicy(randomUnit: { 0 })
        var mid = ReconnectBackoffPolicy(randomUnit: { 0.5 })
        var high = ReconnectBackoffPolicy(randomUnit: { 1 })

        let expectedSteps: [TimeInterval] = [3, 6, 12, 24, 30, 30]
        for step in expectedSteps {
            XCTAssertEqual(low.nextDelay(), step * 0.8, accuracy: 0.0001)
            XCTAssertEqual(mid.nextDelay(), step, accuracy: 0.0001)
            XCTAssertEqual(high.nextDelay(), step * 1.2, accuracy: 0.0001)
        }
        XCTAssertEqual(mid.attempt, 6)

        // A brief WS connection (even one that receives an initial snapshot) is not stable.
        mid.markHandshakeOpened(at: t0)
        mid.markInboundFrame(at: t0 + 0.4)
        XCTAssertTrue(mid.receivedFirstFrame)
        XCTAssertFalse(mid.resetIfStable(at: t0 + 29.9))
        XCTAssertEqual(mid.attempt, 6)
        mid.markDisconnected()
        XCTAssertEqual(mid.nextDelay(), 30, accuracy: 0.0001)
        XCTAssertEqual(mid.attempt, 7)

        // Staying connected >= 30s resets backoff to the first step.
        mid.markHandshakeOpened(at: t0 + 40)
        XCTAssertTrue(mid.resetIfStable(at: t0 + 70))
        XCTAssertEqual(mid.attempt, 0)
        XCTAssertEqual(mid.nextDelay(), 3, accuracy: 0.0001)
    }

    func testDisconnectDiagnosticsRedactTokensIpsAndPaths() {
        let urlError = NSError(
            domain: NSURLErrorDomain,
            code: URLError.cannotConnectToHost.rawValue,
            userInfo: [
                "NSErrorFailingURLStringKey": "ws://192.168.1.50:19472/api/mobile/v1/ws?token=super-secret-token&caps=x",
                NSLocalizedDescriptionKey: "Failed ws://192.168.1.50:19472/ws?token=super-secret-token /Users/alice/private"
            ]
        )
        let sanitized = WebSocketDisconnectDiagnostic.describe(closeCode: .invalid, closeReason: nil, error: urlError)
        XCTAssertEqual(sanitized.closeCode, 0)
        XCTAssertEqual(sanitized.errorDomain, NSURLErrorDomain)
        XCTAssertEqual(sanitized.errorCode, URLError.cannotConnectToHost.rawValue)
        XCTAssertTrue(sanitized.summary.contains("Cannot connect to host"))
        XCTAssertFalse(sanitized.summary.contains("super-secret-token"))
        XCTAssertFalse(sanitized.summary.contains("192.168.1.50"))
        XCTAssertFalse(sanitized.summary.contains("/Users/alice"))

        let tooBig = WebSocketDisconnectDiagnostic.describe(
            closeCode: .messageTooBig,
            closeReason: nil,
            error: NSError(domain: NSPOSIXErrorDomain, code: 40)
        )
        XCTAssertEqual(tooBig.closeCode, 1009)
        XCTAssertTrue(tooBig.summary.contains("1009 (message too big)"))
        XCTAssertTrue(tooBig.summary.contains("Message too long"))

        let secretReason = Data("token=super-secret-token 192.168.1.50".utf8)
        let withSecretReason = WebSocketDisconnectDiagnostic.describe(
            closeCode: .policyViolation,
            closeReason: secretReason,
            error: nil
        )
        XCTAssertFalse(withSecretReason.summary.contains("super-secret-token"))
        XCTAssertFalse(withSecretReason.summary.contains("192.168.1.50"))

        let revoked = WebSocketDisconnectDiagnostic.describe(
            closeCode: URLSessionWebSocketTask.CloseCode(rawValue: 4001)!,
            closeReason: Data("Revoked".utf8),
            error: nil
        )
        XCTAssertTrue(revoked.summary.contains("4001 (revoked)"))
        XCTAssertTrue(revoked.summary.contains("Revoked"))
    }

    @MainActor
    func testStoreMarksSyncingOnHttpSuccessAndConnectedOnlyAfterWsHandshake() async throws {
        let mock = MockDesktopBridge()
        let store = BotArkStore(bridge: mock, autoConnect: false)
        store.wipeAllLocalData()
        store.pairedDesktop = Self.makeDesktop()
        defer { store.wipeAllLocalData() }

        await store.reconnectDesktop()
        XCTAssertEqual(store.connectionState, .syncing(hostName: "Test Mac", activeHost: "127.0.0.1"))
        XCTAssertFalse(store.connectionState.isBridgeConnected)
        XCTAssertTrue(store.connectionState.isDesktopReachable)
        XCTAssertTrue(store.supportsDecisionInbox)

        let callbacks = try await waitForSocket(mock, index: 0)
        callbacks.onOpen?()
        try await drainMainActor()
        XCTAssertEqual(store.connectionState, .connected(hostName: "Test Mac", activeHost: "127.0.0.1"))
        XCTAssertTrue(store.connectionState.isBridgeConnected)
    }

    @MainActor
    func testStoreDoesNotResetBackoffOnHttpSuccessWhenWebSocketDropsImmediately() async throws {
        let mock = MockDesktopBridge()
        let store = BotArkStore(
            bridge: mock,
            autoConnect: false,
            backoff: ReconnectBackoffPolicy(randomUnit: { 0.5 })
        )
        store.wipeAllLocalData()
        store.pairedDesktop = Self.makeDesktop()
        defer { store.wipeAllLocalData() }

        let diagnostic = WebSocketDisconnectDiagnostic(
            closeCode: 1009,
            errorDomain: NSPOSIXErrorDomain,
            errorCode: 40,
            summary: "close=1009 (message too big) · NSPOSIXErrorDomain code=40 · Message too long"
        )

        for expectedAttempt in 1...3 {
            await store.reconnectDesktop()
            let callbacks = try await waitForSocket(mock, index: expectedAttempt - 1)
            callbacks.onOpen?()
            try await drainMainActor()
            XCTAssertTrue(store.connectionState.isBridgeConnected)

            callbacks.onDisconnect(diagnostic)
            try await drainMainActor()
            XCTAssertEqual(store.reconnectAttempt, expectedAttempt)
            XCTAssertEqual(store.connectionState, .syncing(hostName: "Test Mac", activeHost: "127.0.0.1"))
            XCTAssertEqual(store.lastDisconnectDiagnostic, diagnostic.summary)
            XCTAssertTrue(store.hasPendingReconnect)
        }
    }

    @MainActor
    func testStoreResetsBackoffAfterStableWebSocketAndIgnoresStaleSocketDisconnects() async throws {
        final class ClockBox: @unchecked Sendable {
            private let lock = NSLock()
            private var current = Date(timeIntervalSince1970: 1_000)
            func now() -> Date { lock.lock(); defer { lock.unlock() }; return current }
            func advance(_ seconds: TimeInterval) {
                lock.lock(); current = current.addingTimeInterval(seconds); lock.unlock()
            }
        }
        let clock = ClockBox()
        let mock = MockDesktopBridge()
        let store = BotArkStore(
            bridge: mock,
            autoConnect: false,
            backoff: ReconnectBackoffPolicy(
                stabilityThreshold: 30,
                randomUnit: { 0.5 },
                now: { clock.now() }
            )
        )
        store.wipeAllLocalData()
        store.pairedDesktop = Self.makeDesktop()
        defer { store.wipeAllLocalData() }

        await store.reconnectDesktop()
        let first = try await waitForSocket(mock, index: 0)
        first.onOpen?()
        try await drainMainActor()
        clock.advance(5)
        first.onDisconnect(WebSocketDisconnectDiagnostic(closeCode: 1006, errorDomain: nil, errorCode: nil, summary: "close=1006"))
        try await drainMainActor()
        XCTAssertEqual(store.reconnectAttempt, 1)

        await store.reconnectDesktop()
        let second = try await waitForSocket(mock, index: 1)
        second.onOpen?()
        try await drainMainActor()
        XCTAssertTrue(store.connectionState.isBridgeConnected)

        // Late callback from the cancelled first socket must not clobber the live second socket.
        first.onDisconnect(WebSocketDisconnectDiagnostic(closeCode: 1000, errorDomain: nil, errorCode: nil, summary: "stale"))
        try await drainMainActor()
        XCTAssertTrue(store.connectionState.isBridgeConnected)
        XCTAssertEqual(store.reconnectAttempt, 1)

        clock.advance(29)
        let pongData = Data(#"{"type":"pong","ts":1}"#.utf8)
        second.onEvent(try JSONDecoder().decode(MobileWsEnvelope.self, from: pongData))
        try await drainMainActor()
        XCTAssertEqual(store.reconnectAttempt, 1)

        clock.advance(1)
        second.onEvent(try JSONDecoder().decode(MobileWsEnvelope.self, from: pongData))
        try await drainMainActor()
        XCTAssertEqual(store.reconnectAttempt, 0)
    }

    func testLiveWebSocketReceivesSnapshotAboveAppleOneMiBDefaultAndReportsCloseCode() async throws {
        let largeText = String(repeating: "A", count: 1_200_000)
        let snapshotJson = """
        {"type":"snapshot","snapshot":{"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{"b1":[{"id":"m1","botId":"b1","accountId":"a1","role":"bot","text":"\(largeText)","createdAt":1}]},"approvals":{}}}
        """
        let payload = Data(snapshotJson.utf8)
        XCTAssertGreaterThan(payload.count, 1024 * 1024)

        let server = try MiniWebSocketServer(textPayload: payload, closeCode: 4001, closeReason: "Revoked")
        defer { server.stop() }
        let port = try server.start()

        let delegate = DesktopBridgeWebSocketDelegate()
        let client = DesktopBridgeClient(
            session: URLSession(configuration: DesktopBridgeClient.makeHttpSessionConfiguration()),
            wsSession: URLSession(
                configuration: DesktopBridgeClient.makeWebSocketSessionConfiguration(),
                delegate: delegate,
                delegateQueue: nil
            ),
            wsDelegate: delegate,
            pingInterval: 0.2,
            livenessTimeout: 5
        )
        let opened = expectation(description: "handshake opened")
        let received = expectation(description: "large snapshot decoded")
        let disconnected = expectation(description: "close code reported")
        let orderLock = NSLock()
        var order: [String] = []
        var receivedLength = 0
        var reportedDiagnostic: WebSocketDisconnectDiagnostic?

        let desktop = PairedDesktopInfo(
            deviceId: "ios_live",
            deviceToken: "live-secret-token",
            hostName: "Mac",
            activeHost: "127.0.0.1",
            candidateHosts: ["127.0.0.1"],
            port: Int(port.rawValue),
            fingerprint: "AA",
            pairedAtMs: 1
        )
        await client.connectWebSocket(
            desktop: desktop,
            onOpen: {
                orderLock.lock(); order.append("open"); orderLock.unlock()
                opened.fulfill()
            },
            onEvent: { env in
                orderLock.lock(); order.append("event"); orderLock.unlock()
                receivedLength = env.snapshot?.messages["b1"]?.first?.text.count ?? 0
                received.fulfill()
            },
            onDisconnect: { diagnostic in
                reportedDiagnostic = diagnostic
                disconnected.fulfill()
            }
        )

        await fulfillment(of: [opened, received, disconnected], timeout: 8.0)
        await client.disconnectWebSocket()

        orderLock.lock()
        let observedOrder = order
        orderLock.unlock()
        XCTAssertEqual(observedOrder.first, "open")
        XCTAssertTrue(observedOrder.contains("event"))
        XCTAssertEqual(receivedLength, largeText.count)
        XCTAssertEqual(reportedDiagnostic?.closeCode, 4001)
        XCTAssertEqual(reportedDiagnostic?.summary.contains("4001 (revoked)"), true)
        XCTAssertEqual(reportedDiagnostic?.summary.contains("live-secret-token"), false)
    }

    @MainActor
    private static func makeDesktop() -> PairedDesktopInfo {
        PairedDesktopInfo(
            deviceId: "ios_test",
            deviceToken: "secret-token",
            hostName: "Test Mac",
            activeHost: "127.0.0.1",
            candidateHosts: ["127.0.0.1"],
            port: 19472,
            fingerprint: "AA",
            pairedAtMs: 1
        )
    }

    @MainActor
    private func waitForSocket(_ mock: MockDesktopBridge, index: Int) async throws -> MockDesktopBridge.SocketCallbacks {
        for _ in 0..<100 {
            if let callbacks = await mock.sockets[safe: index] {
                return callbacks
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTFail("Timed out waiting for WebSocket #\(index)")
        throw DesktopBridgeError.serverError("Missing socket")
    }

    @MainActor
    private func drainMainActor() async throws {
        for _ in 0..<5 {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}

/// Minimal loopback RFC 6455 server exercising real `URLSessionWebSocketTask` framing in XCTest.
private final class MiniWebSocketServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "MiniWebSocketServer")
    private let textPayload: Data
    private let closeCode: UInt16
    private let closeReason: String
    private var connection: NWConnection?

    init(textPayload: Data, closeCode: UInt16, closeReason: String) throws {
        self.listener = try NWListener(using: .tcp, on: .any)
        self.textPayload = textPayload
        self.closeCode = closeCode
        self.closeReason = closeReason
    }

    func start() throws -> NWEndpoint.Port {
        let ready = DispatchSemaphore(value: 0)
        var boundPort: NWEndpoint.Port?
        var startError: Error?
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                boundPort = self.listener.port
                ready.signal()
            case .failed(let err):
                startError = err
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.handle(conn)
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 3) == .success, let boundPort else {
            throw startError ?? DesktopBridgeError.serverError("Listener failed")
        }
        return boundPort
    }

    func stop() {
        connection?.cancel()
        listener.cancel()
    }

    private func handle(_ conn: NWConnection) {
        self.connection = conn
        conn.start(queue: queue)
        readUpgradeRequest(conn, buffer: Data())
    }

    private func readUpgradeRequest(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 8_192) { [weak self] data, _, isComplete, _ in
            guard let self else { return }
            var accumulated = buffer
            if let data { accumulated.append(data) }
            if let headerEnd = accumulated.range(of: Data("\r\n\r\n".utf8)) {
                let headerText = String(decoding: accumulated[..<headerEnd.lowerBound], as: UTF8.self)
                let key = headerText
                    .split(separator: "\r\n")
                    .first(where: { $0.lowercased().hasPrefix("sec-websocket-key:") })?
                    .split(separator: ":", maxSplits: 1)[1]
                    .trimmingCharacters(in: .whitespaces) ?? ""
                let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
                let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                conn.send(content: Data(response.utf8), completion: .contentProcessed { [weak self] _ in
                    self?.sendSnapshotThenClose(conn)
                })
            } else if !isComplete {
                self.readUpgradeRequest(conn, buffer: accumulated)
            }
        }
    }

    private func sendSnapshotThenClose(_ conn: NWConnection) {
        var frame = Data([0x81, 127])
        var length = UInt64(textPayload.count).bigEndian
        withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
        frame.append(textPayload)
        conn.send(content: frame, completion: .contentProcessed { [weak self] _ in
            guard let self else { return }
            let reason = Data(self.closeReason.utf8)
            var closeFrame = Data([0x88, UInt8(2 + reason.count), UInt8(self.closeCode >> 8), UInt8(self.closeCode & 0xff)])
            closeFrame.append(reason)
            self.queue.asyncAfter(deadline: .now() + 0.1) {
                conn.send(content: closeFrame, completion: .contentProcessed { _ in
                    self.queue.asyncAfter(deadline: .now() + 0.2) {
                        conn.cancel()
                    }
                })
            }
        })
    }
}
