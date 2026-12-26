import SwiftUI
import XCTest
@testable import MantaUI

/// Where the cards under a reply land in the transcript. Needs the app target (the mapper is not in the Linux view).
final class ReplyCardMapperTests: XCTestCase {
    private func message(_ id: String, parts: [OpencodePart]) -> OpencodeMessage {
        OpencodeMessage(
            info: OpencodeMessageInfo(id: id, sessionID: "ses", role: OpencodeRole(rawValue: "assistant"),
                                      time: OpencodeTime(created: 1_000, completed: 2_000), modelID: nil,
                                      providerID: nil, tokens: nil, finish: nil, command: nil),
            parts: parts)
    }

    private func routinePart(status: String = "completed") -> OpencodePart {
        ToolActivity.makeToolPart(id: "m1:call", messageID: "m1", callID: "call", tool: "routine_create", status: status,
                                  input: ["cron": .string("0 8 * * *")], output: "Created, id 1a2b3c4d")
    }

    private func words(_ id: String) -> OpencodePart {
        OpencodePart(type: "text", id: "\(id):text:0", messageID: id, text: "Done.")
    }

    private func artifact() -> ReadyArtifact {
        ReadyArtifact(id: "a1", project: "atlas", projectName: "Atlas", sessionId: "ses", kind: "page",
                      title: "Mockup", action: "open", createdAt: 1_500, ready: true)
    }

    private func ids(_ blocks: [TranscriptBlock]) -> [String] { blocks.map(\.stableScrollID) }

    func testAFinishedRoutineCallAndADeliveredArtifactAreCards() {
        var options = TranscriptMapOptions()
        options.artifacts = [artifact()]
        let blocks = ChatTranscriptMapper.blocks(
            from: [message("m1", parts: [words("m1"), routinePart()])], voiceNotes: [], widgets: [], options: options)
        XCTAssertEqual(ids(blocks).filter { $0 != "tf-m1" }, ["pm1:text:0", "rt-m1:call", "art-a1"])
    }

    func testARunningRoutineCallStaysAToolLine() {
        let blocks = ChatTranscriptMapper.blocks(
            from: [message("m1", parts: [routinePart(status: "running")])], voiceNotes: [], widgets: [],
            options: TranscriptMapOptions())
        XCTAssertFalse(ids(blocks).contains("rt-m1:call"))
    }

    /// The box still counts the call in a run: the ledger must not draw that run again beside the card.
    func testTheLiveLedgerDoesNotRepeatACallDrawnAsACard() throws {
        let part = try JSONDecoder().decode(LiveRunPart.self, from: Data("""
        {"id":"m1:call","callID":"call","messageID":"m1","runId":"r1","tool":"routine_create","status":"completed",
         "activity":{"label":"Used routine create"}}
        """.utf8))
        let layout: [LiveBlock] = [.run(id: "r1", segmentId: "r1")]
        let canonical: [TranscriptBlock] = ChatTranscriptMapper.blocks(
            from: [message("m1", parts: [routinePart()])], voiceNotes: [], widgets: [], options: TranscriptMapOptions())

        let tail = ChatTranscriptMapper.liveTail(
            layout: layout, runs: [:], parts: [part], closed: [], chunks: [], tails: [:], subagents: [],
            taskContext: TaskStatusContext(childRunning: [:], jobStatus: [:], jobStatusByID: [:]),
            showReasoning: false, canonical: canonical, running: false)

        XCTAssertTrue(tail.blocks.isEmpty)
        XCTAssertTrue(ChatTranscriptMapper.coversLayout(
            canonical: canonical, layout: layout, showReasoning: false, parts: [part]))
    }

    /// The list measures off-screen rows in a cell the environment doesn't reach: the cell's own context must be
    /// enough to lay a card out as it is drawn.
    @MainActor
    func testACardMeasuresTheSameWithOrWithoutTheEnvironment() {
        let context = ReplyCardsContext()
        let ref = RoutineToolRef(partId: "p1", isUpdate: false, routineId: "1a2b3c4d", name: "Morning check")
        let blocks: [TranscriptBlock] = [.artifact(artifact()), .routine(ref)]

        for block in blocks {
            let row = TranscriptRow(id: block.stableScrollID, block: block)
            let cell = TranscriptCellReveal(cellReveal: nil, item: row, tokens: .scheme(.dark), onRetry: { _ in },
                                            replyCards: context)
            let bare = TranscriptCellReveal(cellReveal: nil, item: row, tokens: .scheme(.dark), onRetry: { _ in })
            XCTAssertEqual(height(cell), height(cell.environment(\.replyCards, context)), accuracy: 0.5)
            // Without the context there is no artifact card and no routine button: a shorter row.
            XCTAssertGreaterThan(height(cell), height(bare) + 20)
        }
    }

    @MainActor
    private func height(_ view: some View) -> CGFloat {
        UIHostingController(rootView: view).sizeThatFits(in: CGSize(width: 390, height: CGFloat.greatestFiniteMagnitude)).height
    }
}
