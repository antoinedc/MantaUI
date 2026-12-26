import XCTest
@testable import MantaUI

/// The steps line and a task pill's words. Runs the fixture the desktop's `phoneSteps.test.ts` runs.
final class StepWordsTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Steps: Decodable { let name: String; let line: String; let calls: [[String]] }
        struct Task: Decodable {
            let phase: String; let state: String?; let endedBlocked: Bool?; let recovery: String?
            let words: String; let tone: String
        }
        struct Row: Decodable {
            let name: String; let label: String; let fallback: Bool; let calls: [[String]]
            let title: String; let detail: String; let tasks: [[String]]
        }
        struct Live: Decodable {
            struct Message: Decodable {
                let id: String; let created: Double
                init(from decoder: Decoder) throws {
                    var c = try decoder.unkeyedContainer()
                    id = try c.decode(String.self)
                    created = try c.decode(Double.self)
                }
            }
            let session: String; let finishedJobs: [String]; let jobs: [DelegateJob]
            let cards: [[String]]; let rows: [Message]; let anchors: [String: [String]]
        }
        let rows: [Row]
        let live: Live
        let steps: [Steps]
        let tasks: [Task]
    }

    private func fixture() throws -> Fixture {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().appendingPathComponent("../../../src/shared/phoneSteps.fixture.json")
            .standardized
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    func testStepsLineMatchesTheDesktop() throws {
        for c in try fixture().steps {
            let calls = c.calls.map { StepCall(tool: $0[0], kind: $0[1], status: $0[2], output: $0[3]) }
            XCTAssertEqual(StepWords.line(steps: calls.count, calls: calls), c.line, c.name)
        }
    }

    func testTaskWordsMatchTheDesktop() throws {
        for t in try fixture().tasks {
            let got = TaskPillWords.words(phase: t.phase, state: t.state, endedBlocked: t.endedBlocked ?? false,
                                          recovery: t.recovery)
            XCTAssertEqual(got.words, t.words)
            XCTAssertEqual(got.tone, t.tone)
        }
    }

    func testSheetRowsMatchTheDesktop() throws {
        for c in try fixture().rows {
            let calls = c.calls.map {
                StepCall(tool: $0[0], kind: $0[1], status: $0[2], output: $0[3], label: $0[4], title: $0[5], agent: $0[6])
            }
            let row = StepWords.row(label: c.label, calls: calls, fallback: c.fallback)
            XCTAssertEqual([row.title, row.detail], [c.title, c.detail], c.name)
            XCTAssertEqual(row.tasks.map { [$0.title, $0.agent ?? "", $0.jobId ?? ""] }, c.tasks, c.name)
        }
    }

    func testWhichTasksHaveAPillAndWhere() throws {
        let live = try fixture().live
        let pills = TaskPills.live(jobs: TaskPills.facts(live.jobs), sessionId: live.session,
                                   finishedJobs: Set(live.finishedJobs), finishedChildren: [])
        XCTAssertEqual(pills.map { $0.jobId ?? "" }, live.cards.map { $0[0] })
        XCTAssertEqual(pills.map(\.title), live.cards.map { $0[1] })
        XCTAssertEqual(pills.map(\.words), live.cards.map { TaskPillWords.words(phase: $0[2]).words })
        let anchored = TaskPills.anchor(pills, messages: live.rows.map { (id: $0.id, created: $0.created) })
        XCTAssertEqual(anchored.mapValues { $0.map { $0.jobId ?? "" } }, live.anchors)
    }
}

/// Which replies get a steps line, and where. Blocks are stand-ins: the rule only reads their role.
final class ReplyTurnsTests: XCTestCase {
    private func collapse(_ blocks: [String], running: Bool = false) -> [String] {
        ReplyTurns.collapse(blocks, running: running) { block -> TurnBlockRole<String> in
            if block.hasPrefix("run") { return .run(block) }
            if block.hasPrefix("you") || block == "handoff" { return .boundary }
            return block == "footer" ? .footer : .content
        } line: { "steps(\($0.joined(separator: ",")))" }
    }

    func testOneLinePerReplyAfterItsLastMessageAndAboveItsFooter() {
        XCTAssertEqual(collapse(["you", "run1", "text", "run2", "card", "footer", "you2", "run3", "text3"]),
                       ["you", "text", "card", "steps(run1,run2)", "footer", "you2", "text3", "steps(run3)"])
    }

    func testAReplyWithoutStepsHasNoLineAndOneOfOnlyRunsHasJustTheLine() {
        XCTAssertEqual(collapse(["you", "text", "footer"]), ["you", "text", "footer"])
        XCTAssertEqual(collapse(["you", "run1"]), ["you", "steps(run1)"])
    }

    func testTheRunningReplyShowsNoLineAndKeepsTheFinishedOnes() {
        XCTAssertEqual(collapse(["you", "run1", "text", "you2", "run2", "text2"], running: true),
                       ["you", "text", "steps(run1)", "you2", "text2"])
        XCTAssertEqual(collapse(["you", "run1", "text", "you2"], running: true), ["you", "text", "steps(run1)", "you2"])
    }

    func testATaskPillStillRunningAfterTheReplyStaysAboveItsLine() {
        XCTAssertEqual(collapse(["you", "run1", "text", "pill", "footer"]), ["you", "text", "pill", "steps(run1)", "footer"])
    }

    /// A part that opens without your message continues the reply; a handoff message starts a new one.
    func testAReplySpanningAHandoff() {
        XCTAssertEqual(collapse(["you", "run1", "plain row", "run2", "text"]),
                       ["you", "plain row", "text", "steps(run1,run2)"])
        XCTAssertEqual(collapse(["you", "run1", "handoff", "run2", "text"]),
                       ["you", "steps(run1)", "handoff", "text", "steps(run2)"])
    }

    func testOlderMessagesLoadedAboveChangeNothingBelow() {
        let window = ["text", "run2", "footer", "you2", "run3", "text3"]
        let older = ["you", "run1"]
        let tail = ["you2", "text3", "steps(run3)"]
        XCTAssertEqual(Array(collapse(window).suffix(3)), tail)
        XCTAssertEqual(Array(collapse(older + window).suffix(3)), tail)
    }
}

/// Whether rows added at the end of the transcript pull the reader down to them.
final class FollowNewRowsTests: XCTestCase {
    func testOnlyAReaderNearTheBottomIsTakenToNewRows() {
        XCTAssertTrue(ChatCardFocusPolicy.followsNewRows(scrolledUp: false, phase: .none))
        XCTAssertFalse(ChatCardFocusPolicy.followsNewRows(scrolledUp: true, phase: .none))
    }

    func testAFocusedMessageStaysPutAndAFailedJumpChangesNothing() {
        XCTAssertFalse(ChatCardFocusPolicy.followsNewRows(scrolledUp: false, phase: .locating(id: "m", token: 1)))
        XCTAssertFalse(ChatCardFocusPolicy.followsNewRows(scrolledUp: false, phase: .presented(id: "m", token: 1)))
        XCTAssertTrue(ChatCardFocusPolicy.followsNewRows(scrolledUp: false, phase: .failed("gone")))
        XCTAssertFalse(ChatCardFocusPolicy.followsNewRows(scrolledUp: true, phase: .failed("gone")))
    }
}
