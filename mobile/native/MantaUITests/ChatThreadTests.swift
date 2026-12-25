import XCTest
@testable import MantaUI

/// One conversation made of several sessions (handoff spec §2, §3, §8): which part is read when, and what is shown.
final class ChatThreadTests: XCTestCase {

    private func message(_ id: String, session: String, handoff: Bool = false) throws -> OpencodeMessage {
        let view = handoff ? #","view":{"handoff":true}"# : ""
        let json = #"{"info":{"id":"\#(id)","sessionID":"\#(session)","role":"user"},"parts":[]\#(view)}"#
        return try JSONDecoder().decode(OpencodeMessage.self, from: Data(json.utf8))
    }

    private func info(_ parts: [String]) -> ChatThreadInfo {
        ChatThreadInfo(threadId: parts[0], liveSessionId: parts[parts.count - 1], parts: parts.map { .init(sessionId: $0) })
    }

    private func thread(_ parts: [String]) -> ChatThread {
        var t = ChatThread(liveSessionId: parts[parts.count - 1])
        XCTAssertNil(t.adopt(info(parts)))
        return t
    }

    private func part(_ id: String, count: Int = 1, limit: Int = 30) throws -> ChatThreadPart {
        ChatThreadPart.read(id, messages: try (0..<count).map { try message("\(id)-\($0)", session: id) }, limit: limit)
    }

    // MARK: - Wire

    /// The shape of `tests/app-contract/recordings/chat-thread.json`, step 5.
    func testDecodesTheBoxAnswer() throws {
        let json = #"{"threadId":"a","liveSessionId":"b","parts":[{"sessionId":"a"},{"sessionId":"b"}],"handoff":null}"#
        let decoded = try JSONDecoder().decode(ChatThreadInfo.self, from: Data(json.utf8))
        XCTAssertEqual(decoded, info(["a", "b"]))
    }

    func testMarkedMessageDecodes() throws {
        XCTAssertEqual(try message("m", session: "s", handoff: true).view?.handoff, true)
        XCTAssertNil(try message("m", session: "s").view)
    }

    func testOnlyAGoneSessionReadsAsDeleted() {
        XCTAssertTrue(ChatThread.isSessionGone(MantaError.server("opencode listMessages 404: {}")))
        XCTAssertFalse(ChatThread.isSessionGone(MantaError.server("opencode listMessages 500: 404")))
        XCTAssertFalse(ChatThread.isSessionGone(MantaError.transport("timed out")))
    }

    // MARK: - Open

    func testAShortLivePartReadsOneEarlierPart() {
        let t = thread(["a", "b", "c"])
        XCTAssertEqual(t.openStep(liveComplete: true, initial: 30), .read(sessionId: "b", limit: 30))
    }

    func testAFullLivePartReadsNothingElse() {
        XCTAssertNil(thread(["a", "b"]).openStep(liveComplete: false, initial: 30))
    }

    func testNeverMoreThanOneExtraPartAtOpen() throws {
        var t = thread(["a", "b", "c"])
        t.apply(try part("b"))
        XCTAssertNil(t.openStep(liveComplete: true, initial: 30))
    }

    func testAChatNeverHandedOffHasNothingEarlier() {
        let t = thread(["a"])
        XCTAssertNil(t.openStep(liveComplete: true, initial: 30))
        XCTAssertNil(t.earlierStep(liveComplete: true, initial: 30, step: 50))
    }

    // MARK: - Load earlier

    func testLoadEarlierWidensTheLivePartFirst() {
        XCTAssertEqual(thread(["a", "b"]).earlierStep(liveComplete: false, initial: 30, step: 50), .widenLive)
    }

    func testLoadEarlierAcrossThreePartsOneReadPerPress() throws {
        var t = thread(["a", "b", "c"])
        XCTAssertEqual(t.earlierStep(liveComplete: true, initial: 30, step: 50), .read(sessionId: "b", limit: 30))
        t.apply(try part("b", count: 30))
        XCTAssertEqual(t.earlierStep(liveComplete: true, initial: 30, step: 50), .read(sessionId: "b", limit: 80),
                       "a full page is completed before the part before it")
        t.apply(try part("b", count: 45, limit: 80))
        XCTAssertEqual(t.earlierStep(liveComplete: true, initial: 30, step: 50), .read(sessionId: "a", limit: 30))
        t.apply(try part("a", count: 3))
        XCTAssertNil(t.earlierStep(liveComplete: true, initial: 30, step: 50), "the first part is complete")
        XCTAssertEqual(t.shown.map(\.sessionId), ["a", "b"])
    }

    func testADeletedPartIsSkippedOverByTheNextLoad() throws {
        var t = thread(["a", "b", "c"])
        t.apply(.gone("b"))
        XCTAssertEqual(t.earlierStep(liveComplete: true, initial: 30, step: 50), .read(sessionId: "a", limit: 30))
    }

    // MARK: - The switch

    func testTheLivePartBecomesAnEarlierPartAtTheSwitch() throws {
        var t = thread(["a"])
        t.move(to: "b", leaving: try part("a", count: 2))
        XCTAssertEqual(t.liveSessionId, "b")
        XCTAssertEqual(t.chain, ["a", "b"])
        XCTAssertEqual(t.shown.map(\.sessionId), ["a"])
        XCTAssertEqual(t.shown[0].messages.count, 2)
        XCTAssertNil(t.missingSessionId)
    }

    func testTheThreadReadThatFollowsTheSwitchKeepsTheLoadedParts() throws {
        var t = thread(["a"])
        t.move(to: "b", leaving: try part("a"))
        XCTAssertNil(t.adopt(info(["a", "b"])))
        XCTAssertEqual(t.shown.map(\.sessionId), ["a"])
    }

    func testTwoSwitchesWhileAwayReadThePartInBetween() throws {
        var t = thread(["a"])
        XCTAssertEqual(t.adopt(info(["a", "b", "c"])), "c", "a newer live session than the one shown")
        t.move(to: "c", leaving: try part("a"))
        XCTAssertEqual(t.missingSessionId, "b")
        XCTAssertEqual(t.earlierStep(liveComplete: false, initial: 30, step: 50), .read(sessionId: "b", limit: 30))
        t.apply(try part("b"))
        XCTAssertNil(t.missingSessionId)
        XCTAssertEqual(t.shown.map(\.sessionId), ["a", "b"])
    }

    /// The box answers for the session it is asked about; a late answer naming an older live session changes nothing.
    func testAnAnswerThatDoesNotKnowTheNewSessionIsIgnored() throws {
        var t = thread(["a"])
        t.move(to: "b", leaving: try part("a"))
        XCTAssertNil(t.adopt(info(["a"])))
        XCTAssertEqual(t.chain, ["a", "b"])
    }

    // MARK: - What is drawn between parts

    func testAPartThatStartsWithoutAMarkedMessageGetsAPlainRow() throws {
        let t = thread(["a", "b"])
        XCTAssertTrue(t.needsPlainRow(sessionId: "b", messages: [try message("m", session: "b")], complete: true))
        XCTAssertFalse(t.needsPlainRow(sessionId: "b", messages: [try message("m", session: "b", handoff: true)], complete: true))
        XCTAssertFalse(t.needsPlainRow(sessionId: "b", messages: [], complete: false), "its start isn't read yet")
        XCTAssertFalse(t.needsPlainRow(sessionId: "a", messages: [], complete: true), "the first part starts the conversation")
    }

    // MARK: - Held messages

    func testHeldMessagesFollowTheConversation() {
        let old = PendingPrompt(id: "1", sessionId: "a", text: "one", attachments: [], model: nil,
                                mentions: nil, agent: nil, state: .waiting)
        let already = PendingPrompt(id: "2", sessionId: "b", text: "two", attachments: [], model: nil,
                                    mentions: nil, agent: nil, state: .failed)
        let all = PendingPromptStore.moving([old, already], from: "a", to: "b")
        XCTAssertEqual(all.map(\.sessionId), ["b", "b"])
        XCTAssertEqual(all.map(\.text), ["one", "two"])
    }

    // MARK: - What the one-conversation view replaces (spec §9)

    func testAThreadedBoxDropsTheContinuationNoticeAndEarlierRowsButKeepsBranches() {
        let continued = HandoffLinks(replaces: "a")
        XCTAssertNil(HandoffPrevious.notice(links: continued, title: { _ in "Old" }, handedOffTokens: nil, threaded: true))
        XCTAssertNotNil(HandoffPrevious.notice(links: continued, title: { _ in "Old" }, handedOffTokens: nil, threaded: false))
        XCTAssertEqual(HandoffPrevious.notice(links: HandoffLinks(branchedFrom: "x"), title: { _ in "Old" },
                                              handedOffTokens: nil, threaded: true)?.text, "Branched from Old")
        let entries = [HandoffPreviousEntry(sessionId: "a", kind: .predecessor),
                       HandoffPreviousEntry(sessionId: "x", kind: .branchedFrom)]
        XCTAssertEqual(HandoffPrevious.listed(entries, threaded: true).map(\.sessionId), ["x"])
        XCTAssertEqual(HandoffPrevious.listed(entries, threaded: false).map(\.sessionId), ["a", "x"])
    }

    // MARK: - Search

    func testSearchAsksForTheThreadAndOpensTheLiveSession() throws {
        var state = SearchQueryState(primarySessionId: nil)
        let ticket = try XCTUnwrap(state.queryChanged("hello"))
        var request = state.request(for: ticket)
        let older = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any]
        request.thread = true
        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any]
        XCTAssertEqual(body?["thread"] as? Bool, true)
        XCTAssertNil(older?["thread"], "an older box gets the request it always got")

        let hit = #"{"sessionId":"a","openSessionId":"b","messageId":"m","role":"user","pre":"","match":"x","post":""}"#
        XCTAssertEqual(try JSONDecoder().decode(TranscriptHit.self, from: Data(hit.utf8)).routeSessionId, "b")
        let plain = #"{"sessionId":"a","messageId":"m","role":"user","pre":"","match":"x","post":""}"#
        XCTAssertEqual(try JSONDecoder().decode(TranscriptHit.self, from: Data(plain.utf8)).routeSessionId, "a")
    }
}
