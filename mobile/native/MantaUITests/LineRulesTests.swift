import XCTest
@testable import MantaUI

/// One side chat's screen: what it holds, what it shows and what it leaves out. Invented data.
@MainActor
final class LineRulesTests: XCTestCase {

    private func line(_ id: String, session: String, title: String = "Berths", message: String? = nil) -> AskLine {
        AskLine(id: id, title: title, state: .running,
                open: AskTarget(sessionId: session, messageId: message, cwd: "/home/sam/harbor"))
    }

    func testTheHeldConversationStaysWhenTheListNamesANewOne() {
        var hold = LineHold()
        hold.follow(line("ask_a", session: "ses_1"))
        hold.follow(line("ask_a", session: "ses_2", title: "Berths for repairs"))
        XCTAssertEqual(hold.target?.sessionId, "ses_1")
        XCTAssertEqual(hold.title, "Berths for repairs")
    }

    func testADraftIsKeptPerBoxAndAsk() {
        final class Draft { var text = "" }
        let drafts = PerAsk<Draft>()
        drafts.value(box: "box_1", ask: "ask_a") { Draft() }.text = "half a sentence"
        XCTAssertEqual(drafts.value(box: "box_1", ask: "ask_a") { Draft() }.text, "half a sentence")
        XCTAssertEqual(drafts.value(box: "box_1", ask: "ask_b") { Draft() }.text, "")
        XCTAssertEqual(drafts.value(box: "box_2", ask: "ask_a") { Draft() }.text, "")
    }

    func testAMergedLineShowsTheOneItWasMergedInto() {
        let lines = [line("ask_b", session: "ses_2", title: "Calendar")]
        XCTAssertNil(LineRules.shown(lines, ask: "ask_a", survivor: nil))
        XCTAssertEqual(LineRules.shown(lines, ask: "ask_a", survivor: "ask_b")?.title, "Calendar")
    }

    func testAMissingLineIsOnlySaidSoAfterARead() {
        XCTAssertEqual(LineRules.opening(held: nil, read: false, offline: false, error: nil), .loading)
        XCTAssertEqual(LineRules.opening(held: nil, read: true, offline: true, error: nil), .offline)
        XCTAssertEqual(LineRules.opening(held: nil, read: true, offline: false, error: "Nope"), .failed("Nope"))
        XCTAssertEqual(LineRules.opening(held: nil, read: true, offline: false, error: nil), .missing)
    }

    func testSomethingDoneOnTheSpotOpensTheMainConversation() {
        let held = AskTarget(sessionId: "ses_main", messageId: "msg_1", cwd: "")
        XCTAssertEqual(LineRules.opening(held: held, read: true, offline: false, error: nil),
                       .mainChat(sessionId: "ses_main", messageId: "msg_1"))
    }

    func testALineLeavesOutClearForkAndQuoteInNewSession() {
        let omitted = ComposerTypeahead.omittedCommands(canClear: false, canFork: false)
        let ids = ComposerTypeahead.slashCommands(running: false, omitting: omitted).map(\.id)
        XCTAssertEqual(ids, ["submit", "compact", "handoff"])
        // Typed, they are ordinary messages, also while a turn runs.
        for text in ["/clear", "/fork"] {
            XCTAssertEqual(ComposerTypeahead.planSlashSend(text: text, running: true, remote: [], omitting: omitted),
                           .prompt)
        }
        XCTAssertEqual(TranscriptReplyMenuModel.items(canQuote: true, newSession: false, turnText: "x"),
                       [.quote, .selectText])
        XCTAssertEqual(ComposerTypeahead.omittedCommands(canClear: true, canFork: true), [])
    }


    func testTheUploadFolderIsAskedOnceAndAgainAfterAFailure() async throws {
        @MainActor final class Box {
            var calls = 0
            var fails = true
            func open() throws -> String {
                calls += 1
                if fails { throw MantaError.transport("Can’t reach your box") }
                return "harbor"
            }
        }
        let box = Box()
        let folder = AskedOnce()
        do {
            _ = try await folder.value { try box.open() }
            XCTFail("the failure has to reach the caller")
        } catch {}
        box.fails = false
        let first = try await folder.value { try box.open() }
        let second = try await folder.value { try box.open() }
        XCTAssertEqual([first, second], ["harbor", "harbor"])
        XCTAssertEqual(box.calls, 2)
    }
}
