import XCTest
@testable import MantaUI

// Handoff — the pure half: wire decoding, the thread's row and its words, what
// VoiceOver says, the read-only edit of a paused composer, the "should this chat
// switch" decision, composer carry-over, mode, the previous-sessions list. No
// view, no box.

private struct Chip: Identifiable, Equatable {
    let id: Int
    let name: String
}

final class HandoffModelsTests: XCTestCase {

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    private func record(
        _ id: String = "hof_1",
        from: String = "ses_a",
        successor: String? = nil,
        trigger: String = "user",
        state: HandoffState,
        how: String? = nil,
        disposition: String? = nil,
        text: String = "## Goal\nship it",
        createdAt: Double? = nil
    ) -> HandoffRecord {
        HandoffRecord(id: id, fromSessionId: from, successorId: successor, trigger: trigger, state: state,
                      how: how, disposition: disposition, text: text, createdAt: createdAt)
    }

    // MARK: - Records the box deleted

    func testARecordOfThisChatMissingFromAFreshListIsDropped() {
        let cached = [
            "gone": record("gone", trigger: "auto", state: .generating),
            "listed": record("listed", state: .ready),
            "late": record("late", state: .requested),
            "agent": record("agent", trigger: "agent", state: .ready),
            "incoming": record("incoming", from: "ses_z", successor: "ses_a", state: .committed),
        ]
        let dropped = HandoffReconcile.vanished(
            viewing: "ses_a", cached: cached,
            known: ["gone", "listed", "agent", "incoming"],
            listed: [record("listed", state: .ready)]
        )
        // "late" was learned after the request was sent; "incoming" belongs to the
        // chat it came from.
        XCTAssertEqual(dropped, ["gone", "agent"])
    }

    // MARK: - Decoding

    func testRecordDecodesTheContractShape() throws {
        let r = try decode(HandoffRecord.self, """
        {"id":"hof_abc","fromSessionId":"ses_a","successorId":"ses_b","messageId":"msg_1","kind":"auto",
         "trigger":"agent","state":"committed","step":"commit","how":"clear","disposition":"send",
         "text":"## Goal\\nx","reason":null,"createdAt":1700000000000,"updatedAt":1700000001000}
        """)
        XCTAssertEqual(r.id, "hof_abc")
        XCTAssertEqual(r.fromSessionId, "ses_a")
        XCTAssertEqual(r.successorId, "ses_b")
        XCTAssertEqual(r.state, .committed)
        XCTAssertEqual(r.how, "clear")
        XCTAssertEqual(r.disposition, "send")
        XCTAssertEqual(r.trigger, "agent")
        XCTAssertNil(r.reason)
        XCTAssertEqual(r.createdAt, 1_700_000_000_000)
    }

    func testRecordToleratesMissingFieldsAndUnknownState() throws {
        let r = try decode(HandoffRecord.self, #"{"id":"hof_x","state":"hibernating"}"#)
        XCTAssertEqual(r.state, .other("hibernating"))
        XCTAssertEqual(r.fromSessionId, "")
        XCTAssertEqual(r.text, "")
        XCTAssertNil(r.successorId)
        // An empty successor id is "none", not a session.
        let e = try decode(HandoffRecord.self, #"{"id":"hof_y","state":"ready","successorId":""}"#)
        XCTAssertNil(e.successorId)
    }

    func testEnvelopeAcceptsWrappedAndBareRecord() throws {
        let wrapped = try decode(HandoffEnvelope.self, #"{"handoff":{"id":"hof_1","state":"ready","text":"t"}}"#)
        XCTAssertEqual(wrapped.handoff.id, "hof_1")
        let bare = try decode(HandoffEnvelope.self, #"{"id":"hof_2","state":"failed","reason":"nope"}"#)
        XCTAssertEqual(bare.handoff.id, "hof_2")
        XCTAssertEqual(bare.handoff.reason, "nope")
    }

    func testListDropsAMalformedRecordButKeepsTheRest() throws {
        let list = try decode(HandoffListResult.self, """
        {"records":[{"id":"hof_1","state":"ready"},{"state":"ready"},{"id":"hof_3","state":"failed"}],
         "links":{"replacedBy":"ses_b","replaces":null,"branches":["ses_c"]}}
        """)
        XCTAssertEqual(list.records.map(\.id), ["hof_1", "hof_3"])
        XCTAssertEqual(list.links, HandoffLinks(replacedBy: "ses_b", branches: ["ses_c"]))
        XCTAssertNil(list.continuation)
    }

    func testContinuationCarriesTheHeldHandoffText() throws {
        let held = try decode(HandoffListResult.self, #"{"records":[],"continuation":{"preamble":"p"}}"#)
        XCTAssertEqual(held.continuation?.preamble, "p")
        XCTAssertTrue(held.continuation?.hasPreamble == true)
        let none = try decode(HandoffListResult.self, #"{"records":[],"continuation":{"preamble":""}}"#)
        XCTAssertFalse(none.continuation?.hasPreamble == true)
    }

    func testBusEventFromFrame() throws {
        let frame = try MantaStreamFrame.parse(#"""
        {"kind":"handoff","payload":{"id":"hof_1","fromSessionId":"ses_a","successorId":"ses_b","state":"committed","how":"clear","disposition":"armed"}}
        """#)
        let event = try XCTUnwrap(HandoffBusEvent.from(frame: frame))
        XCTAssertEqual(event.commit, HandoffCommit(id: "hof_1", fromSessionId: "ses_a", successorId: "ses_b",
                                                   state: .committed, how: "clear", disposition: "armed"))
        let other = try MantaStreamFrame.parse(#"{"kind":"delegate.updated","payload":{"id":"hof_1"}}"#)
        XCTAssertNil(HandoffBusEvent.from(frame: other))
        let broken = try MantaStreamFrame.parse(#"{"kind":"handoff","payload":{"state":"ready"}}"#)
        XCTAssertNil(HandoffBusEvent.from(frame: broken))
    }

    // MARK: - Tool part

    func testAHandoffToolCallDrawsNothingUnlessItFailed() {
        for status in ["pending", "running", "completed"] {
            XCTAssertTrue(HandoffTool.drawsNothing(ToolPartFixture.make(tool: "handoff", status: status, output: "x")), status)
        }
        XCTAssertFalse(HandoffTool.drawsNothing(ToolPartFixture.make(tool: "handoff", status: "error", output: "no")))
        XCTAssertFalse(HandoffTool.drawsNothing(ToolPartFixture.make(tool: "bash", status: "completed", output: "x")))
    }

    // MARK: - The row and the pause (spec 2026-12-25 §4)

    func testEveryRowOfTheBoxIsRead() throws {
        func row(_ json: String) throws -> HandoffThreadState? {
            try decode(ChatThreadInfo.self, #"{"threadId":"t","liveSessionId":"ses_a","parts":[{"sessionId":"ses_a"}]"# + json + "}").handoff
        }
        XCTAssertNil(try row(""))
        XCTAssertEqual(try row(#","handoff":{"id":"h","state":"suggested","paused":false}"#),
                       HandoffThreadState(id: "h", state: .suggested))
        XCTAssertEqual(try row(#","handoff":{"id":"h","state":"waiting","paused":false}"#),
                       HandoffThreadState(id: "h", state: .waiting))
        XCTAssertEqual(try row(#","handoff":{"id":"h","state":"running","paused":true}"#),
                       HandoffThreadState(id: "h", state: .running, paused: true))
        XCTAssertEqual(try row(#","handoff":{"id":"h","state":"failed","paused":false,"reason":"No answer"}"#),
                       HandoffThreadState(id: "h", state: .failed, reason: "No answer"))
    }

    func testARowThisBuildCannotReadNeverCostsTheConversation() throws {
        let info = try decode(ChatThreadInfo.self, """
        {"threadId":"t","liveSessionId":"ses_a","parts":[{"sessionId":"ses_a"}],"handoff":{"id":"h","state":"hibernating","paused":true}}
        """)
        XCTAssertNil(info.handoff)
        XCTAssertEqual(info.liveSessionId, "ses_a")
    }

    func testAnOlderBoxOffersItsSuggestionAndNeverPauses() {
        func row(_ records: [HandoffRecord]) -> HandoffThreadState? {
            HandoffThreadState.fromRecords(records, sessionId: "ses_a")
        }
        XCTAssertEqual(row([record("h", trigger: "auto", state: .ready)]), HandoffThreadState(id: "h", state: .suggested))
        XCTAssertEqual(row([record("h", trigger: "agent", state: .ready)]), HandoffThreadState(id: "h", state: .suggested))
        XCTAssertEqual(row([record("h", state: .starting, how: "clear")]), HandoffThreadState(id: "h", state: .running))
        // The newest of the suggestions and failures speaks.
        XCTAssertEqual(row([record("old", state: .ready, createdAt: 1), record("new", state: .failed, createdAt: 2)]),
                       HandoffThreadState(id: "new", state: .failed))
        for quiet: HandoffState in [.requested, .generating, .committed, .cancelled, .other("x")] {
            XCTAssertNil(row([record(state: quiet)]), "\(quiet)")
        }
        XCTAssertNil(row([record(from: "ses_other", state: .ready)]))
        XCTAssertNil(row([record(state: .starting, how: "new-session")]))
    }

    func testTheWords() {
        XCTAssertEqual(HandoffWords.failed("The model did not answer."),
                       "Couldn’t hand off: The model did not answer. You can keep writing.")
        XCTAssertEqual(HandoffWords.failed(nil), "Couldn’t hand off. You can keep writing.")
        XCTAssertEqual(HandoffWords.pausedWhy(draft: "half a thought"), "Your draft is kept. You can write again in a moment.")
        XCTAssertEqual(HandoffWords.pausedWhy(draft: ""), "You can write again in a moment.")
    }

    // MARK: - VoiceOver

    private func running(_ id: String = "h", paused: Bool = true) -> HandoffThreadState {
        HandoffThreadState(id: id, state: .running, paused: paused)
    }

    func testTheStartAndTheEndAreEachSaidOnce() {
        var voice = HandoffAnnouncer()
        XCTAssertNil(voice.announce(nil, sessionId: "ses_a", draft: ""))
        XCTAssertEqual(voice.announce(running(), sessionId: "ses_a", draft: "d"),
                       "Handing off. Your draft is kept. You can write again in a moment.")
        XCTAssertNil(voice.announce(running(), sessionId: "ses_a", draft: "d"))
        // The pause reached its deadline: the row stays, nothing new to say.
        XCTAssertNil(voice.announce(running(paused: false), sessionId: "ses_a", draft: "d"))
        XCTAssertEqual(voice.announce(nil, sessionId: "ses_b", draft: "d"), "Handoff done. You can write again.")
        XCTAssertNil(voice.announce(nil, sessionId: "ses_b", draft: "d"))
    }

    func testARowThatGoesBackToWaitingIsNotDone() {
        var voice = HandoffAnnouncer()
        XCTAssertNil(voice.announce(nil, sessionId: "ses_a", draft: ""))
        XCTAssertNotNil(voice.announce(running(), sessionId: "ses_a", draft: ""))
        XCTAssertNil(voice.announce(HandoffThreadState(id: "h", state: .waiting), sessionId: "ses_a", draft: ""))
        XCTAssertNil(voice.announce(running(), sessionId: "ses_a", draft: ""), "the start was said already")
        XCTAssertEqual(voice.announce(nil, sessionId: "ses_b", draft: ""), "Handoff done. You can write again.")
    }

    func testAFailureIsSaidOnceAndAnOldOneNotAtAll() {
        let failed = HandoffThreadState(id: "h", state: .failed, reason: "No answer")
        var voice = HandoffAnnouncer()
        XCTAssertNil(voice.announce(nil, sessionId: "ses_a", draft: ""))
        XCTAssertNotNil(voice.announce(running(), sessionId: "ses_a", draft: ""))
        XCTAssertEqual(voice.announce(failed, sessionId: "ses_a", draft: ""),
                       "Couldn’t hand off: No answer. You can keep writing.")
        XCTAssertNil(voice.announce(failed, sessionId: "ses_a", draft: ""))
        var reopened = HandoffAnnouncer()
        XCTAssertNil(reopened.announce(failed, sessionId: "ses_a", draft: ""))
    }

    func testARowThatOnlyLeavesIsNotSaidToBeDone() {
        var voice = HandoffAnnouncer()
        XCTAssertNotNil(voice.announce(running(), sessionId: "ses_a", draft: ""))
        XCTAssertNil(voice.announce(nil, sessionId: "ses_a", draft: ""))
    }

    /// The box still says `paused` for older apps; on one that queues nothing was paused.
    func testOnABoxThatQueuesNothingSaysYouCanWriteAgain() {
        var voice = HandoffAnnouncer()
        XCTAssertNil(voice.announce(nil, sessionId: "ses_a", draft: ""))
        XCTAssertEqual(voice.announce(running().pausing(boxQueues: true), sessionId: "ses_a", draft: "d"), "Handing off.")
        XCTAssertEqual(voice.announce(nil, sessionId: "ses_b", draft: "d"), "Handoff done.")
    }

    func testAnOlderBoxsPauseIsKept() {
        XCTAssertTrue(running().pausing(boxQueues: false).paused)
    }

    // MARK: - The read-only text box

    func testAnEditWhilePausedPutsTheCaretBackWhereItWasMade() {
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "hello world", typed: "hello, world"), 5)
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "hello", typed: "hellox"), 5)
        // A deletion leaves the caret where it was before the edit: backspace, a word, one in the middle, an emoji.
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "hello", typed: "hell"), 5)
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "hello world", typed: "hello worl"), 11)
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "hello world", typed: "hello "), 11)
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "hello world", typed: "hell world"), 5)
        // Either "l" may have gone: the text alone takes the later one, which keeps a backspace after a repeat right.
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "hello", typed: "helo"), 4)
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "aaa", typed: "aa"), 3)
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "ok 👍", typed: "ok "), 5)
        XCTAssertEqual(HandoffPausedEdit.caret(kept: "👍 ok", typed: "👍 nok"), 3)
    }

    func testBodyCollapsesPastTwelveLines() {
        let short = (1...12).map { "l\($0)" }.joined(separator: "\n")
        let long = (1...30).map { "l\($0)" }.joined(separator: "\n")
        XCTAssertFalse(HandoffCardLogic.isCollapsible(short))
        XCTAssertTrue(HandoffCardLogic.isCollapsible(long))
        XCTAssertEqual(HandoffCardLogic.visibleText(short, expanded: false), short)
        XCTAssertEqual(HandoffCardLogic.visibleText(long, expanded: false).components(separatedBy: "\n").count, 12)
        XCTAssertEqual(HandoffCardLogic.visibleText(long, expanded: true), long)
    }

    // MARK: - Reconciliation (§6.4)

    func testReplacementSwitchesWhateverDeviceShowsThePredecessor() {
        let commit = record(successor: "ses_b", state: .committed, how: "clear").commit
        XCTAssertEqual(HandoffReconcile.action(viewing: "ses_a", commit: commit), .switchTo("ses_b"))
    }

    func testNothingHappensUnlessCommittedAsAReplacementForThisChat() {
        func act(_ r: HandoffRecord, viewing: String = "ses_a") -> HandoffReconcile.Action {
            HandoffReconcile.action(viewing: viewing, commit: r.commit)
        }
        XCTAssertEqual(act(record(successor: "ses_b", state: .starting, how: "clear")), .none)
        XCTAssertEqual(act(record(state: .committed, how: "clear")), .none)
        XCTAssertEqual(act(record(successor: "ses_b", state: .committed, how: "clear"), viewing: "ses_zzz"), .none)
        // Already on the successor.
        XCTAssertEqual(act(record(successor: "ses_a", state: .committed, how: "clear")), .none)
        XCTAssertEqual(act(record(successor: "ses_b", state: .committed, how: nil)), .none)
        // A branch moves no phone.
        XCTAssertEqual(act(record(successor: "ses_b", state: .committed, how: "new-session")), .none)
    }

    func testReplacementLinkSwitchesOnLoadOrReconnect() {
        XCTAssertEqual(HandoffReconcile.action(viewing: "ses_a", links: HandoffLinks(replacedBy: "ses_b")), .switchTo("ses_b"))
        XCTAssertEqual(HandoffReconcile.action(viewing: "ses_a", links: HandoffLinks(replacedBy: "ses_a")), .none)
        XCTAssertEqual(HandoffReconcile.action(viewing: "ses_a", links: HandoffLinks(replaces: "ses_0")), .none)
        XCTAssertEqual(HandoffReconcile.action(viewing: "ses_a", links: nil), .none)
    }

    // MARK: - Composer carry-over (§8)

    func testCarriedTextGoesBelowAnExistingDraft() {
        XCTAssertEqual(HandoffComposerCarry.appendBelow("", "typed"), "typed")
        XCTAssertEqual(HandoffComposerCarry.appendBelow("draft", ""), "draft")
        XCTAssertEqual(HandoffComposerCarry.appendBelow("draft", "  \n"), "draft")
        XCTAssertEqual(HandoffComposerCarry.appendBelow("draft\n", "typed"), "draft\n\ntyped")
        XCTAssertEqual(HandoffComposerCarry.appendBelow("  ", "typed"), "typed")
    }

    func testCarriedAttachmentsAreAppendedWithoutDuplicates() {
        let base = [Chip(id: 1, name: "a")]
        let added = [Chip(id: 1, name: "a"), Chip(id: 2, name: "b")]
        XCTAssertEqual(HandoffComposerCarry.appendAttachments(base, added).map(\.id), [1, 2])
        XCTAssertEqual(HandoffComposerCarry.appendAttachments([Chip](), added).map(\.id), [1, 2])
    }

    // MARK: - Mode (§9)

    func testModeDefaultsToAutoAndReadsTheConfig() {
        XCTAssertEqual(HandoffMode.from(config: nil), .auto)
        XCTAssertEqual(HandoffMode.from(config: [:]), .auto)
        XCTAssertEqual(HandoffMode.from(config: ["handoffMode": .string("suggest")]), .suggest)
        XCTAssertEqual(HandoffMode.from(config: ["handoffMode": .string("off")]), .off)
        XCTAssertEqual(HandoffMode.from(config: ["handoffMode": .string("bogus")]), .auto)
        XCTAssertEqual(HandoffMode.allCases.map(\.rawValue), ["auto", "suggest", "off"])
    }

    // MARK: - Previous sessions + notice (§9)

    private typealias Hop = (sessionId: String, links: HandoffLinks?)

    func testPreviousSessionsAreNewestFirstWithTheBranchOriginAfterItsMember() {
        let lineage: [Hop] = [
            ("ses_c", HandoffLinks(replaces: "ses_b")),
            ("ses_b", HandoffLinks(replacedBy: "ses_c", replaces: "ses_a")),
            ("ses_a", HandoffLinks(replacedBy: "ses_b", branchedFrom: "ses_root")),
        ]
        let entries = HandoffPrevious.entries(lineage: lineage)
        XCTAssertEqual(entries.map(\.sessionId), ["ses_b", "ses_a", "ses_root"])
        XCTAssertEqual(entries.map(\.kind), [.predecessor, .predecessor, .branchedFrom])
    }

    func testPreviousSessionsEmptyWithNoLinks() {
        XCTAssertTrue(HandoffPrevious.entries(lineage: [("ses_a", nil)]).isEmpty)
        XCTAssertTrue(HandoffPrevious.entries(lineage: [("ses_a", HandoffLinks(branches: ["ses_x"]))]).isEmpty)
    }

    func testBranchOriginOfTheSessionOnScreenIsListed() {
        let entries = HandoffPrevious.entries(lineage: [("ses_b", HandoffLinks(branchedFrom: "ses_a"))])
        XCTAssertEqual(entries, [HandoffPreviousEntry(sessionId: "ses_a", kind: .branchedFrom)])
    }

    /// The live `handoff:list` payload of a session handed off three times (the box's own
    /// words; ids shortened).
    private let chainListJSON = """
    {"records":[],"links":{"replaces":"ses_c","branches":[]},
     "chain":{"predecessors":[
       {"id":"ses_c","title":"Wave 2 backstop guard"},
       {"id":"ses_b","title":"  "},
       {"id":"ses_a","deleted":true},
       {"id":"ses_root","title":"Original","branchedFrom":true}]},
     "dismissed":false,"mode":"auto","modeIsDefault":false}
    """

    func testListDecodesTheChainPredecessors() throws {
        let list = try decode(HandoffListResult.self, chainListJSON)
        XCTAssertEqual(list.chain, [
            HandoffChainEntry(id: "ses_c", title: "Wave 2 backstop guard"),
            HandoffChainEntry(id: "ses_b"),
            HandoffChainEntry(id: "ses_a", deleted: true),
            HandoffChainEntry(id: "ses_root", title: "Original", branchedFrom: true),
        ])
        XCTAssertEqual(list.links?.replaces, "ses_c")
    }

    func testAnOlderBoxWithoutAChainDecodesToNil() throws {
        XCTAssertNil(try decode(HandoffListResult.self, #"{"records":[],"links":{"branches":[]}}"#).chain)
        XCTAssertEqual(try decode(HandoffListResult.self, #"{"records":[],"chain":{"predecessors":[]}}"#).chain, [])
        // A malformed entry is dropped, the rest is kept.
        let lossy = try decode(HandoffListResult.self, #"{"chain":{"predecessors":[{"title":"no id"},{"id":"ses_a"}]}}"#)
        XCTAssertEqual(lossy.chain?.map(\.id), ["ses_a"])
    }

    func testPreviousSessionsFromTheChainKeepTheBoxOrderTitlesAndDeletions() throws {
        let chain = try XCTUnwrap(try decode(HandoffListResult.self, chainListJSON).chain)
        let entries = HandoffPrevious.entries(chain: chain)
        XCTAssertEqual(entries.map(\.sessionId), ["ses_c", "ses_b", "ses_a", "ses_root"])
        XCTAssertEqual(entries.map(\.kind), [.predecessor, .predecessor, .predecessor, .branchedFrom])
        XCTAssertEqual(entries.map(\.deleted), [false, false, true, false])
        XCTAssertEqual(entries.map(\.title), ["Wave 2 backstop guard", nil, nil, "Original"])
        // One row per session, whatever the box repeats.
        XCTAssertEqual(HandoffPrevious.entries(chain: [HandoffChainEntry(id: "x"), HandoffChainEntry(id: "x"), HandoffChainEntry(id: "")]).count, 1)
        XCTAssertTrue(HandoffPrevious.entries(chain: []).isEmpty)
    }

    func testPreviousSessionLabelsMatchTheDesktop() {
        let named = HandoffPreviousEntry(sessionId: "a", kind: .predecessor, title: "Fix auth")
        let untitled = HandoffPreviousEntry(sessionId: "b", kind: .predecessor)
        let origin = HandoffPreviousEntry(sessionId: "c", kind: .branchedFrom, title: "Original")
        let untitledOrigin = HandoffPreviousEntry(sessionId: "d", kind: .branchedFrom)
        XCTAssertEqual(HandoffPrevious.label(named), "Fix auth")
        XCTAssertEqual(HandoffPrevious.label(untitled), "Untitled session")
        XCTAssertEqual(HandoffPrevious.label(origin), "Branched from Original")
        XCTAssertEqual(HandoffPrevious.label(untitledOrigin), "Branched from Untitled session")
        // A title learned elsewhere fills a gap but never overrides the box's.
        XCTAssertEqual(HandoffPrevious.label(untitled, fallbackTitle: "From the list"), "From the list")
        XCTAssertEqual(HandoffPrevious.label(named, fallbackTitle: "From the list"), "Fix auth")
        XCTAssertEqual(HandoffPrevious.displayTitle(untitled, fallbackTitle: "  "), "Untitled session")
    }

    func testNoticeNamesThePredecessorAndTheHandoffSize() {
        let titles = ["ses_a": "Fix auth"]
        let continued = HandoffPrevious.notice(links: HandoffLinks(replaces: "ses_a"), title: { titles[$0] }, handedOffTokens: 182_000)
        XCTAssertEqual(continued?.previousSessionId, "ses_a")
        XCTAssertEqual(continued?.text, "Continued from Fix auth — handed off at 182k tokens")
        let untitled = HandoffPrevious.notice(links: HandoffLinks(replaces: "ses_zz"), title: { _ in nil }, handedOffTokens: nil)
        XCTAssertEqual(untitled?.text, "Continued from previous session")
        let branched = HandoffPrevious.notice(links: HandoffLinks(branchedFrom: "ses_a"), title: { titles[$0] }, handedOffTokens: nil)
        XCTAssertEqual(branched?.text, "Branched from Fix auth")
        XCTAssertNil(HandoffPrevious.notice(links: HandoffLinks(), title: { _ in nil }, handedOffTokens: nil))
        XCTAssertNil(HandoffPrevious.notice(links: nil, title: { _ in nil }, handedOffTokens: nil))
    }

    // MARK: - Failures

    func testFailureMessages() {
        XCTAssertEqual(HandoffFailure.message(MantaError.server("busy"), doing: "Couldn't start"),
                       "Couldn't start — the session is busy, try again in a moment")
        XCTAssertEqual(HandoffFailure.message(MantaError.server("already_started"), doing: "x"), "That handoff was already started")
        XCTAssertEqual(HandoffFailure.message(MantaError.server("not_ready"), doing: "Couldn't start"),
                       "Couldn't start — the handoff isn't ready yet")
        XCTAssertEqual(HandoffFailure.message(MantaError.transport("offline"), doing: "Couldn't start"),
                       "Couldn't start — check the connection")
        XCTAssertEqual(HandoffFailure.message(MantaError.server("expired"), doing: "x"), "This handoff has expired")
        XCTAssertTrue(HandoffFailure.isAlreadyStarted(MantaError.server("already_started")))
        XCTAssertFalse(HandoffFailure.isAlreadyStarted(MantaError.server("busy")))
    }
}

/// A tool part as opencode ships it: `{type:"tool", tool, state:{status, output}}`.
private enum ToolPartFixture {
    static func make(tool: String, status: String, output: String?) -> OpencodePart {
        var state: [String: JSONValue] = ["status": .string(status)]
        if let output { state["output"] = .string(output) }
        return OpencodePart(type: "tool", id: "prt_1", messageID: "msg_1",
                            extra: ["tool": .string(tool), "state": .object(state)])
    }
}
