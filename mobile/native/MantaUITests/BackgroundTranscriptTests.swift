import XCTest
@testable import MantaUI

// Background messages in the transcript: the mapper puts the plan (BackgroundMessagesTests, Linux) into the block list.
// These need `TranscriptBlock` (SwiftUI), so they run on the Mac only (`ios-mantaui` `test-unit`).

@MainActor
final class BackgroundTranscriptTests: XCTestCase {

    // MARK: - Fixtures

    private func message(_ id: String, _ role: String, completed: Bool = false, origin: OpencodeMessageOrigin? = nil,
                         background: Bool? = nil, parts: [OpencodePart]) -> OpencodeMessage {
        OpencodeMessage(
            info: OpencodeMessageInfo(
                id: id, sessionID: "ses", role: OpencodeRole(rawValue: role),
                time: OpencodeTime(created: 1_797_193_800_000, completed: completed ? 1_797_193_801_000 : nil),
                modelID: nil, providerID: nil, origin: origin, background: background),
            parts: parts)
    }

    private func text(_ messageID: String, _ value: String) -> OpencodePart {
        OpencodePart(type: "text", id: "\(messageID):text:0", messageID: messageID, text: value)
    }

    private func person(_ id: String, _ body: String = "go") -> OpencodeMessage {
        message(id, "user", parts: [text(id, body)])
    }

    private func background(_ id: String, kind: String = "schedule", ref: String? = "job1", _ body: String = "check the review") -> OpencodeMessage {
        message(id, "user", origin: OpencodeMessageOrigin(kind: kind, ref: ref), parts: [text(id, body)])
    }

    private func reply(_ id: String, _ body: String, completed: Bool = true, extra: [OpencodePart] = []) -> OpencodeMessage {
        message(id, "assistant", completed: completed, parts: [text(id, body)] + extra)
    }

    private func map(_ messages: [OpencodeMessage], _ options: TranscriptMapOptions = TranscriptMapOptions()) -> [TranscriptBlock] {
        ChatTranscriptMapper.blocks(from: BoxViewFixture.stampRuns(messages), voiceNotes: [], widgets: [], options: options)
    }

    private func ids(_ blocks: [TranscriptBlock]) -> [String] { uniqueTranscriptRows(blocks).map(\.id) }

    private func row(_ block: TranscriptBlock?) throws -> TranscriptBackgroundRow {
        guard case .background(let row)? = block else {
            XCTFail("expected a background row, got \(String(describing: block))")
            throw NotABackgroundRow()
        }
        return row
    }

    private struct NotABackgroundRow: Error {}

    private func isBackground(_ block: TranscriptBlock) -> Bool {
        if case .background = block { return true } else { return false }
    }

    private func isUser(_ block: TranscriptBlock) -> Bool {
        if case .user = block { return true } else { return false }
    }

    private func proseTexts(_ blocks: [TranscriptBlock]) -> [String] {
        blocks.compactMap { if case .prose(let t, _, _) = $0 { return t } else { return nil } }
    }

    // MARK: - Step A

    func testABackgroundMessageAndItsReplyBecomeOneRowWithTheReplyInside() throws {
        let blocks = map([person("u1", "ship it"), reply("a1", "Done."), background("s1"), reply("a2", "Still waiting.")])
        XCTAssertEqual(blocks.filter(isBackground).count, 1, "ONE row for the check and its reply")
        let r = try row(blocks.last { isBackground($0) })
        XCTAssertEqual(r.id, "bg-s1")
        XCTAssertEqual(blocks.last { isBackground($0) }?.stableScrollID, "bg-s1")
        guard case .source(let member) = r.content else { return XCTFail("expected one source row") }
        XCTAssertEqual(member.unit.label, "Scheduled check")
        XCTAssertEqual(member.unit.reply, "Still waiting.")
        XCTAssertEqual(proseTexts(member.replies), ["Still waiting."], "the reply's blocks ride inside the row")
        XCTAssertEqual(blocks.filter(isUser).count, 1, "the check is not drawn as a typed bubble")
        XCTAssertEqual(proseTexts(blocks), ["Done."], "and its reply is not drawn beside the row")
    }

    func testWithoutARecordedOriginTheTranscriptIsDrawnAsBefore() {
        let blocks = map([person("u1", "hello"), reply("a1", "hi"), person("u2", "tick"), reply("a2", "ok")])
        XCTAssertFalse(blocks.contains(where: isBackground))
        XCTAssertEqual(blocks.filter(isUser).count, 2)
        XCTAssertEqual(proseTexts(blocks), ["hi", "ok"])
    }

    func testAKindThisAppDoesNotKnowIsDrawnAsTheTypedMessageItWas() {
        let blocks = map([background("s1", kind: "carrier-pigeon"), reply("a1", "ok")])
        XCTAssertFalse(blocks.contains(where: isBackground))
        XCTAssertEqual(blocks.filter(isUser).count, 1)
        XCTAssertEqual(proseTexts(blocks), ["ok"])
    }

    func testATaskResultKeepsItsOwnCardAndIsNeverFolded() throws {
        let result = message("r1", "assistant", completed: true, background: true,
                             parts: [text("r1", "The build finished."), OpencodePart(type: "background-result", id: "r1:res", messageID: "r1")])
        let blocks = map([background("s1"), reply("a1", "ok"), result])
        XCTAssertEqual(blocks.filter(isBackground).count, 1)
        _ = try row(blocks.first)
        XCTAssertEqual(proseTexts(blocks), ["The build finished."])
    }

    func testAReplyThatAsksStaysOpenTheRowKeepsItsPlaceAndTheReplyFollowsAsOrdinaryRows() throws {
        let question = OpencodePart(type: "tool", id: "q", messageID: "a1", extra: ["tool": .string("question")])
        let blocks = map([background("w1", kind: "webhook", ref: "h1", "rejected"), reply("a1", "Reset it?", extra: [question])])
        let r = try row(blocks.first)
        guard case .asking(let unit) = r.content else { return XCTFail("expected an asking row") }
        XCTAssertEqual(unit.kind, .webhook)
        XCTAssertEqual(proseTexts(blocks), ["Reset it?"], "the question's text is drawn in full, as any reply")
    }

    func testALivePendingQuestionAlsoKeepsTheReplyOpen() throws {
        let options = TranscriptMapOptions(askingMessageIDs: ["a1"])
        let blocks = map([background("w1", kind: "webhook", ref: nil, "rejected"), reply("a1", "Reset it?")], options)
        guard case .asking = try row(blocks.first).content else { return XCTFail("expected an asking row") }
    }

    func testAReplyStillRunningStandsForItButDrawsNothingYet() throws {
        let blocks = map([background("s1"), reply("a1", "partial", completed: false)])
        XCTAssertEqual(blocks.count, 1)
        guard case .source(let member) = try row(blocks.first).content else { return XCTFail() }
        XCTAssertEqual(member.unit.replyIDs, ["a1"])
        XCTAssertTrue(member.replies.isEmpty)
    }

    func testTheSourceRowNamesItsSenderFromTheChatsList() throws {
        let job = ScheduledJob(id: "job1", cron: "0 9 * * *", prompt: "p", recurring: true, label: "App Store review check",
                               sessionID: "ses", directory: "/", createdAt: 1, lastFiredMinute: nil, routineId: nil)
        let names = BackgroundSourceNames.build(schedules: [job], webhooks: [])
        let blocks = map([background("s1"), reply("a1", "ok")], TranscriptMapOptions(backgroundNames: names))
        guard case .source(let member) = try row(blocks.first).content else { return XCTFail() }
        XCTAssertEqual(member.unit.name, "App Store review check")
        XCTAssertEqual(member.unit.cadence, "daily 9:00")
    }

    // MARK: - Step B

    func testConsecutiveBackgroundEventsFoldIntoOneBlockWhoseRowKeepsTheFirstMessagesId() throws {
        let one = map([background("s1"), reply("a1", "one")])
        let two = map([background("s1"), reply("a1", "one"), background("s2"), reply("a2", "two")])
        XCTAssertEqual(ids(one), ["bg-s1"])
        XCTAssertEqual(ids(two), ["bg-s1"], "a check joining a row updates it in place: same row id")
        guard case .group(let summary, let members) = try row(two.first).content else { return XCTFail("expected a block") }
        XCTAssertEqual(summary.count, 2)
        XCTAssertEqual(summary.title, "2 background updates")
        XCTAssertEqual(members.map(\.unit.id), ["s1", "s2"])
        XCTAssertEqual(members.map { proseTexts($0.replies) }, [["one"], ["two"]])
    }

    func testAPersonsMessageEndsTheBlockAndAQuestionBreaksOutOfIt() throws {
        let question = OpencodePart(type: "tool", id: "q", messageID: "aw", extra: ["tool": .string("question")])
        let blocks = map([
            background("s1"), reply("a1", "1"), background("s2"), reply("a2", "2"),
            background("w1", kind: "webhook", ref: "h", "rejected"), reply("aw", "Reset it?", extra: [question]),
            background("s3"), reply("a3", "3"), background("s4"), reply("a4", "4"),
            person("u1", "thanks"), reply("ar", "np"),
        ])
        let rows = blocks.compactMap { block -> TranscriptBackgroundRow? in
            if case .background(let r) = block { return r } else { return nil }
        }
        XCTAssertEqual(rows.map(\.id), ["bg-s1", "bg-w1", "bg-s3"])
        guard case .group(_, let first) = rows[0].content, case .asking = rows[1].content,
              case .group(_, let second) = rows[2].content else { return XCTFail("\(rows.map(\.content))") }
        XCTAssertEqual(first.map(\.unit.id), ["s1", "s2"])
        XCTAssertEqual(second.map(\.unit.id), ["s3", "s4"])
        // the reply that asks is drawn in full, between the two blocks; what the person said ends the second one
        let askingAt = try XCTUnwrap(blocks.firstIndex { if case .background(let r) = $0, r.id == "bg-w1" { return true } else { return false } })
        let thirdAt = try XCTUnwrap(blocks.firstIndex { if case .background(let r) = $0, r.id == "bg-s3" { return true } else { return false } })
        XCTAssertEqual(proseTexts(Array(blocks[askingAt..<thirdAt])), ["Reset it?"])
        XCTAssertEqual(proseTexts(Array(blocks[thirdAt...])), ["np"])
    }

    // MARK: - Looking inside a row

    func testFlattenedAndDeepMappedReachTheBlocksFoldedInsideARow() throws {
        let blocks = map([background("s1"), reply("a1", "Still waiting.")])
        XCTAssertEqual(proseTexts(blocks.flattened), ["Still waiting."], "the prose inside the row is reachable")
        XCTAssertTrue(blocks.contains(where: isBackground))
        let shouted = blocks[0].deepMapped { inner in
            if case .prose(let t, let at, let id) = inner { return .prose(t.uppercased(), at: at, partID: id) }
            return inner
        }
        guard case .source(let member) = try row(shouted).content else { return XCTFail() }
        XCTAssertEqual(proseTexts(member.replies), ["STILL WAITING."])
        XCTAssertEqual(shouted.stableScrollID, "bg-s1", "a mapped row keeps its identity")
    }

    func testTheLiveTailTreatsAReplyFoldedInsideARowAsAlreadyOnTheTranscript() {
        let canonical = map([background("s1"), reply("a1", "Still waiting.")])
        let layout: [LiveBlock] = [.text(partID: "a1:text:0", messageID: "a1")]
        XCTAssertTrue(ChatTranscriptMapper.coversLayout(canonical: canonical, layout: layout, showReasoning: false),
                      "the turn's ledger can be forgotten once its prose is folded into a row")
    }

    func testTheRowIdsStayUniqueAndDeterministicAcrossARefetch() {
        let messages = [background("s1"), reply("a1", "1"), person("u1"), background("s2"), reply("a2", "2")]
        XCTAssertEqual(ids(map(messages)), ids(map(messages)))
        XCTAssertEqual(Set(ids(map(messages))).count, ids(map(messages)).count)
    }
}
