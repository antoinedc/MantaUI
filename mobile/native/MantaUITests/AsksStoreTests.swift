import XCTest
@testable import MantaUI

/// Decoding the box's answers, and the store's reading, seen and visit rules. Invented data.
@MainActor
final class AsksStoreTests: XCTestCase {

    /// A box whose list read can be held open.
    @MainActor
    private final class FakeBox {
        var boxId = "box_1"
        var supported: Bool? = true
        var answer: Result<AsksList, Error> = .success(AsksStoreTests.list([]))
        var seenFailure: Error?
        var found: AskPlace?
        private(set) var calls: [String] = []
        var hold = false
        private var held: [CheckedContinuation<Void, Never>] = []

        var reads: Int { calls.filter { $0.hasPrefix("list ") }.count }

        private func list(_ project: String) async throws -> AsksList {
            calls.append("list \(project)")
            if hold { await withCheckedContinuation { held.append($0) } }
            return try answer.get()
        }

        private func seen(_ ask: String) throws {
            calls.append("seen \(ask)")
            if let seenFailure { throw seenFailure }
        }

        private func find(_ lookup: AskLookup) -> AskPlace? {
            calls.append("find")
            return found
        }

        /// Lets every held read answer, and holds no later one: a broken store fails rather than hangs.
        func release() {
            hold = false
            held.forEach { $0.resume() }
            held = []
        }

        func api() -> AsksAPI {
            AsksAPI(box: { self.boxId }, supported: { self.supported },
                    list: { try await self.list($0) }, seen: { try await self.seen($0) },
                    find: { await self.find($0) })
        }
    }

    private nonisolated static func list(_ asks: [AskLine]) -> AsksList {
        .enabled(AsksContent(asks: asks, untied: 0, filed: [], finishes: []))
    }

    private func line(_ id: String, _ state: AskState, seen: Bool = false) -> AskLine {
        AskLine(id: id, state: state, seen: seen)
    }

    private func store(_ box: FakeBox, at time: Double = 1_000) -> AsksStore {
        AsksStore(project: "harbor", api: box.api(), now: { Date(timeIntervalSince1970: time) })
    }

    private func settle() async {
        for _ in 0..<50 { await Task.yield() }
    }

    // MARK: - Decoding

    func testALinesHeldItemsAreReadAndMayBeAbsent() throws {
        func read(_ held: String) throws -> AskLine {
            let json = #"{"id":"a","title":"T","state":"needs","line":"L","movedAt":1,"#
                + held + #""open":{"sessionId":"s","cwd":"/c"}}"#
            return try JSONDecoder().decode(AskLine.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try read(#""held":["itm_1","itm_2"],"#).held, ["itm_1", "itm_2"])
        XCTAssertNil(try read("").held)
    }

    func testAnUnknownStateMissingAndExtraFieldsKeepTheWholeList() throws {
        let json = """
        {"enabled":true,"extra":1,"asks":[
          {"id":"ask_a","title":"Berths","state":"paused","line":"Looking","movedAt":2,
           "open":{"sessionId":"ses_a","cwd":"/home/sam/harbor","extra":true},"extra":{}},
          {"id":"ask_b","title":"Calendar","state":"running","line":"Testing","movedAt":1,"seen":false,
           "open":{"sessionId":"ses_b","cwd":"/home/sam/harbor"},
           "runs":[{"id":"job_1","line":"Checked","state":"odd"},{"id":"job_2","line":"Tried","state":"done","sessionId":"ses_r"}]}
        ]}
        """
        let list = try JSONDecoder().decode(AsksList.self, from: Data(json.utf8))
        guard case .enabled(let content) = list else { return XCTFail("expected a list") }
        XCTAssertEqual(content.asks.map(\.state), [.waiting, .running])
        XCTAssertEqual(content.asks[0].runs, [])
        XCTAssertFalse(content.asks[0].dropped)
        XCTAssertEqual(content.asks[1].runs.map(\.sessionId), [nil, "ses_r"])
        XCTAssertEqual(content.filed, [])
        XCTAssertEqual(content.finishes, [])
    }

    func testTheOtherPayloads() throws {
        let decoder = JSONDecoder()
        XCTAssertEqual(try decoder.decode(AsksList.self, from: Data(#"{"enabled":false}"#.utf8)), .disabled)
        XCTAssertEqual(try decoder.decode(AsksChangedHint.self, from: Data(#"{"project":"harbor","x":1}"#.utf8)),
                       AsksChangedHint(project: "harbor"))
        XCTAssertEqual(try decoder.decode(AskPlace.self, from: Data(#"{"project":"harbor","ask":"ask_a"}"#.utf8)),
                       AskPlace(project: "harbor", ask: "ask_a"))
        XCTAssertEqual(BoxCapability.sideChats.rawValue, "side-chats-1")
    }

    // MARK: - An older box (criterion 9)

    func testAnOlderBoxIsNeverAsked() async throws {
        let box = FakeBox()
        box.supported = false
        let store = store(box)
        await store.load()
        await store.changed(AsksChangedHint(project: "harbor"))
        await store.changed(nil)
        await store.seen("ask_a")
        let api = box.api()
        let bySession = try await api.find(.session("ses_a"))
        let byQuestion = try await api.find(.question("tq_1"))
        XCTAssertNil(bySession)
        XCTAssertNil(byQuestion)
        do {
            try await api.seen("ask_a")
            XCTFail("expected a refusal")
        } catch {}
        XCTAssertEqual(box.calls, [])
        XCTAssertNil(store.list)
        XCTAssertNil(store.readAt)
        XCTAssertFalse(store.showsList)
        XCTAssertFalse(store.offline)
        XCTAssertNil(store.error)
    }

    func testABoxThatCannotBeAskedWhatItDoesIsNotAnOlderOne() async {
        let box = FakeBox()
        box.answer = .success(Self.list([line("ask_a", .running)]))
        let store = store(box)
        await store.load()
        box.supported = nil
        await store.load()
        XCTAssertEqual(store.lines.map(\.id), ["ask_a"])
        XCTAssertTrue(store.offline)
        XCTAssertEqual(box.reads, 1)
        do {
            _ = try await box.api().find(.session("ses_a"))
            XCTFail("a lookup that couldn't be made is not \"no line\"")
        } catch {}
    }

    // MARK: - Reading (criterion 11)

    func testTenChangesDuringOneReadCauseExactlyOneMore() async {
        let box = FakeBox()
        box.hold = true
        let store = store(box)
        let first = Task { await store.load() }
        while box.reads < 1 { await Task.yield() }
        let changes = (0..<10).map { _ in Task { await store.changed(AsksChangedHint(project: "harbor")) } }
        await settle()
        XCTAssertEqual(box.reads, 1, "one read at a time")
        box.release()
        await first.value
        for change in changes { await change.value }
        await settle()
        XCTAssertEqual(box.reads, 2)
    }

    func testOnlyAChangeOfThisProjectReads() async {
        let box = FakeBox()
        let store = store(box)
        await store.changed(AsksChangedHint(project: "atlas"))
        XCTAssertEqual(box.reads, 0)
        await store.changed(AsksChangedHint(project: "harbor"))
        await store.changed(nil)
        XCTAssertEqual(box.calls, ["list harbor", "list harbor"])
    }

    func testOfflineKeepsTheLastListAndWhenItWasRead() async {
        let box = FakeBox()
        box.answer = .success(Self.list([line("ask_a", .running)]))
        let store = store(box, at: 1_234)
        await store.load()
        box.answer = .failure(MantaError.transport("no route"))
        await store.load()
        XCTAssertTrue(store.offline)
        XCTAssertNil(store.error)
        XCTAssertEqual(store.lines.map(\.id), ["ask_a"])
        XCTAssertEqual(store.readAt, Date(timeIntervalSince1970: 1_234))
        box.answer = .failure(BoxFailed(message: "Couldn't load the list. Try again"))
        await store.load()
        XCTAssertFalse(store.offline)
        XCTAssertEqual(store.error, "Couldn't load the list. Try again")
        XCTAssertEqual(store.lines.map(\.id), ["ask_a"])
    }

    func testOffAndOnWithNoLinesAreToldApart() async {
        let box = FakeBox()
        box.answer = .success(.disabled)
        let store = store(box)
        await store.load()
        XCTAssertEqual(store.list, .disabled)
        XCTAssertNil(store.content)
        XCTAssertFalse(store.showsList)
        box.answer = .success(Self.list([]))
        await store.load()
        XCTAssertEqual(store.list, Self.list([]))
        XCTAssertNotNil(store.content)
        XCTAssertFalse(store.showsList)
    }

    func testAnotherPairedBoxKeepsNothingOfTheLastOne() async {
        let box = FakeBox()
        box.answer = .success(Self.list([line("ask_a", .done)]))
        let store = store(box)
        await store.load()
        box.boxId = "box_2"
        box.answer = .failure(MantaError.transport("no route"))
        await store.load()
        XCTAssertNil(store.list)
        XCTAssertNil(store.readAt)
    }

    // MARK: - Seen and the visit (criterion 7)

    func testSeenIsSentOnceAVisitAndOnlyForAFinishedUnseenLine() async {
        let box = FakeBox()
        box.answer = .success(Self.list([line("d", .done), line("r", .running), line("e", .earlier, seen: true)]))
        let store = store(box)
        await store.load()
        for id in ["d", "d", "r", "e", "gone"] { await store.seen(id) }
        XCTAssertEqual(box.calls.filter { $0.hasPrefix("seen") }, ["seen d"])
    }

    func testAFailedSeenSaysWhyAndIsSentAgain() async {
        let box = FakeBox()
        box.answer = .success(Self.list([line("d", .done)]))
        box.seenFailure = MantaError.server("Couldn't mark that line as seen")
        let store = store(box)
        await store.load()
        await store.seen("d")
        XCTAssertEqual(store.seenError, "Couldn't mark that line as seen")
        box.seenFailure = nil
        await store.seen("d")
        await store.seen("d")
        XCTAssertNil(store.seenError)
        XCTAssertEqual(box.calls.filter { $0.hasPrefix("seen") }, ["seen d", "seen d"])
    }

    func testADoneLineStaysInPlaceUntilThePageIsLeft() async {
        let box = FakeBox()
        box.answer = .success(Self.list([line("first", .done), line("second", .done)]))
        let store = store(box)
        await store.load()
        await store.seen("first")
        // The box files it away; then another line is opened, and another device sees that one.
        box.answer = .success(Self.list([line("first", .earlier, seen: true), line("second", .done)]))
        await store.changed(AsksChangedHint(project: "harbor"))
        await store.seen("second")
        box.answer = .success(Self.list([line("first", .earlier, seen: true), line("second", .earlier, seen: true)]))
        await store.changed(AsksChangedHint(project: "harbor"))
        XCTAssertEqual(store.groups.groups.map(\.state), [.done])
        XCTAssertEqual(store.groups.groups.first?.lines.map(\.id), ["first", "second"])
        XCTAssertEqual(store.groups.earlier, [])

        // The next visit is a new store.
        let next = self.store(box)
        await next.load()
        XCTAssertEqual(next.groups.groups, [])
        XCTAssertEqual(next.groups.earlier.map(\.id), ["first", "second"])
    }

    // MARK: - The first answer, and a line opened before it

    func testAnsweredOnlyOnceTheBoxHasAnswered() async {
        for (supported, answer) in [(true, Self.list([])), (true, .disabled), (false, .disabled)] {
            let box = FakeBox()
            box.supported = supported
            box.answer = .success(answer)
            let store = store(box)
            XCTAssertFalse(store.answered)
            await store.load()
            XCTAssertTrue(store.answered)
        }
        let box = FakeBox()
        box.answer = .failure(MantaError.transport("no route"))
        let store = store(box)
        await store.load()
        XCTAssertFalse(store.answered)
        XCTAssertTrue(store.offline)
    }

    func testSeenWaitsForTheListAndIsSentAgainAfterANewFinish() async {
        let box = FakeBox()
        box.answer = .success(Self.list([line("a", .done)]))
        let store = store(box)
        await store.seen("a")
        XCTAssertEqual(box.calls, [])
        await store.load()
        await store.seen("a")
        box.answer = .success(Self.list([line("a", .running)]))
        await store.load()
        await store.seen("a")
        box.answer = .success(Self.list([line("a", .done)]))
        await store.load()
        await store.seen("a")
        XCTAssertEqual(box.calls.filter { $0.hasPrefix("seen") }, ["seen a", "seen a"])
    }

    func testAPlaceReadsWithAndWithoutATitle() throws {
        let json = #"{"project":"harbor","ask":"ask_a","title":"Berths"}"#
        XCTAssertEqual(try JSONDecoder().decode(AskPlace.self, from: Data(json.utf8)).title, "Berths")
        let bare = #"{"project":"harbor","ask":"ask_a"}"#
        XCTAssertNil(try JSONDecoder().decode(AskPlace.self, from: Data(bare.utf8)).title)
    }

    func testADecisionKeyIsLookedUpByItsBareQuestionId() {
        XCTAssertEqual(AskLookup.of(decisionKey: "question:sq_1"), .question("sq_1"))
        XCTAssertNil(AskLookup.of(decisionKey: "merge:pr_1"))
        XCTAssertNil(AskLookup.of(decisionKey: "question:"))
        XCTAssertEqual(AskLookup.of(decisionKey: "wait:itm_1:7"), .question("itm_1"))
        XCTAssertEqual(AskLookup.of(decisionKey: "wait:duty:harbor:chase:2"), .question("duty:harbor:chase"))
        XCTAssertNil(AskLookup.of(decisionKey: "wait:itm_1"))
    }
}
