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

    func testAThreadedBoxKeepsOnlyTheBranchNotice() {
        let continued = HandoffLinks(replaces: "a")
        XCTAssertNil(HandoffPrevious.notice(links: continued, title: { _ in "Old" }, handedOffTokens: nil, threaded: true))
        XCTAssertNotNil(HandoffPrevious.notice(links: continued, title: { _ in "Old" }, handedOffTokens: nil, threaded: false))
        XCTAssertEqual(HandoffPrevious.notice(links: HandoffLinks(branchedFrom: "x"), title: { _ in "Old" },
                                              handedOffTokens: nil, threaded: true)?.text, "Branched from Old")
        let entries = [HandoffPreviousEntry(sessionId: "a", kind: .predecessor),
                       HandoffPreviousEntry(sessionId: "x", kind: .branchedFrom)]
        XCTAssertTrue(HandoffPrevious.listed(entries, threaded: true).isEmpty)
        XCTAssertEqual(HandoffPrevious.listed(entries, threaded: false).map(\.sessionId), ["a", "x"])
    }

    // MARK: - Held messages after handoffs made while away (review #1)

    func testHeldMessagesOfEveryReplacedSessionAppearOnceAndStayFailed() {
        func row(_ id: String, _ session: String, _ state: PendingPrompt.State) -> PendingPrompt {
            PendingPrompt(id: id, sessionId: session, text: id, attachments: [], model: nil,
                          mentions: nil, agent: nil, state: state)
        }
        let held = [row("1", "a", .failed), row("2", "b", .waiting), row("3", "x", .failed),
                    row("4", "c", .failed), row("5", "a", .sending), row("1", "c", .failed)]
        let previous = [HandoffPreviousEntry(sessionId: "b", kind: .predecessor),
                        HandoffPreviousEntry(sessionId: "a", kind: .predecessor),
                        HandoffPreviousEntry(sessionId: "x", kind: .branchedFrom)]
        let all = PendingPromptStore.adopting(held, previous: previous, into: "c")
        let shown = PendingPromptStore.prompts(for: "c", in: all)
        XCTAssertEqual(shown.map(\.id).sorted(), ["1", "2", "4"])
        XCTAssertEqual(shown.first { $0.id == "1" }?.state, .failed)
        XCTAssertEqual(all.first { $0.id == "3" }?.sessionId, "x", "a branch origin is its own conversation")
        XCTAssertEqual(all.first { $0.id == "5" }?.sessionId, "a", "a send in flight stays with its sender")
    }

    private func held(_ id: String, _ session: String, _ state: PendingPrompt.State) -> PendingPrompt {
        PendingPrompt(id: id, sessionId: session, text: id, attachments: [], model: nil,
                      mentions: nil, agent: nil, state: state)
    }

    /// The old screen's send ends after the new session took over its other row, before and after that one was sent.
    func testAnOldScreenDoesNotBringBackARowTheNewSessionTook() {
        let saved = [held("1", "a", .sending), held("2", "a", .waiting)]
        let taken = PendingPromptStore.adopting(
            saved, previous: [HandoffPreviousEntry(sessionId: "a", kind: .predecessor)], into: "b")
        let sent = PendingPromptStore.remove(id: "2", from: taken)
        for disk in [taken, sent] {
            let done = PendingPromptStore.merging([saved[1]], saved: saved, sessionId: "a", into: disk)
            XCTAssertEqual(done.rows, [], "nothing left to send here")
            XCTAssertEqual(done.all, disk.filter { $0.id != "1" })
        }
    }

    /// The same chat reopened while its old screen's send is still out, and a second message sent from the new screen.
    func testAnOldScreenKeepsAMessageAnotherScreenAdded() {
        let first = held("1", "a", .sending), second = held("2", "a", .sending)
        let old = PendingPromptStore.merging([], saved: [first], sessionId: "a", into: [first, second])
        XCTAssertEqual(old.all, [second])
        let failed = held("2", "a", .failed)
        let new = PendingPromptStore.merging([first, failed], saved: [first, second], sessionId: "a", into: old.all)
        XCTAssertEqual(new.all, [failed], "the refused message stays, the delivered one doesn't come back")
        XCTAssertEqual(new.rows, [failed])
    }

    /// A row another screen is sending isn't waiting here any more, so it isn't sent twice.
    func testAScreenPicksUpWhatAnotherOneDidToItsRow() {
        let waiting = held("1", "a", .waiting), sending = held("1", "a", .sending)
        let seen = PendingPromptStore.merging([waiting], saved: [waiting], sessionId: "a", into: [sending])
        XCTAssertEqual(seen.rows, [sending])
        XCTAssertEqual(seen.all, [sending])
    }

    // MARK: - Late callbacks (review #3)

    func testALateSwitchNeverMovesTheChatBackwards() {
        let t = thread(["a", "b", "c"])
        XCTAssertFalse(ChatThread.allowsMove(t, current: "c", from: "a", to: "b"))
        XCTAssertFalse(ChatThread.allowsMove(t, current: "c", from: "c", to: "b"))
        XCTAssertFalse(ChatThread.allowsMove(nil, current: "c", from: "a", to: "b"))
        XCTAssertTrue(ChatThread.allowsMove(nil, current: "a", from: "a", to: "b"))
        XCTAssertTrue(ChatThread.allowsMove(t, current: "a", from: "a", to: "c"))
        XCTAssertTrue(ChatThread.allowsMove(t, current: "c", from: "c", to: "d"))
    }

    // MARK: - Two handoffs while away (review #4)

    private func ids(_ parts: [ChatThreadPart]) -> [String] { parts.flatMap { $0.messages.map(\.info.id) } }

    private func window(_ session: String, total: Int, limit: Int) throws -> ChatThreadPart {
        let all = try (0..<total).map { try message("\(session)\($0)", session: session) }
        return .read(session, messages: Array(all.suffix(limit)), limit: limit)
    }

    func testAPartialMiddlePartIsCompletedBeforeWhatIsAboveIt() throws {
        var t = thread(["a"])
        XCTAssertEqual(t.adopt(info(["a", "b", "c"])), "c")
        t.move(to: "c", leaving: try window("a", total: 3, limit: 30))
        t.apply(try window("b", total: 45, limit: 30))
        XCTAssertEqual(t.visible.map(\.sessionId), ["b"], "a's messages would leave a hole above b's")
        XCTAssertEqual(t.earlierStep(liveComplete: true, initial: 30, step: 50), .read(sessionId: "b", limit: 80))
        t.apply(try window("b", total: 45, limit: 80))
        XCTAssertEqual(ids(t.visible), ids([try window("a", total: 3, limit: 30), try window("b", total: 45, limit: 80)]))
        XCTAssertNil(t.earlierStep(liveComplete: true, initial: 30, step: 50))
    }

    func testAnOlderOrNarrowerReadNeverShrinksAPart() throws {
        var t = thread(["a", "b"])
        t.apply(try window("a", total: 45, limit: 80))
        t.apply(try window("a", total: 45, limit: 30))
        t.apply(try window("a", total: 40, limit: 80))
        XCTAssertEqual(t.visible.first?.messages.count, 45)
        XCTAssertEqual(t.visible.first?.complete, true)
    }

    func testADeletedMiddlePartKeepsItsPlaceAndAllowsTheOneAbove() throws {
        var t = thread(["a", "b", "c"])
        t.apply(try window("a", total: 2, limit: 30))
        t.apply(.gone("b"))
        XCTAssertEqual(t.visible.map(\.sessionId), ["a", "b"])
    }

    // MARK: - Links to the conversation on screen (review #5)

    func testALinkIntoTheConversationOnScreenKeepsItAndAnOlderLookupIsDropped() {
        var routes = ThreadRoutes()
        let old = routes.begin()
        XCTAssertEqual(routes.landing(old, asked: "b", live: "c", onScreen: ["a", "b", "c"]), .stay)
        XCTAssertEqual(routes.landing(old, asked: "b", live: "c", onScreen: ["c"]), .stay)
        XCTAssertEqual(routes.landing(old, asked: "x", live: "y", onScreen: ["c"]), .open)
        let new = routes.begin()
        XCTAssertNil(routes.landing(old, asked: "x", live: "y", onScreen: []), "the slow older link")
        XCTAssertEqual(routes.landing(new, asked: "z", live: "z", onScreen: []), .open)
    }

    /// Conversation, back, then "Show where it started" on a task of that conversation: the project page is still
    /// on the stack, and the chat opens again.
    func testAChatLeftBehindOpensAgainFromItsTask() throws {
        var routes = ThreadRoutes()
        _ = routes.begin() // the Conversation button pushes the chat
        let ticket = try XCTUnwrap(routes.lookUp("s1"), "nothing remembers the chat that was left")
        XCTAssertEqual(routes.landing(ticket, asked: "s1", live: "s1", onScreen: []), .open)
        XCTAssertNotNil(routes.lookUp("s1"), "left again, it opens again")
    }

    func testARepeatedLinkWaitsForTheLookupUnderWay() throws {
        var routes = ThreadRoutes()
        let ticket = try XCTUnwrap(routes.lookUp("s1"))
        XCTAssertNil(routes.lookUp("s1"))
        XCTAssertEqual(routes.landing(ticket, asked: "s1", live: "s1", onScreen: []), .open)
        _ = routes.lookUp("s2")
        _ = routes.begin() // another navigation took over
        XCTAssertNotNil(routes.lookUp("s2"))
    }

    // MARK: - A jump past a long part (review #6)

    func testAJumpReadsALongPartInBetweenWholeAndReachesTheTarget() throws {
        var t = thread(["a", "b", "c"])
        var reads: [String] = []
        for _ in 0..<10 {
            guard case .read(let part, let limit) = t.jump(to: "a2", in: "a", cap: 500) else { break }
            reads.append(part)
            t.apply(try window(part, total: part == "b" ? 700 : 10, limit: limit))
        }
        XCTAssertEqual(reads, ["b", "b", "a"])
        XCTAssertEqual(t.jump(to: "a2", in: "a", cap: 500), .present)
    }

    func testAJumpStillStopsAtTheCapInItsOwnPartAndSaysWhenNothingIsThere() throws {
        var t = thread(["a", "b"])
        t.apply(try window("a", total: 700, limit: 500))
        XCTAssertEqual(t.jump(to: "a2", in: "a", cap: 500), .tooFarBack)
        XCTAssertEqual(t.jump(to: "a2", in: nil, cap: 500), .tooFarBack)
        t.apply(try window("a", total: 3, limit: 1000))
        var short = thread(["a", "b"])
        short.apply(try window("a", total: 3, limit: 500))
        XCTAssertEqual(short.jump(to: "nope", in: "a", cap: 500), .notFound)
    }

    // MARK: - A failed thread lookup (review #7)

    func testAFailedLookupKeepsEarlierHistoryRetryable() {
        XCTAssertEqual(ChatThread.loadStep(nil, lookupFailed: true, liveComplete: true, initial: 30, step: 50), .lookUp)
        XCTAssertEqual(ChatThread.loadStep(nil, lookupFailed: true, liveComplete: false, initial: 30, step: 50), .widenLive)
        XCTAssertNil(ChatThread.loadStep(nil, lookupFailed: false, liveComplete: true, initial: 30, step: 50))
        XCTAssertNil(ChatThread.loadStep(thread(["a"]), lookupFailed: false, liveComplete: true, initial: 30, step: 50))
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
