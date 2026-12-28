import XCTest
@testable import MantaUI

// ===========================================================================
// HandoffStore reliability, against scripted `handoff:list` answers (Mac-only: the
// store needs Combine/SwiftUI). The pure decisions are in HandoffModelsTests.
//
//  - a record the box no longer lists is dropped, but not one learned while the read was in flight;
//  - the first read of a chat's handoff state is retried on a 2s / 4s / 8s backoff;
//  - on a box without `chain.predecessors` a failed hop of the per-hop walk is not
//    remembered as walked, so the next refresh completes the list;
//  - a `chain` answer supersedes a per-hop walk still in flight.
// ===========================================================================

/// A scripted `/rpc` stub. The answers are per `<channel>:<sessionId>` for `handoff:list` (every other channel is
/// just its channel name), played in order; the last one repeats. `.hold` keeps the request open until `release`.
private final class HandoffListStub: URLProtocol, @unchecked Sendable {
    enum Step: Sendable {
        case fail
        case ok(String)
        case hold
    }

    nonisolated(unsafe) private static var scripts: [String: [Step]] = [:]
    nonisolated(unsafe) private static var counts: [String: Int] = [:]
    nonisolated(unsafe) private static var payloads: [String: [[String: Any]]] = [:]
    nonisolated(unsafe) private static var held: [String: [HandoffListStub]] = [:]
    private static let lock = NSLock()

    static func reset() {
        lock.lock(); defer { lock.unlock() }
        scripts = [:]; counts = [:]; payloads = [:]; held = [:]
    }

    static func script(_ key: String, _ steps: [Step]) {
        lock.lock(); defer { lock.unlock() }
        scripts[key] = steps
    }

    static func count(_ key: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return counts[key] ?? 0
    }

    /// The payload objects sent on `key`, in order.
    static func sent(_ key: String) -> [[String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return payloads[key] ?? []
    }

    /// Answer the oldest held request on `key`.
    static func release(_ key: String, with body: String) {
        var next: HandoffListStub?
        lock.lock()
        if var queue = held[key], !queue.isEmpty {
            next = queue.removeFirst()
            held[key] = queue
        }
        lock.unlock()
        next?.reply(body)
    }

    static func client() -> MantaAPIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [HandoffListStub.self]
        return MantaAPIClient(serverURL: URL(string: "https://box.example")!, tokenProvider: { "tok" }, session: URLSession(configuration: config))
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let channel = request.url?.lastPathComponent ?? ""
        let payload = Self.payload(of: request)
        let key = (payload?["sessionId"] as? String).map { "\(channel):\($0)" } ?? channel
        Self.lock.lock()
        if let payload { Self.payloads[key, default: []].append(payload) }
        let call = Self.counts[key] ?? 0
        Self.counts[key] = call + 1
        var step = Step.ok(#"{"result":null}"#)
        if let script = Self.scripts[key], !script.isEmpty { step = script[min(call, script.count - 1)] }
        if case .hold = step { Self.held[key, default: []].append(self) }
        Self.lock.unlock()
        switch step {
        case .hold: break
        case .fail: reply(#"{"error":"boom"}"#)
        case .ok(let body): reply(body)
        }
    }

    override func stopLoading() {}

    private func reply(_ body: String) {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    private static func payload(of request: URLRequest) -> [String: Any]? {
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
        guard let data,
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let first = (object["args"] as? [Any])?.first as? [String: Any] else { return nil }
        return first
    }
}

private actor WaitLog {
    private(set) var delays: [UInt64] = []
    func record(_ nanoseconds: UInt64) { delays.append(nanoseconds) }
}

@MainActor
final class HandoffStoreTests: XCTestCase {

    private let list = "handoff:list:ses_a"
    private let second: UInt64 = 1_000_000_000

    override func setUp() {
        super.setUp()
        HandoffListStub.reset()
    }

    private func makeStore(_ log: WaitLog, capabilities: Set<String> = []) -> HandoffStore {
        let box = BoxCapabilitiesStore(load: { throw MantaError.transport("not asked") })
        box.apply(capabilities)
        return HandoffStore(
            sessionId: "ses_a", api: HandoffListStub.client(), eventStore: MantaEventStore(),
            capabilities: box, wait: { nanoseconds in await log.record(nanoseconds) }
        )
    }

    private func chain(_ ids: [String]) -> String {
        let entries = ids.map { #"{"id":"\#($0)","title":"title of \#($0)"}"# }.joined(separator: ",")
        return #"{"result":{"records":[],"links":null,"chain":{"predecessors":[\#(entries)]}}}"#
    }

    /// A box without `chain`: only this session's links.
    private func legacy(replaces: String?) -> String {
        let replaces = replaces.map { #""replaces":"\#($0)","# } ?? ""
        return #"{"result":{"records":[],"links":{\#(replaces)"branches":[]}}}"#
    }

    private func settle() async {
        try? await Task.sleep(for: .milliseconds(150))
    }

    // MARK: - Records the box deleted

    private let preparing = #"{"id":"hof_1","fromSessionId":"ses_a","trigger":"auto","state":"generating"}"#

    private func listing(_ records: String) -> String {
        #"{"result":{"records":[\#(records)],"links":null}}"#
    }

    func testACardTheBoxNoLongerListsGoesAway() async {
        HandoffListStub.script(list, [.ok(listing(preparing)), .ok(listing(""))])
        let store = makeStore(WaitLog())

        store.refresh()
        let shown = await eventually { store.records.keys.sorted() == ["hof_1"] }
        XCTAssertTrue(shown)

        store.refresh()
        let dropped = await eventually { store.records.isEmpty }
        XCTAssertTrue(dropped, "the box deleted it: the card must not stay on Preparing")
    }

    func testACardCreatedWhileAReadIsInFlightSurvivesThatReadsAnswer() async {
        HandoffListStub.script(list, [.hold])
        HandoffListStub.script("handoff:create:ses_a", [.ok(#"{"result":{"handoff":\#(preparing)}}"#)])
        let store = makeStore(WaitLog())

        store.refresh()
        let reading = await eventually { HandoffListStub.count(self.list) == 1 }
        XCTAssertTrue(reading)
        store.create(trigger: "user")
        let created = await eventually { store.records["hof_1"] != nil }
        XCTAssertTrue(created)

        HandoffListStub.release(list, with: listing(""))
        await settle()
        XCTAssertEqual(store.records.keys.sorted(), ["hof_1"])
    }

    // MARK: - Presses and sends

    func testOnlyABoxWithHandoffRunIsAskedToStartByItself() async {
        HandoffListStub.script("handoff:create:ses_a", [.ok(#"{"result":{"handoff":\#(preparing)}}"#)])
        let older = makeStore(WaitLog(), capabilities: ["handoff-thread-1"])
        older.create(trigger: "user")
        let asked = await eventually { older.records["hof_1"] != nil }
        XCTAssertTrue(asked)
        let newer = makeStore(WaitLog(), capabilities: ["handoff-thread-1", "handoff-run-1"])
        newer.create(trigger: "button")
        let askedAgain = await eventually { newer.records["hof_1"] != nil }
        XCTAssertTrue(askedAgain)

        let sent = HandoffListStub.sent("handoff:create:ses_a")
        XCTAssertEqual(sent.map { $0["start"] as? Bool }, [nil, true])
        XCTAssertEqual(sent.map { $0["trigger"] as? String }, ["user", "button"])
    }

    func testASendDismissesASuggestionAndAFailureButNothingElse() async {
        HandoffListStub.script("handoff:dismiss", [.ok(#"{"result":{"handoff":{"id":"hof_1","state":"cancelled"}}}"#)])
        let store = makeStore(WaitLog())
        store.messageSent(row: HandoffThreadState(id: "hof_1", state: .waiting))
        store.messageSent(row: HandoffThreadState(id: "hof_1", state: .running, paused: true))
        store.messageSent(row: nil)
        store.messageSent(row: HandoffThreadState(id: "hof_1", state: .suggested))
        let dismissed = await eventually { store.records["hof_1"] != nil }
        XCTAssertTrue(dismissed)
        await settle()
        store.messageSent(row: HandoffThreadState(id: "hof_1", state: .failed))
        let again = await eventually { HandoffListStub.count("handoff:dismiss") == 2 }
        XCTAssertTrue(again)
        XCTAssertEqual(HandoffListStub.sent("handoff:dismiss").map { $0["silence"] as? Bool }, [true, false])
    }

    // MARK: - The first read is retried

    func testAFailedFirstReadIsRetriedAfterTwoThenFourSecondsAndStopsOnceItAnswers() async {
        HandoffListStub.script(list, [.fail, .fail, .ok(chain(["ses_p"]))])
        let log = WaitLog()
        let store = makeStore(log)

        store.refresh()

        let loaded = await eventually { store.previous.map(\.sessionId) == ["ses_p"] }
        XCTAssertTrue(loaded, "the third read answers and the list appears")
        let delays = await log.delays
        XCTAssertEqual(delays, [2 * second, 4 * second])
        await settle()
        XCTAssertEqual(HandoffListStub.count(list), 3, "answered once: no further retry")
    }

    func testAFirstReadThatNeverAnswersIsRetriedThreeTimesThenLeftAlone() async {
        HandoffListStub.script(list, [.fail])
        let log = WaitLog()
        let store = makeStore(log)

        store.refresh()

        let retried = await eventually { HandoffListStub.count(list) == 4 }
        XCTAssertTrue(retried)
        await settle()
        let delays = await log.delays
        XCTAssertEqual(delays, [2 * second, 4 * second, 8 * second])
        XCTAssertEqual(HandoffListStub.count(list), 4, "one read and three retries, then it waits for a frame or reconnect")
        XCTAssertTrue(store.previous.isEmpty)
    }

    // MARK: - The per-hop walk (a box without chain.predecessors)

    func testAFailedHopIsWalkedAgainOnTheNextRefreshAndTheListCompletes() async {
        HandoffListStub.script(list, [.ok(legacy(replaces: "ses_b"))])
        HandoffListStub.script("handoff:list:ses_b", [.fail, .ok(legacy(replaces: "ses_c"))])
        HandoffListStub.script("handoff:list:ses_c", [.ok(legacy(replaces: nil))])
        let store = makeStore(WaitLog())

        store.refresh()
        let partial = await eventually { store.previous.map(\.sessionId) == ["ses_b"] }
        XCTAssertTrue(partial, "the hop behind ses_b failed: the list is short, for now")

        store.refresh()
        let complete = await eventually { store.previous.map(\.sessionId) == ["ses_b", "ses_c"] }
        XCTAssertTrue(complete, "the failed hop was not remembered as walked")
        XCTAssertEqual(HandoffListStub.count("handoff:list:ses_b"), 2)

        // A finished walk is remembered: an unchanged answer does not walk again.
        store.refresh()
        let refreshed = await eventually { HandoffListStub.count(self.list) == 3 }
        XCTAssertTrue(refreshed)
        await settle()
        XCTAssertEqual(HandoffListStub.count("handoff:list:ses_b"), 2)
        XCTAssertEqual(HandoffListStub.count("handoff:list:ses_c"), 1)
        XCTAssertEqual(store.previous.map(\.sessionId), ["ses_b", "ses_c"])
    }

    func testAFreshChainSupersedesAWalkStillInFlight() async {
        HandoffListStub.script(list, [.ok(legacy(replaces: "ses_b")), .ok(chain(["ses_x"]))])
        HandoffListStub.script("handoff:list:ses_b", [.hold])
        let store = makeStore(WaitLog())

        store.refresh()
        let walking = await eventually { HandoffListStub.count("handoff:list:ses_b") == 1 }
        XCTAssertTrue(walking, "the walk is waiting on ses_b")

        store.refresh()
        let superseded = await eventually { store.previous.map(\.sessionId) == ["ses_x"] }
        XCTAssertTrue(superseded, "the chain answer is read as is")

        // The old walk now finishes — and one hop further — but its answer is stale.
        HandoffListStub.release("handoff:list:ses_b", with: legacy(replaces: "ses_z"))
        await settle()
        XCTAssertEqual(store.previous.map(\.sessionId), ["ses_x"])
    }
}
