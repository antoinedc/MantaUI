import XCTest
@testable import MantaUI

/// The steps line and the task pills in the transcript. Needs the app target (the mapper is not in the Linux view);
/// the words and the turn rule alone run on Linux (StepWordsTests).
final class ReplyStepsTests: XCTestCase {
    private func message(_ id: String, _ role: String = "assistant", at: Double = 1_000,
                         parts: [OpencodePart]) -> OpencodeMessage {
        OpencodeMessage(
            info: OpencodeMessageInfo(id: id, sessionID: "ses", role: OpencodeRole(rawValue: role),
                                      time: OpencodeTime(created: at, completed: at + 500), modelID: nil,
                                      providerID: nil, tokens: nil, finish: nil, command: nil),
            parts: parts)
    }

    private func ask(_ id: String, at: Double = 500) -> OpencodeMessage {
        message(id, "user", at: at, parts: [OpencodePart(type: "text", id: "\(id):text:0", messageID: id, text: "Go")])
    }

    private func words(_ id: String) -> OpencodePart {
        OpencodePart(type: "text", id: "\(id):text:0", messageID: id, text: "Done.")
    }

    private func read(_ id: String, _ message: String, status: String = "completed") -> OpencodePart {
        ToolActivity.makeToolPart(id: id, messageID: message, callID: id, tool: "read", status: status,
                                  input: [:], output: "ok")
    }

    private func result(_ id: String, jobId: String) -> OpencodePart {
        var extra: [String: JSONValue] = [:]
        extra["jobId"] = .string(jobId)
        extra["state"] = .string("completed")
        extra["name"] = .string("Fix quotes")
        return OpencodePart(type: "background-result", id: "\(id):bg", messageID: id, text: "report", extra: extra)
    }

    private func job(_ id: String, status: String = "running", at: Double) -> DelegateJob {
        var job = DelegateJob(id: id, parentSessionID: "ses", childSessionID: "child-\(id)", status: status)
        job.title = "Check invoices"
        job.createdAt = at
        job.item = DelegateJobItem(id: "itm_\(id)", number: 7, project: "atlas")
        return job
    }

    private func drawn(_ messages: [OpencodeMessage], jobs: [DelegateJob] = [], running: Bool = false) -> [TranscriptBlock] {
        var options = TranscriptMapOptions()
        options.jobs = TaskPills.facts(jobs)
        let mapped = ChatTranscriptMapper.blocks(from: messages, voiceNotes: [], widgets: [], options: options)
        let cache = ReplyStepsCache()
        return ReplySteps.collapse(mapped, running: running, make: cache.steps(for:))
    }

    private func ids(_ blocks: [TranscriptBlock]) -> [String] { blocks.map(\.stableScrollID) }

    private func lines(_ blocks: [TranscriptBlock]) -> [ReplySteps] {
        blocks.compactMap { if case .replySteps(let reply) = $0 { return reply } else { return nil } }
    }

    private func pills(_ blocks: [TranscriptBlock]) -> [TaskPill] {
        blocks.compactMap { if case .taskPill(let pill) = $0 { return pill } else { return nil } }
    }

    func testAFinishedReplyHasOneLineForAllItsRunsAndNoToolRows() {
        let blocks = drawn([ask("u1"), message("a1", parts: [read("r1", "a1")]),
                            message("a2", at: 2_000, parts: [words("a2"), read("r2", "a2", status: "error")])])
        XCTAssertFalse(blocks.contains { if case .activity = $0 { return true } else { return false } })
        XCTAssertEqual(lines(blocks).count, 1)
        XCTAssertEqual(lines(blocks).first?.steps, 2)
        XCTAssertEqual(lines(blocks).first?.runs.flatMap(\.parts).map(\.id), ["r1", "r2"])
    }

    func testAReplyWithoutStepsHasNoLine() {
        XCTAssertTrue(lines(drawn([ask("u1"), message("a1", parts: [words("a1")])])).isEmpty)
    }

    func testARunningReplyShowsNoLine() {
        let finished = [ask("u1"), message("a1", parts: [read("r1", "a1")]), ask("u2", at: 3_000),
                        message("a2", at: 4_000, parts: [read("r2", "a2"), words("a2")])]
        XCTAssertEqual(lines(drawn(finished, running: true)).map(\.steps), [1])
        XCTAssertEqual(lines(drawn(finished)).map(\.steps), [1, 1])
    }

    func testOlderMessagesLoadedAboveKeepEveryRowId() {
        let window = [message("a2", at: 2_000, parts: [read("r2", "a2"), words("a2")])]
        let whole = [ask("u1"), message("a1", parts: [read("r1", "a1")])] + window
        let before = ids(drawn(window))
        XCTAssertEqual(Array(ids(drawn(whole)).suffix(before.count)), before)
    }

    func testAFinishedTaskIsAPillAndOneStillRunningStaysUnderItsReply() throws {
        let messages = [ask("u1"), message("a1", parts: [read("r1", "a1"), words("a1")]),
                        message("bg", at: 9_000, parts: [result("bg", jobId: "j_done")])]
        let blocks = drawn(messages, jobs: [job("j_live", at: 1_200), job("j_done", status: "done", at: 1_100)])
        XCTAssertEqual(pills(blocks).map(\.sentence), ["Check invoices · running", "Check invoices · done"])
        XCTAssertEqual(pills(blocks).first?.item?.id, "itm_j_live")
        // Under the reply that started it, above that reply's one line.
        let order = ids(blocks)
        let live = try XCTUnwrap(order.firstIndex(of: "tp-j_live"))
        let line = try XCTUnwrap(order.firstIndex(of: lines(blocks).first?.id ?? ""))
        XCTAssertLessThan(live, line)
    }

    func testAReplyOfOnlyTasksStartedHasALineSayingSo() {
        let start = ToolActivity.makeToolPart(id: "c1", messageID: "a1", callID: "c1", tool: "agent_handoff",
                                              status: "completed", input: ["title": .string("Fix quotes")],
                                              output: "Handed to Dev (job 1a2b3c4d).")
        XCTAssertEqual(lines(drawn([ask("u1"), message("a1", parts: [start])])).map(\.line),
                       ["1 step · 1 task started"])
    }
}
