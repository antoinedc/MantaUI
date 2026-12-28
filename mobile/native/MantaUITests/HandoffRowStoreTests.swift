import XCTest
@testable import MantaUI

// ===========================================================================
// The handoff row and the composer's pause in `ChatSessionStore` (Mac-only: the
// store needs Combine/SwiftUI). Both come from the box's answers alone: nothing
// here waits on a clock of the app's own.
// ===========================================================================

/// Answers `thread:get` with the row of the moment; every other channel answers null.
private final class ThreadRowStub: URLProtocol {
    nonisolated(unsafe) static var row = ""
    nonisolated(unsafe) static var reads = 0

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = #"{"result":null}"#
        if request.url?.lastPathComponent == "thread:get" {
            Self.reads += 1
            body = #"{"result":{"threadId":"t","liveSessionId":"ses","parts":[{"sessionId":"ses"}]\#(Self.row)}}"#
        }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

private final class HandoffEventStream: MantaEventStreamControl {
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
}

@MainActor
final class HandoffRowStoreTests: XCTestCase {

    override func setUp() {
        super.setUp()
        ThreadRowStub.row = ""
        ThreadRowStub.reads = 0
    }

    private func row(_ state: String, paused: Bool = false) -> String {
        #","handoff":{"id":"hof_1","state":"\#(state)","paused":\#(paused)}"#
    }

    private let stream = HandoffEventStream()

    private func makeStore(_ capabilities: Set<String>) -> ChatSessionStore {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ThreadRowStub.self]
        let api = MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil },
                                 session: URLSession(configuration: config))
        let box = BoxCapabilitiesStore(load: { throw MantaError.transport("not asked") })
        box.apply(capabilities)
        let events = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        return ChatSessionStore(sessionId: "ses", eventStore: events, api: api, mutationPolicy: .allowed, capabilities: box)
    }

    private func hasRow(_ store: ChatSessionStore) -> Bool {
        store.rows.contains { $0.id == "handoff-state" }
    }

    func testTheRowAndThePauseFollowEachAnswerOfTheBox() async {
        ThreadRowStub.row = row("running", paused: true)
        let store = makeStore(["handoff-thread-1", "handoff-run-1"])
        // Opened mid-handoff (also a reload): paused from the first answer.
        store.refreshThread()
        let paused = await eventually { store.handoffPaused }
        XCTAssertTrue(paused)
        XCTAssertTrue(hasRow(store))

        // The box's deadline: the row stays, the composer is back.
        ThreadRowStub.row = row("running")
        store.refreshThread()
        let deadline = await eventually { !store.handoffPaused }
        XCTAssertTrue(deadline)
        XCTAssertEqual(store.handoffRow?.state, .running)

        ThreadRowStub.row = row("waiting")
        store.refreshThread()
        let waiting = await eventually { store.handoffRow?.state == .waiting }
        XCTAssertTrue(waiting)
        XCTAssertFalse(store.handoffPaused)

        ThreadRowStub.row = ""
        store.refreshThread()
        let gone = await eventually { !self.hasRow(store) }
        XCTAssertTrue(gone)
    }

    func testABoxThatQueuesNeverPausesDuringAHandoff() async {
        ThreadRowStub.row = row("running", paused: true)
        let store = makeStore(["handoff-thread-1", "handoff-run-1", "handoff-queue-1"])
        store.refreshThread()
        let running = await eventually { store.handoffRow?.state == .running }
        XCTAssertTrue(running)
        XCTAssertTrue(store.handingOff)
        XCTAssertFalse(store.handoffPaused)
        XCTAssertFalse(store.refusedWhilePaused())
        XCTAssertTrue(hasRow(store))
    }

    func testAnOlderBoxStillPausesDuringAHandoff() async {
        ThreadRowStub.row = row("running", paused: true)
        let store = makeStore(["handoff-thread-1", "handoff-run-1"])
        store.refreshThread()
        let paused = await eventually { store.handoffPaused }
        XCTAssertTrue(paused)
        XCTAssertFalse(store.handingOff)
        XCTAssertTrue(store.refusedWhilePaused())
    }

    /// What VoiceOver says of the reading the store hands it, once the box has answered with a running handoff.
    private func startWords(_ capabilities: Set<String>) async -> String? {
        ThreadRowStub.row = row("running", paused: true)
        let store = makeStore(capabilities)
        store.refreshThread()
        let read = await eventually { store.announcedHandoff?.row?.state == .running }
        XCTAssertTrue(read)
        guard let reading = store.announcedHandoff else { return nil }
        var voice = HandoffAnnouncer()
        return voice.announce(reading.row, sessionId: reading.sessionId, draft: "")
    }

    func testVoiceOverIsNotToldOfAPauseOnABoxThatQueues() async {
        let words = await startWords(["handoff-thread-1", "handoff-run-1", "handoff-queue-1"])
        XCTAssertEqual(words, "Handing off.")
    }

    func testVoiceOverIsToldOfThePauseOnAnOlderBox() async {
        let words = await startWords(["handoff-thread-1", "handoff-run-1"])
        XCTAssertEqual(words, "Handing off. You can write again in a moment.")
    }

    func testAHandoffEventReadsTheRowAgain() async {
        let store = makeStore(["handoff-thread-1", "handoff-run-1"])
        let first = await eventually { ThreadRowStub.reads >= 1 }
        XCTAssertTrue(first)

        ThreadRowStub.row = row("running", paused: true)
        stream.onMessage?(#"{"kind":"handoff","payload":{"id":"hof_1","fromSessionId":"ses","state":"starting"}}"#)

        let paused = await eventually { store.handoffPaused }
        XCTAssertTrue(paused)
    }

    func testABoxWithoutHandoffRunOffersASuggestionAndNeverPauses() async {
        ThreadRowStub.row = row("running", paused: true)
        let store = makeStore(["handoff-thread-1"])
        store.refreshThread()
        let read = await eventually { ThreadRowStub.reads >= 1 }
        XCTAssertTrue(read)
        store.setRecordsHandoff(HandoffThreadState(id: "hof_1", state: .suggested), sessionId: "ses")
        XCTAssertEqual(store.handoffRow?.state, .suggested)
        XCTAssertFalse(store.handoffPaused)
        XCTAssertTrue(hasRow(store))
    }

    func testRecordsAreNotReadAsTheRowOfABoxThatAnswersItItself() {
        let store = makeStore(["handoff-thread-1", "handoff-run-1"])
        store.setRecordsHandoff(HandoffThreadState(id: "hof_1", state: .suggested), sessionId: "ses")
        XCTAssertNil(store.handoffRow)
    }
}
