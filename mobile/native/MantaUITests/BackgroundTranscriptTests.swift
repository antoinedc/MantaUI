import XCTest
@testable import MantaUI

// A prompt the box CONFIRMED came from a background source draws as one compact row; every other message
// draws exactly as before. Mapper-level, so Mac-only (`TranscriptBlock` is SwiftUI's side of the target); the
// pure decisions (which receipts collapse) are in BackgroundReceiptsTests, which also runs on Linux.

@MainActor
final class BackgroundTranscriptTests: XCTestCase {

    private func message(_ id: String, _ role: String, _ body: String, created: Double = 1_000, completed: Double? = nil,
                         command: OpencodeCommandOrigin? = nil) -> OpencodeMessage {
        OpencodeMessage(
            info: OpencodeMessageInfo(
                id: id, sessionID: "ses", role: OpencodeRole(rawValue: role),
                time: OpencodeTime(created: created, completed: completed),
                modelID: nil, providerID: nil, tokens: nil, finish: nil, command: command
            ),
            parts: [OpencodePart(type: "text", id: "\(id):text:0", messageID: id, text: body)]
        )
    }

    private func user(_ id: String, _ body: String = "check the build", command: OpencodeCommandOrigin? = nil) -> OpencodeMessage {
        message(id, "user", body, command: command)
    }

    private func reply(_ id: String, _ body: String = "On it.") -> OpencodeMessage {
        message(id, "assistant", body, created: 1_500, completed: 2_000)
    }

    private func map(_ messages: [OpencodeMessage], sources: [String: BackgroundSourceRow] = [:]) -> [TranscriptBlock] {
        let options = TranscriptMapOptions(backgroundSources: sources)
        return ChatTranscriptMapper.blocks(
            from: BoxViewFixture.stampRuns(BoxViewFixture.stamp(messages, running: false)),
            voiceNotes: [], widgets: [], options: options)
    }

    private func row(_ receiptId: String = "r1", folded: Int = 0) -> BackgroundSourceRow {
        BackgroundSourceRow(receiptId: receiptId, source: "Scheduled check", outcome: "Delivered", foldedCount: folded)
    }

    func testAConfirmedPromptBecomesASourceRowWithItsFullText() {
        let blocks = map([user("m1", "check the build and report"), reply("m2")], sources: ["m1": row()])
        guard case .background(let turn) = blocks.first else { return XCTFail("expected .background, got \(blocks)") }
        XCTAssertEqual(turn.messageID, "m1")
        XCTAssertEqual(turn.source, row())
        XCTAssertEqual(turn.expandedText, "check the build and report")
        XCTAssertEqual(turn.at, Date(timeIntervalSince1970: 1))
        XCTAssertEqual(blocks.first?.timestamp, Date(timeIntervalSince1970: 1))
    }

    func testAPromptTheBoxDidNotConfirmStaysAUserBand() {
        let blocks = map([user("m1", "I wrote this myself"), reply("m2")], sources: ["other": row()])
        guard case .user(let text, _) = blocks.first else { return XCTFail("expected .user, got \(blocks)") }
        XCTAssertEqual(text, "I wrote this myself")
    }

    func testNoSourcesIsTheBehaviourBeforeReceiptsExisted() {
        let messages = [user("m1"), reply("m2"), user("m3", "again")]
        XCTAssertEqual(map(messages), map(messages, sources: [:]))
        for block in map(messages) {
            if case .background = block { XCTFail("nothing is a background row without a receipt") }
        }
    }

    func testOnlyUserPromptsCollapseNeverAReplyThatSharesAnId() {
        // a receipt naming an assistant message (a job result) must not touch the reply
        let messages = [user("m1"), reply("m2", "Here is the result")]
        XCTAssertEqual(map(messages, sources: ["m2": row()]), map(messages), "the reply draws exactly as without a receipt")
    }

    func testTheBoxsReceiptWinsOverACommandOrigin() {
        let origin = OpencodeCommandOrigin(name: "review", arguments: "main")
        let blocks = map([user("m1", "template", command: origin)], sources: ["m1": row()])
        guard case .background = blocks.first else { return XCTFail("expected .background, got \(blocks)") }
        // and a command prompt with no receipt is unchanged
        guard case .command = map([user("m1", "template", command: origin)]).first else { return XCTFail("expected .command") }
    }

    func testRowIdentityIsTheMessageAndUniqueAcrossRepeats() {
        // the same check every few minutes: identical text, distinct messages → distinct, stable rows
        let messages = [user("m1"), reply("r1"), user("m2"), reply("r2")]
        let sources = ["m1": row("a"), "m2": row("b")]
        let first = uniqueTranscriptRows(map(messages, sources: sources)).map(\.id)
        let second = uniqueTranscriptRows(map(messages, sources: sources)).map(\.id)
        XCTAssertEqual(first, second, "a refetch reproduces the same ids")
        XCTAssertEqual(Set(first).count, first.count)
        XCTAssertTrue(first.contains("bg-m1"))
        XCTAssertTrue(first.contains("bg-m2"))
    }

    func testTheSourceRowChangingKeepsTheRowIdentity() {
        let before = uniqueTranscriptRows(map([user("m1")], sources: ["m1": row("a")])).map(\.id)
        let after = uniqueTranscriptRows(map([user("m1")], sources: ["m1": row("a", folded: 3)])).map(\.id)
        XCTAssertEqual(before, after, "a folded count arriving later updates the row in place")
    }
}
