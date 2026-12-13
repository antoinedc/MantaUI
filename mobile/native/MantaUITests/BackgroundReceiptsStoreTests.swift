import Combine
import XCTest
@testable import MantaUI

// ===========================================================================
// BackgroundReceiptsStore (Mac-only: Combine + the live client), against a scripted
// `BackgroundAPI`. The list's own rules (merge, stale replies, errors) are in
// BackgroundReceiptsTests, which also runs on Linux; this file covers what the store adds:
//
//  - page one is read on open and re-read on a hint for ITS scope, an unreadable hint and
//    every reconnect (never on a hint for another scope);
//  - overlapping reads coalesce; a failed or malformed read keeps the rows; an older box
//    (unknown channel) is silent;
//  - older pages load on demand and automatically down to the oldest transcript message;
//  - a receipt's original text is read once and retried after a failure;
//  - the real client speaks the §4 request shape.
// ===========================================================================

@MainActor
private final class BackgroundTestStream: MantaEventStreamControl {
    var onState: ((MantaConnectionState) -> Void)?
    var onMessage: ((String) -> Void)?
    var onReconnect: (() -> Void)?
    var onConfigError: ((Error) -> Void)?
    var hasConnectedOnce = false
    var currentState: MantaConnectionState = .idle

    func ensure() {}
    func markReconnectAndEnsure() {}
    func retryNow() {}
    func forceReconnect() {}
    func close(reason: String) {}

    func connect() {
        hasConnectedOnce = true
        currentState = .connected
        onState?(.connected)
    }

    func inject(_ text: String) { onMessage?(text) }
}

/// A scripted API. `list` / `detail` answer each call; every call is recorded.
private final class FakeBackgroundAPI: BackgroundAPI, @unchecked Sendable {
    private let lock = NSLock()
    private var _lists: [BackgroundListInput] = []
    private var _details: [BackgroundDetailInput] = []
    var list: @Sendable (BackgroundListInput) async throws -> BackgroundListReply = { _ in
        .page(BackgroundPage(items: [], next: nil, failed: 0))
    }
    var detail: @Sendable (BackgroundDetailInput) async throws -> BackgroundDetailReply = { _ in .text("") }

    var lists: [BackgroundListInput] { lock.lock(); defer { lock.unlock() }; return _lists }
    var details: [BackgroundDetailInput] { lock.lock(); defer { lock.unlock() }; return _details }

    func backgroundList(_ input: BackgroundListInput) async throws -> BackgroundListReply {
        lock.withLock { _lists.append(input) }
        return try await list(input)
    }

    func backgroundDetail(_ input: BackgroundDetailInput) async throws -> BackgroundDetailReply {
        lock.withLock { _details.append(input) }
        return try await detail(input)
    }
}

/// One answer held until `open()`, so a test can overlap reads.
private actor Gate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var isOpen = false
    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { waiters.append($0) }
    }
    func open() {
        isOpen = true
        for waiter in waiters { waiter.resume() }
        waiters = []
    }
}

// File-scope so the scripted closures (which must be Sendable) capture nothing.
private func receipt(_ id: String, at: Double = 5_000, origin: BackgroundOrigin = .schedule, state: BackgroundState = .posted,
                     messageId: String? = nil, reason: BackgroundReason? = nil) -> BackgroundReceipt {
    BackgroundReceipt(id: id, at: at, origin: origin, messageId: messageId, state: state, reason: reason)
}

private func page(_ items: [BackgroundReceipt], next: String? = nil, failed: Int = 0) -> BackgroundListReply {
    .page(BackgroundPage(items: items, next: next, failed: failed))
}

/// Receipt `n` of a box that holds 50, newest first; `failing` are still failed. File-scope so the scripted
/// (Sendable) closures capture nothing.
private func numbered50(_ range: ClosedRange<Int>, failing: Set<Int> = [], skipping: Set<Int> = []) -> [BackgroundReceipt] {
    range.compactMap { n in
        guard !skipping.contains(n) else { return nil }
        return receipt(String(format: "r%02d", n), at: 100_000 - Double(n), state: failing.contains(n) ? .failed : .posted,
                       reason: failing.contains(n) ? .notSent : nil)
    }
}

@MainActor
final class BackgroundReceiptsStoreTests: XCTestCase {

    /// The event stores of the stores under test: a store only listens while its event store lives.
    private var eventStores: [MantaEventStore] = []

    private func make(scope: BackgroundScope = BackgroundScope(sessionId: "ses_1"), api: FakeBackgroundAPI)
        -> (BackgroundReceiptsStore, MantaEventStore, BackgroundTestStream) {
        let stream = BackgroundTestStream()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        eventStores.append(eventStore)
        let store = BackgroundReceiptsStore(scope: scope, api: api)
        store.bind(eventStore: eventStore)
        return (store, eventStore, stream)
    }

    private func waitUntil(_ condition: @escaping @MainActor () -> Bool, timeout: TimeInterval = 5.0) async {
        let start = Date()
        while Date().timeIntervalSince(start) < timeout {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
    }

    private func quietPeriod() async { try? await Task.sleep(nanoseconds: 300_000_000) }

    // MARK: Reads and triggers

    func testRefreshReadsPageOneOfItsScope() async {
        let api = FakeBackgroundAPI()
        // The one failure the box counts is on this page, so nothing asks for an older one.
        api.list = { _ in page([receipt("b", state: .failed, reason: .notSent), receipt("a")], next: "n1", failed: 1) }
        let (store, _, _) = make(api: api)
        await store.refresh()
        XCTAssertEqual(api.lists, [BackgroundListInput(sessionId: "ses_1", before: nil)])
        XCTAssertEqual(store.state.items.map(\.id), ["b", "a"])
        XCTAssertEqual(store.state.failed, 1)
    }

    func testARepeatedCursorIsNeverRequestedTwice() async {
        let api = FakeBackgroundAPI()
        // The box counts a failure that is on no page and answers every page with the same cursor.
        api.list = { _ in page([receipt("b"), receipt("a")], next: "n1", failed: 1) }
        let (store, _, _) = make(api: api)
        await store.refresh()
        XCTAssertEqual(api.lists, [BackgroundListInput(sessionId: "ses_1", before: nil),
                                   BackgroundListInput(sessionId: "ses_1", before: "n1")])
        XCTAssertEqual(store.state.items.map(\.id), ["b", "a"])
    }

    func testTheOrphanScopeAsksWithANullSession() async {
        let api = FakeBackgroundAPI()
        let (store, _, _) = make(scope: BackgroundScope(sessionId: nil), api: api)
        await store.refresh()
        XCTAssertEqual(api.lists, [BackgroundListInput(sessionId: nil, before: nil)])
    }

    func testAHintForThisScopeRereadsAndOneForAnotherDoesNot() async {
        let api = FakeBackgroundAPI()
        let (store, _, stream) = make(api: api)
        await store.refresh()
        XCTAssertEqual(api.lists.count, 1)

        stream.inject(#"{"kind":"background.changed","payload":{"sessionId":"ses_2"}}"#)
        stream.inject(#"{"kind":"background.changed","payload":{"sessionId":null}}"#)
        await quietPeriod()
        XCTAssertEqual(api.lists.count, 1, "another conversation's hint and an orphan hint are not this chat's")

        stream.inject(#"{"kind":"background.changed","payload":{"sessionId":"ses_1"}}"#)
        await waitUntil { api.lists.count == 2 }
        XCTAssertEqual(api.lists.count, 2)
    }

    func testAnUnreadableHintStillRereads() async {
        let api = FakeBackgroundAPI()
        let (store, _, stream) = make(api: api)
        await store.refresh()
        stream.inject(#"{"kind":"background.changed","payload":{"oops":1}}"#)
        await waitUntil { api.lists.count == 2 }
        XCTAssertEqual(api.lists.count, 2)
    }

    func testTheOrphanListRereadsOnAnOrphanHint() async {
        let api = FakeBackgroundAPI()
        let (store, _, stream) = make(scope: BackgroundScope(sessionId: nil), api: api)
        await store.refresh()
        stream.inject(#"{"kind":"background.changed","payload":{"sessionId":null}}"#)
        await waitUntil { api.lists.count == 2 }
        XCTAssertEqual(api.lists.count, 2)
        stream.inject(#"{"kind":"background.changed","payload":{"sessionId":"ses_1"}}"#)
        await quietPeriod()
        XCTAssertEqual(api.lists.count, 2)
    }

    func testAReconnectRereads() async {
        let api = FakeBackgroundAPI()
        let (store, _, stream) = make(api: api)
        await store.refresh()
        stream.connect()
        await waitUntil { api.lists.count == 2 }
        XCTAssertEqual(api.lists.count, 2)
    }

    func testOverlappingRefreshesCoalesceIntoOneRerun() async {
        let api = FakeBackgroundAPI()
        let gate = Gate()
        api.list = { _ in
            await gate.wait()
            return .page(BackgroundPage(items: [], next: nil, failed: 0))
        }
        let (store, _, _) = make(api: api)
        let first = Task { await store.refresh() }
        await waitUntil { api.lists.count == 1 }
        // three more triggers while the first read is in flight
        await store.refresh()
        await store.refresh()
        await store.refresh()
        XCTAssertEqual(api.lists.count, 1)
        await gate.open()
        await first.value
        XCTAssertEqual(api.lists.count, 2, "the three triggers became one re-run")
    }

    // MARK: Errors and older boxes

    func testAFailedReadKeepsTheRowsAndTheNextReadClearsTheError() async {
        let api = FakeBackgroundAPI()
        let (store, _, _) = make(api: api)
        api.list = { _ in page([receipt("a")], failed: 1) }
        await store.refresh()
        api.list = { _ in throw URLError(.notConnectedToInternet) }
        await store.refresh()
        XCTAssertEqual(store.state.items.map(\.id), ["a"])
        XCTAssertEqual(store.state.readError, "check the connection")
        api.list = { _ in page([receipt("a")], failed: 1) }
        await store.refresh()
        XCTAssertNil(store.state.readError)
    }

    func testAMalformedReplyIsAnErrorNotAnEmptyList() async throws {
        let api = FakeBackgroundAPI()
        let (store, _, _) = make(api: api)
        api.list = { _ in page([receipt("a")]) }
        await store.refresh()
        api.list = { _ in
            try JSONDecoder().decode(BackgroundListReply.self, from: Data(#"{"ok":true,"items":[{"id":"x"}],"failed":0}"#.utf8))
        }
        await store.refresh()
        XCTAssertEqual(store.state.items.map(\.id), ["a"], "the rows on screen are kept")
        XCTAssertEqual(store.state.readError, "the box sent an answer this app can't read")
    }

    func testAnOlderBoxIsSilent() async {
        let api = FakeBackgroundAPI()
        api.list = { _ in throw MantaError.server("unknown rpc channel: background:list") }
        let (store, _, _) = make(api: api)
        await store.refresh()
        XCTAssertEqual(store.state.availability, .unsupported)
        XCTAssertFalse(store.state.isVisible)
        XCTAssertNil(store.state.readError)
    }

    // MARK: Pages

    func testOlderPagesLoadOnDemand() async {
        let api = FakeBackgroundAPI()
        api.list = { input in
            input.before == nil ? page([receipt("b")], next: "n1") : page([receipt("a")], next: nil)
        }
        let (store, _, _) = make(api: api)
        await store.refresh()
        await store.loadMore()
        XCTAssertEqual(store.state.items.map(\.id), ["b", "a"])
        XCTAssertEqual(api.lists.map(\.before), [nil, "n1"])
        await store.loadMore()
        XCTAssertEqual(api.lists.count, 2, "nothing older: no request")
    }

    func testPagesLoadDownToTheOldestTranscriptMessage() async {
        let api = FakeBackgroundAPI()
        api.list = { input in
            switch input.before {
            case nil: return page([receipt("c", at: 9_000)], next: "n1")
            case "n1": return page([receipt("b", at: 5_000)], next: "n2")
            default: return page([receipt("a", at: 1_000)], next: nil)
            }
        }
        let (store, _, _) = make(api: api)
        store.setTranscriptFloor(2_000)
        await store.refresh()
        XCTAssertEqual(store.state.items.map(\.id), ["c", "b", "a"], "an older prompt might be one of these receipts")
        // a window that widens later keeps going
        let wider = FakeBackgroundAPI()
        wider.list = { input in
            input.before == nil ? page([receipt("n", at: 9_000)], next: "m1") : page([receipt("o", at: 100)], next: nil)
        }
        let (second, _, _) = make(api: wider)
        await second.refresh()
        XCTAssertEqual(second.state.items.map(\.id), ["n"])
        second.setTranscriptFloor(50)
        await waitUntil { second.state.items.count == 2 }
        XCTAssertEqual(second.state.items.map(\.id), ["n", "o"])
    }

    func testFailuresTheBoxCountsAreFoundAcrossPages() async {
        let api = FakeBackgroundAPI()
        api.list = { input in
            input.before == nil ? page([receipt("b")], next: "n1", failed: 1)
                                : page([receipt("a", state: .failed, reason: .notSent)], next: nil, failed: 1)
        }
        let (store, _, _) = make(api: api)
        await store.refresh()
        XCTAssertEqual(store.state.items.map(\.id), ["b", "a"])
        XCTAssertEqual(BackgroundHeader(items: store.state.items, failed: store.state.failed).failureLine,
                       "1 failed · Scheduled check · Not delivered")
    }

    // MARK: Transcript sources

    func testSourcesRepublishOnlyWhenAPromptMapChanged() async {
        let api = FakeBackgroundAPI()
        api.list = { _ in page([receipt("r1", messageId: "m1"), receipt("r2", state: .waiting)]) }
        let (store, _, _) = make(api: api)
        var published: [[String: BackgroundSourceRow]] = []
        let sink = store.$sources.dropFirst().sink { published.append($0) }
        await store.refresh()
        await store.refresh()
        XCTAssertEqual(published.count, 1)
        XCTAssertEqual(published.first?["m1"]?.source, "Scheduled check")
        XCTAssertNil(published.first?["m2"])
        sink.cancel()
    }

    // MARK: Original text

    func testOriginalTextIsReadOnceAndRetriedAfterAFailure() async {
        let api = FakeBackgroundAPI()
        let (store, _, _) = make(api: api)
        api.detail = { _ in throw URLError(.timedOut) }
        await store.loadDetail("r1")
        XCTAssertEqual(store.state.details.values["r1"], .failed("check the connection"))
        api.detail = { _ in .text("check the build") }
        await store.loadDetail("r1")
        XCTAssertEqual(store.state.details.values["r1"], .text("check the build"))
        await store.loadDetail("r1")
        XCTAssertEqual(api.details.count, 2, "read text is cached")
        XCTAssertEqual(api.details.first, BackgroundDetailInput(sessionId: "ses_1", id: "r1"))
    }

    // MARK: A refresh re-reads what was loaded

    func testALateConfirmationReplacesTheStaleFailureAfterAReconnect() async {
        let api = FakeBackgroundAPI()
        api.list = { input in
            input.before == nil ? page(numbered50(1...25), next: "n1", failed: 1) : page(numbered50(26...50, failing: [30]), next: nil, failed: 1)
        }
        let (store, _, stream) = make(api: api)
        await store.refresh()
        await store.loadMore()
        XCTAssertEqual(store.state.items.count, 50)
        XCTAssertEqual(store.state.failedLoaded, 1)
        // offline: r30 was confirmed. The reconnect's page one is identical to the first 25.
        api.list = { input in
            input.before == nil ? page(numbered50(1...25), next: "n1", failed: 0) : page(numbered50(26...50), next: nil, failed: 0)
        }
        stream.connect()
        await waitUntil { store.state.failedLoaded == 0 && !store.state.isRevalidating }
        XCTAssertEqual(store.state.items.count, 50)
        XCTAssertEqual(store.state.items.first(where: { $0.id == "r30" })?.state, .posted)
        XCTAssertEqual(store.state.failedLoaded, 0, "the stale failure did not survive the refresh")
        XCTAssertEqual(api.lists.map(\.before), [nil, "n1", nil, "n1"], "the loaded page was read again, once")
    }

    func testAnOrphanThatVanishedIsGoneAfterTheRefresh() async {
        let api = FakeBackgroundAPI()
        api.list = { input in
            input.before == nil ? page(numbered50(1...25, failing: [3]), next: "n1", failed: 2)
                                : page(numbered50(26...50, failing: [40]), next: nil, failed: 2)
        }
        let (store, _, _) = make(scope: BackgroundScope(sessionId: nil), api: api)
        await store.refresh()
        await store.loadMore()
        XCTAssertEqual(store.state.failedLoaded, 2)
        api.list = { input in
            input.before == nil ? page(numbered50(1...25, failing: [3]), next: "n1", failed: 1)
                                : page(numbered50(26...50, skipping: [40]), next: nil, failed: 1)
        }
        await store.refresh()
        XCTAssertFalse(store.state.items.contains(where: { $0.id == "r40" }))
        XCTAssertEqual(store.state.items.count, 49)
        XCTAssertEqual(store.state.failedLoaded, 1)
        XCTAssertFalse(store.state.isRevalidating)
    }

    func testAReplyOfAnEarlierGenerationIsDiscardedByTheStore() async {
        let api = FakeBackgroundAPI()
        let gate = Gate()
        api.list = { input in
            if input.before == "n1" {
                await gate.wait() // the older page's reply is held while a refresh completes
                return page([receipt("old", state: .failed, reason: .notSent)], next: nil, failed: 1)
            }
            return page([receipt("b"), receipt("a")], next: "n1", failed: 0)
        }
        let (store, _, _) = make(api: api)
        await store.refresh()
        let inFlight = Task { await store.loadMore() }
        await waitUntil { api.lists.count == 2 }
        await store.refresh() // a new generation; its page one has the same cursor n1
        await gate.open()
        await inFlight.value
        XCTAssertFalse(store.state.items.contains(where: { $0.id == "old" }), "the held reply belongs to the previous generation")
        XCTAssertFalse(store.state.loadingMore)
    }

    func testAListPagedPastTwentyPagesIsReadAgainToItsFullDepth() async {
        let api = FakeBackgroundAPI()
        api.list = { input in
            let n = input.before.flatMap { Int($0.dropFirst()) } ?? -1
            let id = n + 1
            return page([receipt("p\(id)", at: 900_000 - Double(id))], next: id == 30 ? nil : "c\(id)")
        }
        let (store, _, _) = make(api: api)
        await store.refresh()
        for _ in 1...30 { await store.loadMore() }
        XCTAssertEqual(store.state.items.count, 31)
        let before = api.lists.count
        // p28 is now failed on the box; everything else is unchanged
        api.list = { input in
            let n = input.before.flatMap { Int($0.dropFirst()) } ?? -1
            let id = n + 1
            return page([receipt("p\(id)", at: 900_000 - Double(id), state: id == 28 ? .failed : .posted, reason: id == 28 ? .notSent : nil)],
                        next: id == 30 ? nil : "c\(id)", failed: 1)
        }
        await store.refresh()
        XCTAssertEqual(api.lists.count - before, 31, "page one and all 30 older pages were read again")
        XCTAssertEqual(store.state.items.count, 31)
        XCTAssertEqual(store.state.items.first(where: { $0.id == "p28" })?.state, .failed)
        XCTAssertFalse(store.state.isRevalidating)
    }

    func testAFailedRevalidationReadKeepsTheRowsAndARetryFinishesIt() async {
        let api = FakeBackgroundAPI()
        api.list = { input in
            input.before == nil ? page(numbered50(1...25), next: "n1", failed: 1) : page(numbered50(26...50, failing: [30]), next: nil, failed: 1)
        }
        let (store, _, _) = make(api: api)
        await store.refresh()
        await store.loadMore()
        api.list = { input in
            if input.before != nil { throw URLError(.notConnectedToInternet) }
            return page(numbered50(1...25), next: "n1", failed: 1)
        }
        await store.refresh()
        XCTAssertEqual(store.state.items.count, 50, "an unconfirmed failure stays visible when the re-read fails")
        XCTAssertEqual(store.state.failedLoaded, 1)
        XCTAssertEqual(store.state.moreError, "check the connection")
        api.list = { input in
            input.before == nil ? page(numbered50(1...25), next: "n1") : page(numbered50(26...50), next: nil)
        }
        await store.loadMore()
        XCTAssertEqual(store.state.failedLoaded, 0)
        XCTAssertFalse(store.state.isRevalidating)
    }

    func testAGoneReceiptSaysSo() async {
        let api = FakeBackgroundAPI()
        api.detail = { _ in .refused(.notFound) }
        let (store, _, _) = make(api: api)
        await store.loadDetail("r9")
        XCTAssertEqual(store.state.details.values["r9"], .gone)
    }
}

// MARK: - The real client's §4 request / reply

private final class BackgroundRPCStub: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var body = "{}"
    nonisolated(unsafe) static var lastPath = ""
    nonisolated(unsafe) static var lastAuth: String?
    nonisolated(unsafe) static var lastArgs: Data?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lastPath = request.url?.lastPathComponent ?? ""
        Self.lastAuth = request.value(forHTTPHeaderField: "Authorization")
        var data = request.httpBody
        if data == nil, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var collected = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                collected.append(buffer, count: n)
            }
            data = collected
        }
        Self.lastArgs = data
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    static func client() -> MantaAPIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BackgroundRPCStub.self]
        return MantaAPIClient(serverURL: URL(string: "https://box.example")!, tokenProvider: { "tok" }, session: URLSession(configuration: config))
    }
}

final class BackgroundClientTests: XCTestCase {

    func testListSpeaksTheSpecRequestAndDecodesTheReply() async throws {
        BackgroundRPCStub.body = #"{"result":{"ok":true,"items":[{"id":"r1","at":1800000000000,"origin":"schedule","topicId":null,"project":null,"messageId":null,"state":"cancelled","reason":"schedule-cancelled","leaderId":null}],"next":null,"failed":0}}"#
        let reply = try await BackgroundRPCStub.client().backgroundList(BackgroundListInput(sessionId: nil, before: nil))
        XCTAssertEqual(BackgroundRPCStub.lastPath, "background:list")
        XCTAssertEqual(BackgroundRPCStub.lastAuth, "Bearer tok")
        let sent = try XCTUnwrap(BackgroundRPCStub.lastArgs)
        XCTAssertEqual(String(decoding: sent, as: UTF8.self), #"{"args":[{"sessionId":null}]}"#)
        guard case .page(let page) = reply else { return XCTFail("expected a page") }
        XCTAssertEqual(page.items.first?.state, .cancelled)
        XCTAssertEqual(page.items.first?.reason, .scheduleCancelled)
    }

    func testARefusalIsAValueAndAnUnknownChannelThrowsTheOlderBoxError() async throws {
        BackgroundRPCStub.body = #"{"result":{"ok":false,"code":"UNAVAILABLE"}}"#
        let refused = try await BackgroundRPCStub.client().backgroundList(BackgroundListInput(sessionId: "ses_1", before: "c1"))
        XCTAssertEqual(refused, .refused(.unavailable))

        BackgroundRPCStub.body = #"{"error":"unknown rpc channel: background:list"}"#
        do {
            _ = try await BackgroundRPCStub.client().backgroundList(BackgroundListInput(sessionId: "ses_1", before: nil))
            XCTFail("expected a throw")
        } catch {
            XCTAssertTrue(BoxCapabilities.isUnknownChannel(error))
        }
    }

    func testDetailSpeaksTheSpecRequest() async throws {
        BackgroundRPCStub.body = #"{"result":{"ok":true,"text":"check the build"}}"#
        let reply = try await BackgroundRPCStub.client().backgroundDetail(BackgroundDetailInput(sessionId: "ses_1", id: "r1"))
        XCTAssertEqual(reply, .text("check the build"))
        XCTAssertEqual(BackgroundRPCStub.lastPath, "background:detail")
    }

    func testANullOrMissingResultIsAnErrorNotAnEmptyList() async {
        BackgroundRPCStub.body = #"{"result":null}"#
        do {
            _ = try await BackgroundRPCStub.client().backgroundList(BackgroundListInput(sessionId: nil, before: nil))
            XCTFail("a null result must throw")
        } catch {
            XCTAssertFalse(BoxCapabilities.isUnknownChannel(error))
        }
    }
}
