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
    var probeDelayNanos: UInt64 = 0
    var probeCount = 0
    var sockets: [SocketCallbacks] = []
    var fetchCount = 0
    var fetchSnapshotRevision: Int?
    var fetchSnapshotEpoch: String?
    var sentConclusions: [(roomId: String, messageId: String)] = []

    func pair(
        payload: PairingPayload
    ) async throws -> (PairedDesktopInfo, WorkspaceSnapshot, [DirectHermesCredential]) {
        throw DesktopBridgeError.invalidResponse("Not used")
    }

    func probeBestHost(hosts: [String], port: Int) async -> String? {
        probeCount += 1
        if probeDelayNanos > 0 {
            try? await Task.sleep(nanoseconds: probeDelayNanos)
        }
        return hosts.first
    }

    func fetchSnapshotState(
        desktop: PairedDesktopInfo
    ) async throws -> DesktopSnapshotState {
        fetchCount += 1
        if snapshotShouldFail {
            throw DesktopBridgeError.serverError("HTTP 503")
        }
        var snap = WorkspaceSnapshot.empty
        snap.hostName = desktop.hostName
        return DesktopSnapshotState(
            snapshot: snap,
            capabilities: [DesktopBridgeClient.roomCreateCapability, DesktopBridgeClient.decisionsCapability],
            snapshotRevision: fetchSnapshotRevision,
            snapshotEpoch: fetchSnapshotEpoch
        )
    }

    func setFetchSnapshotVersion(revision: Int?, epoch: String?) {
        fetchSnapshotRevision = revision
        fetchSnapshotEpoch = epoch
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
    func sendConclusionToParent(
        desktop: PairedDesktopInfo,
        roomId: String,
        messageId: String
    ) async throws -> SendConclusionApiResponse {
        sentConclusions.append((roomId: roomId, messageId: messageId))
        return SendConclusionApiResponse(ok: true, messageId: messageId, parentRoomId: "parent_1")
    }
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

    func stopLiveRun(desktop: PairedDesktopInfo, runId: String) async throws -> StopLiveRunApiResponse {
        StopLiveRunApiResponse(ok: true, stopped: true)
    }

    func fetchPromptTemplates(desktop: PairedDesktopInfo) async throws -> [SyncedPromptTemplate] { [] }

    func exportBot(
        desktop: PairedDesktopInfo,
        botId: String,
        format: TranscriptExportFormat
    ) async throws -> TranscriptExportResult {
        TranscriptExportResult(format: format.rawValue, filename: "bot.\(format.rawValue)", mimeType: "text/plain", content: "")
    }

    func exportRoom(
        desktop: PairedDesktopInfo,
        roomId: String,
        format: TranscriptExportFormat
    ) async throws -> TranscriptExportResult {
        TranscriptExportResult(format: format.rawValue, filename: "room.\(format.rawValue)", mimeType: "text/plain", content: "")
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

    func setProbeDelay(_ nanos: UInt64) {
        probeDelayNanos = nanos
    }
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

    func testSlowInitialSnapshotTransferUsesInitialFrameTimeoutInsteadOfSteadyStateLiveness() async throws {
        XCTAssertGreaterThanOrEqual(DesktopBridgeClient.webSocketLivenessTimeout, 90)
        XCTAssertGreaterThanOrEqual(DesktopBridgeClient.webSocketInitialFrameTimeout, 120)

        let snapshotJson = """
        {"type":"snapshot","snapshot":{"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{"b1":[{"id":"m1","botId":"b1","accountId":"a1","role":"bot","text":"\(String(repeating: "S", count: 200_000))","createdAt":1}]},"approvals":{}}}
        """
        let server = try MiniWebSocketServer(
            textPayload: Data(snapshotJson.utf8),
            closeCode: 1000,
            closeReason: "",
            // 40 chunks x 40ms = ~1.6s total: longer than steady-state livenessTimeout (0.4s),
            // shorter than initialFrameTimeout (2.5s), with bytes actively arriving throughout.
            mode: .slowSnapshot(chunkSize: max(1, (snapshotJson.utf8.count + 10) / 40), chunkDelay: 0.04)
        )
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
            pingInterval: 0.1,
            livenessTimeout: 0.4,
            initialFrameTimeout: 2.5
        )
        let received = expectation(description: "slow initial snapshot delivered")
        let prematureDrop = expectation(description: "no watchdog timeout during active transfer")
        prematureDrop.isInverted = true
        let closed = expectation(description: "clean server close after transfer")
        let lock = NSLock()
        var prematureDiagnostic: WebSocketDisconnectDiagnostic?

        var desktop = Self.makeDesktop()
        desktop.port = Int(port.rawValue)
        var receivedLength = 0
        await client.connectWebSocket(
            desktop: desktop,
            onEvent: { env in
                if env.type == "snapshot" {
                    receivedLength = env.snapshot?.messages["b1"]?.first?.text.count ?? 0
                    received.fulfill()
                }
            },
            onDisconnect: { diagnostic in
                lock.lock()
                let hadPremature = prematureDiagnostic != nil
                if prematureDiagnostic == nil && diagnostic.errorCode == URLError.timedOut.rawValue {
                    prematureDiagnostic = diagnostic
                }
                lock.unlock()
                if !hadPremature && diagnostic.errorCode == URLError.timedOut.rawValue {
                    prematureDrop.fulfill()
                } else {
                    closed.fulfill()
                }
            }
        )

        await fulfillment(of: [received, closed, prematureDrop], timeout: 6.0)
        await client.disconnectWebSocket()
        lock.lock()
        let timedOut = prematureDiagnostic
        lock.unlock()
        XCTAssertNil(timedOut, "Slow initial snapshot transfer must not trip liveness watchdog: \(String(describing: timedOut?.summary))")
        XCTAssertEqual(receivedLength, 200_000)
    }

    func testPingSendFailureWhileReceiveIsBlockedTriggersDisconnectOnce() async throws {
        let server = try MiniWebSocketServer(
            textPayload: Data(),
            closeCode: 1000,
            closeReason: "",
            mode: .handshakeOnly
        )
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
            pingInterval: 0.08,
            livenessTimeout: 10,
            initialFrameTimeout: 10,
            pingSender: { _ in
                throw NSError(domain: NSPOSIXErrorDomain, code: 57)
            }
        )
        let opened = expectation(description: "handshake opened")
        let disconnected = expectation(description: "ping failure surfaced via onDisconnect")
        let lock = NSLock()
        var diagnostics: [WebSocketDisconnectDiagnostic] = []

        var desktop = Self.makeDesktop()
        desktop.port = Int(port.rawValue)
        await client.connectWebSocket(
            desktop: desktop,
            onOpen: { opened.fulfill() },
            onEvent: { _ in },
            onDisconnect: { diagnostic in
                lock.lock()
                diagnostics.append(diagnostic)
                let count = diagnostics.count
                lock.unlock()
                if count == 1 { disconnected.fulfill() }
            }
        )

        await fulfillment(of: [opened, disconnected], timeout: 3.0)
        try await Task.sleep(nanoseconds: 250_000_000)
        await client.disconnectWebSocket()

        lock.lock()
        let recorded = diagnostics
        lock.unlock()
        XCTAssertEqual(recorded.count, 1, "onDisconnect must fire exactly once on ping send failure")
        XCTAssertEqual(recorded.first?.errorDomain, NSPOSIXErrorDomain)
        XCTAssertEqual(recorded.first?.errorCode, 57)
    }

    @MainActor
    func testSyncingStateAllowsPhotoAttachmentsOverHttp() {
        XCTAssertTrue(BridgeConnectionState.syncing(hostName: "Mac", activeHost: "192.168.1.2").isDesktopReachable)
        let store = BotArkStore(bridge: MockDesktopBridge(), autoConnect: false)
        store.wipeAllLocalData()
        defer { store.wipeAllLocalData() }

        store.connectionState = .syncing(hostName: "Mac", activeHost: "192.168.1.2")
        XCTAssertTrue(store.canAttachPhotos, "Photo attachment uses HTTP send and must stay enabled while Syncing")
        store.connectionState = .connected(hostName: "Mac", activeHost: "192.168.1.2")
        XCTAssertTrue(store.canAttachPhotos)
        store.connectionState = .offline(hostName: "Mac")
        XCTAssertFalse(store.canAttachPhotos)
    }

    @MainActor
    func testForegroundWhileSyncingCancelsBackoffAndReconnectsWithoutDuplicateLoops() async throws {
        let mock = MockDesktopBridge()
        let store = BotArkStore(
            bridge: mock,
            autoConnect: false,
            backoff: ReconnectBackoffPolicy(baseDelay: 30, maxDelay: 30, randomUnit: { 0.5 })
        )
        store.wipeAllLocalData()
        store.pairedDesktop = Self.makeDesktop()
        defer { store.wipeAllLocalData() }

        await store.reconnectDesktop()
        let first = try await waitForSocket(mock, index: 0)
        first.onOpen?()
        try await drainMainActor()
        first.onDisconnect(WebSocketDisconnectDiagnostic(closeCode: 1006, errorDomain: nil, errorCode: nil, summary: "close=1006"))
        try await drainMainActor()
        XCTAssertEqual(store.connectionState, .syncing(hostName: "Test Mac", activeHost: "127.0.0.1"))
        XCTAssertTrue(store.hasPendingReconnect)
        XCTAssertEqual(store.reconnectAttempt, 1)

        // Foregrounding while Syncing + backing off must cancel the 30s sleep and reconnect immediately.
        let start = Date()
        store.handleScenePhase(.active)
        let second = try await waitForSocket(mock, index: 1)
        XCTAssertLessThan(Date().timeIntervalSince(start), 1.0, "Foreground must not wait out 30s WS backoff")
        XCTAssertFalse(store.hasPendingReconnect)

        // Repeated foreground transitions while the WS handshake is in flight must not spawn duplicates.
        store.handleScenePhase(.active)
        store.handleScenePhase(.active)
        try await drainMainActor()
        let socketCount = await mock.sockets.count
        XCTAssertEqual(socketCount, 2)

        second.onOpen?()
        try await drainMainActor()
        XCTAssertTrue(store.connectionState.isBridgeConnected)

        // Already live: foregrounding must be a no-op.
        store.handleScenePhase(.active)
        try await drainMainActor()
        let finalSocketCount = await mock.sockets.count
        XCTAssertEqual(finalSocketCount, 2)

        // Offline with a pending backoff also reconnects immediately on foreground,
        // and repeated .active events while HTTP probing is in flight coalesce.
        store.connectionState = .offline(hostName: "Test Mac")
        store.unpairDesktop()
        store.pairedDesktop = Self.makeDesktop()
        await mock.setProbeDelay(200_000_000)
        store.handleScenePhase(.active)
        store.handleScenePhase(.active)
        store.handleScenePhase(.active)
        let third = try await waitForSocket(mock, index: 2)
        try await drainMainActor()
        let coalescedSocketCount = await mock.sockets.count
        XCTAssertEqual(coalescedSocketCount, 3)
        third.onDisconnect(WebSocketDisconnectDiagnostic(closeCode: 1006, errorDomain: nil, errorCode: nil, summary: "close=1006"))
    }

    func testAdvertisedSyncCapabilitiesIncludeAllEightFlagsAndHelloFrame() throws {
        let expected = [
            "orca-platform-v1",
            "room-create-v1",
            "decisions-v1",
            "secret-input-v1",
            "extended-platforms-v1",
            "room-memory-v1",
            "snapshot-patch-v1",
            "live-runs-v1"
        ]
        XCTAssertEqual(DesktopBridgeClient.syncCapabilityList, expected)
        XCTAssertEqual(DesktopBridgeClient.syncCapabilities, expected.joined(separator: ","))
        for flag in expected {
            XCTAssertTrue(DesktopBridgeClient.syncCapabilities.split(separator: ",").contains(Substring(flag)))
        }

        let helloData = Data(DesktopBridgeClient.makeHelloFrame().utf8)
        let hello = try XCTUnwrap(JSONSerialization.jsonObject(with: helloData) as? [String: Any])
        XCTAssertEqual(hello["type"] as? String, "hello")
        XCTAssertEqual(hello["capabilities"] as? [String], expected)
    }

    func testSendConclusionRequestConstruction() throws {
        let desktop = Self.makeDesktop()
        let request = try DesktopBridgeClient.makeSendConclusionRequest(
            desktop: desktop,
            roomId: "room branch/1",
            messageId: "msg_42"
        )
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(
            request.url?.absoluteString,
            "http://127.0.0.1:19472/api/mobile/v1/rooms/room%20branch%2F1/send-conclusion"
        )
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let body = try XCTUnwrap(request.httpBody)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(json as? [String: String], ["messageId": "msg_42"])
    }

    @MainActor
    func testStoreSendConclusionForwardsToBridgeAndRequiresReachableDesktop() async throws {
        let mock = MockDesktopBridge()
        let store = BotArkStore(bridge: mock, autoConnect: false)
        store.wipeAllLocalData()
        defer { store.wipeAllLocalData() }
        store.pairedDesktop = Self.makeDesktop()

        store.connectionState = .offline(hostName: "Test Mac")
        do {
            try await store.sendConclusionToParent(roomId: "r_child", messageId: "m_1")
            XCTFail("Offline send-conclusion should fail")
        } catch {
            // expected
        }
        let offlineCalls = await mock.sentConclusions
        XCTAssertTrue(offlineCalls.isEmpty)

        store.connectionState = .connected(hostName: "Test Mac", activeHost: "127.0.0.1")
        try await store.sendConclusionToParent(roomId: "r_child", messageId: "m_1")
        let sent = await mock.sentConclusions
        XCTAssertEqual(sent.map(\.roomId), ["r_child"])
        XCTAssertEqual(sent.map(\.messageId), ["m_1"])
    }

    @MainActor
    func testStoreAppliesSnapshotPatchAndFallsBackToFullSnapshotOnMismatch() async throws {
        let mock = MockDesktopBridge()
        await mock.setFetchSnapshotVersion(revision: 10, epoch: "e2")
        let store = BotArkStore(bridge: mock, autoConnect: false)
        store.wipeAllLocalData()
        defer { store.wipeAllLocalData() }
        store.pairedDesktop = Self.makeDesktop()

        func envelope(_ json: String) throws -> MobileWsEnvelope {
            try JSONDecoder().decode(MobileWsEnvelope.self, from: Data(json.utf8))
        }

        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot","snapshotRevision":5,"capabilities":["decisions-v1"],"snapshot":
          {"version":1,"updatedAtMs":10,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],
           "accounts":{},"messages":{},"approvals":{},
           "rooms":[{"id":"r1","title":"Room","mode":"auto","goal":"","isFinal":false,"running":true,"turnLimit":6,
                     "taskCounts":{"open":0,"working":0,"done":0,"failed":0,"total":0},"members":[],"tasks":[],"messages":[],"updatedAtMs":10}]}}
        """))
        XCTAssertEqual(store.snapshotRevisionTracker.revision, 5)

        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot_patch","patch":{"epoch":"e1","baseRevision":5,"revision":6,"updatedAtMs":20,
          "rooms":{"upsert":[{"id":"r1","running":false,"updatedAtMs":20}],"remove":[]}}}
        """))
        XCTAssertEqual(store.snapshot.collaborationRooms.first?.running, false)
        XCTAssertEqual(store.snapshotRevisionTracker.revision, 6)
        let fetchesBeforeMismatch = await mock.fetchCount

        // Epoch mismatch triggers an authoritative HTTP snapshot fallback that re-arms the
        // tracker from the HTTP payload's snapshotRevision / snapshotEpoch.
        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot_patch","patch":{"epoch":"e2","baseRevision":6,"revision":7,"updatedAtMs":30}}
        """))
        XCTAssertNil(store.snapshotRevisionTracker.revision)
        for _ in 0..<100 {
            if store.snapshotRevisionTracker.revision == 10 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let fetchesAfterMismatch = await mock.fetchCount
        XCTAssertEqual(fetchesAfterMismatch, fetchesBeforeMismatch + 1)
        XCTAssertEqual(store.snapshotRevisionTracker.revision, 10)
        XCTAssertEqual(store.snapshotRevisionTracker.epoch, "e2")

        // A subsequent continuous patch (10 -> 11 in epoch e2) must APPLY with no second HTTP fetch.
        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot_patch","patch":{"epoch":"e2","baseRevision":10,"revision":11,"updatedAtMs":40,
          "rooms":{"upsert":[{"id":"r2","title":"After resync","mode":"auto","goal":"","isFinal":false,"running":false,"turnLimit":6,
                              "taskCounts":{"open":0,"working":0,"done":0,"failed":0,"total":0},"members":[],"tasks":[],"messages":[],"updatedAtMs":40}],"remove":[]}}}
        """))
        XCTAssertEqual(store.snapshotRevisionTracker.revision, 11)
        XCTAssertEqual(store.snapshot.collaborationRooms.map(\.id), ["r2"])
        let fetchesAfterContinuousPatch = await mock.fetchCount
        XCTAssertEqual(fetchesAfterContinuousPatch, fetchesAfterMismatch, "Continuous patch after HTTP resync must not trigger another fetch")
        let socketCount = await mock.sockets.count
        XCTAssertEqual(socketCount, 0, "Versioned HTTP resync must not force a socket reconnect")
    }

    @MainActor
    func testStoreReopensLiveSocketWhenHttpSnapshotHasNoRevisionInsteadOfLoopingFetches() async throws {
        let mock = MockDesktopBridge()
        // Older desktop: HTTP /snapshot omits snapshotRevision and snapshotEpoch.
        await mock.setFetchSnapshotVersion(revision: nil, epoch: nil)
        let store = BotArkStore(bridge: mock, autoConnect: false)
        store.wipeAllLocalData()
        defer { store.wipeAllLocalData() }
        store.pairedDesktop = Self.makeDesktop()

        func envelope(_ json: String) throws -> MobileWsEnvelope {
            try JSONDecoder().decode(MobileWsEnvelope.self, from: Data(json.utf8))
        }

        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot","snapshotRevision":5,"snapshot":
          {"version":1,"updatedAtMs":10,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],
           "accounts":{},"messages":{},"approvals":{},"rooms":[]}}
        """))
        XCTAssertEqual(store.snapshotRevisionTracker.revision, 5)

        // Revision gap -> one HTTP fetch, then one live-socket reopen to obtain a versioned WS snapshot.
        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot_patch","patch":{"epoch":"e1","baseRevision":9,"revision":10,"updatedAtMs":30}}
        """))
        let reopened = try await waitForSocket(mock, index: 0)
        let fetchesAfterFallback = await mock.fetchCount
        XCTAssertEqual(fetchesAfterFallback, 1)
        XCTAssertNil(store.snapshotRevisionTracker.revision)

        // Further patches while awaiting the versioned WS snapshot must not loop HTTP fetches or sockets.
        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot_patch","patch":{"epoch":"e1","baseRevision":10,"revision":11,"updatedAtMs":35}}
        """))
        try await drainMainActor()
        let fetchesWhileAwaiting = await mock.fetchCount
        let socketsWhileAwaiting = await mock.sockets.count
        XCTAssertEqual(fetchesWhileAwaiting, 1)
        XCTAssertEqual(socketsWhileAwaiting, 1)

        // Versioned WS snapshot on the reopened socket re-arms tracking; continuous patch applies.
        reopened.onEvent(try envelope("""
        {"type":"snapshot","snapshotRevision":20,"snapshot":
          {"version":1,"updatedAtMs":40,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],
           "accounts":{},"messages":{},"approvals":{},
           "rooms":[{"id":"r1","title":"Room","mode":"auto","goal":"","isFinal":false,"running":true,"turnLimit":6,
                     "taskCounts":{"open":0,"working":0,"done":0,"failed":0,"total":0},"members":[],"tasks":[],"messages":[],"updatedAtMs":40}]}}
        """))
        try await drainMainActor()
        XCTAssertEqual(store.snapshotRevisionTracker.revision, 20)

        store.handleWsEnvelope(try envelope("""
        {"type":"snapshot_patch","patch":{"epoch":"e3","baseRevision":20,"revision":21,"updatedAtMs":50,
          "rooms":{"upsert":[{"id":"r1","running":false,"updatedAtMs":50}],"remove":[]}}}
        """))
        XCTAssertEqual(store.snapshotRevisionTracker.revision, 21)
        XCTAssertEqual(store.snapshot.collaborationRooms.first?.running, false)
        let finalFetches = await mock.fetchCount
        XCTAssertEqual(finalFetches, 1)
    }

    func testCreateRoomRequestAdvertisesSyncCapabilities() throws {
        let request = try DesktopBridgeClient.makeCreateRoomRequest(
            desktop: Self.makeDesktop(),
            request: CreateRoomRequest(
                title: "评审",
                goal: "交叉检查",
                memberIds: ["b1", "b2"],
                mode: .auto,
                turnLimit: 8,
                clientRequestId: "ios_roomcreate_caps"
            )
        )
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(
            request.url?.absoluteString,
            "http://127.0.0.1:19472/api/mobile/v1/rooms?caps=\(DesktopBridgeClient.syncCapabilities)"
        )
        let url = try XCTUnwrap(request.url)
        let components = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.path, "/api/mobile/v1/rooms")
        let caps = try XCTUnwrap(components.queryItems?.first(where: { $0.name == "caps" })?.value)
        XCTAssertEqual(caps.split(separator: ",").map(String.init), DesktopBridgeClient.syncCapabilityList)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let body = try XCTUnwrap(request.httpBody)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(json["clientRequestId"] as? String, "ios_roomcreate_caps")
        XCTAssertEqual(json["memberIds"] as? [String], ["b1", "b2"])
    }

    func testHttpSnapshotWrapperDecodesOptionalRevisionAndEpoch() throws {
        let versioned = """
        {"ok":true,"snapshotRevision":12,"snapshotEpoch":"msync_9","capabilities":["decisions-v1"],
         "snapshot":{"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}}
        """
        let decoded = try JSONDecoder().decode(DesktopBridgeClient.Wrapper.self, from: Data(versioned.utf8))
        XCTAssertEqual(decoded.snapshotRevision, 12)
        XCTAssertEqual(decoded.snapshotEpoch, "msync_9")
        XCTAssertEqual(decoded.capabilities, ["decisions-v1"])

        let legacy = """
        {"ok":true,"snapshot":{"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}}
        """
        let legacyDecoded = try JSONDecoder().decode(DesktopBridgeClient.Wrapper.self, from: Data(legacy.utf8))
        XCTAssertNil(legacyDecoded.snapshotRevision)
        XCTAssertNil(legacyDecoded.snapshotEpoch)
        XCTAssertNil(legacyDecoded.capabilities)
    }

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
    enum Mode {
        case snapshotThenClose
        case slowSnapshot(chunkSize: Int, chunkDelay: TimeInterval)
        case handshakeOnly
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "MiniWebSocketServer")
    private let textPayload: Data
    private let closeCode: UInt16
    private let closeReason: String
    private let mode: Mode
    private var connection: NWConnection?

    init(
        textPayload: Data,
        closeCode: UInt16,
        closeReason: String,
        mode: Mode = .snapshotThenClose
    ) throws {
        self.listener = try NWListener(using: .tcp, on: .any)
        self.textPayload = textPayload
        self.closeCode = closeCode
        self.closeReason = closeReason
        self.mode = mode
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
                    guard let self else { return }
                    switch self.mode {
                    case .snapshotThenClose:
                        self.sendSnapshotThenClose(conn)
                    case .slowSnapshot(let chunkSize, let chunkDelay):
                        self.sendSnapshotSlowly(conn, chunkSize: chunkSize, chunkDelay: chunkDelay)
                    case .handshakeOnly:
                        break
                    }
                })
            } else if !isComplete {
                self.readUpgradeRequest(conn, buffer: accumulated)
            }
        }
    }

    private func textFrame() -> Data {
        var frame = Data([0x81])
        let count = textPayload.count
        if count <= 125 {
            frame.append(UInt8(count))
        } else if count <= 65_535 {
            frame.append(126)
            var length = UInt16(count).bigEndian
            withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
        } else {
            frame.append(127)
            var length = UInt64(count).bigEndian
            withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
        }
        frame.append(textPayload)
        return frame
    }

    private func sendSnapshotSlowly(_ conn: NWConnection, chunkSize: Int, chunkDelay: TimeInterval) {
        let frame = textFrame()
        let step = max(1, chunkSize)
        var chunks: [Data] = []
        var offset = 0
        while offset < frame.count {
            let end = min(frame.count, offset + step)
            chunks.append(frame.subdata(in: offset..<end))
            offset = end
        }
        func sendNext(_ index: Int) {
            guard index < chunks.count else {
                self.sendClose(conn)
                return
            }
            conn.send(content: chunks[index], completion: .contentProcessed { _ in
                self.queue.asyncAfter(deadline: .now() + chunkDelay) {
                    sendNext(index + 1)
                }
            })
        }
        sendNext(0)
    }

    private func sendSnapshotThenClose(_ conn: NWConnection) {
        conn.send(content: textFrame(), completion: .contentProcessed { [weak self] _ in
            self?.sendClose(conn)
        })
    }

    private func sendClose(_ conn: NWConnection) {
        let reason = Data(closeReason.utf8)
        var closeFrame = Data([0x88, UInt8(2 + reason.count), UInt8(closeCode >> 8), UInt8(closeCode & 0xff)])
        closeFrame.append(reason)
        queue.asyncAfter(deadline: .now() + 0.1) {
            conn.send(content: closeFrame, completion: .contentProcessed { _ in
                self.queue.asyncAfter(deadline: .now() + 0.2) {
                    conn.cancel()
                }
            })
        }
    }
}
