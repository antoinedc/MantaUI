import Foundation
import XCTest
@testable import MantaUI

/// The cards under a reply: which artifact goes where, what a routine tool call becomes, and the desktop's words.
final class ReplyCardTests: XCTestCase {
    private var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "UTC") ?? .current
        return c
    }
    /// Friday 25 Dec 2026 10:00 UTC.
    private let now: Double = 1_798_192_800_000

    private func shared<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().appendingPathComponent("../../../src/shared/\(name)")
            .standardized
        return try JSONDecoder().decode(type, from: Data(contentsOf: url))
    }

    private struct MatchFixture: Decodable {
        struct Case: Decodable {
            var name: String
            var messages: [OpencodeMessage]
            var rows: [ReadyArtifact]
            var storedJobIds: [String]?
            var expected: [String: [String]]
        }
        var cases: [Case]
    }

    func testArtifactMatchingMatchesTheSharedFixture() throws {
        let cases = try shared("artifactMatch.fixture.json", as: MatchFixture.self).cases
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let got = ArtifactMatch.match(c.messages, rows: c.rows, stored: Set(c.storedJobIds ?? []))
            XCTAssertEqual(got.mapValues { $0.map(\.id) }, c.expected, c.name)
        }
    }

    private struct WordsFixture: Decodable {
        struct Run: Decodable {
            struct Body: Decodable {
                var status: String
                var report: RoutineRunInfo.Report?
                var error: String?
                var question: String?
                var notes: [String]?
            }
            var run: Body
            var label: String
            var detail: String
        }
        var cadence: [[String]]
        var tellMe: [[String]]
        var tildePath: [[String]]
        var runs: [Run]
    }

    func testRoutineWordsMatchTheSharedFixture() throws {
        let f = try shared("routineCard.fixture.json", as: WordsFixture.self)
        for c in f.cadence { XCTAssertEqual(RoutineWords.cadence(c[0]), c[1], c[0]) }
        for c in f.tellMe { XCTAssertEqual(RoutineWords.tellMe(c[0]), c[1]) }
        for c in f.tildePath { XCTAssertEqual(RoutineWords.tildePath(c[0]), c[1]) }
        for c in f.runs {
            let run = RoutineRunInfo(id: "r", status: c.run.status, queuedAt: 0, report: c.run.report,
                                     error: c.run.error, question: c.run.question, notes: c.run.notes)
            XCTAssertEqual(RoutineWords.runLabel(status: run.status, outcome: run.report?.outcome), c.label)
            XCTAssertEqual(RoutineWords.runDetail(run), c.detail)
        }
        XCTAssertEqual(RoutineWords.memoryLines("a\n\n b\n"), 2)
    }

    private func part(_ tool: String, status: String = "completed", input: [String: JSONValue] = [:],
                      output: String = "Routine created (id 1a2b3c4d).") -> OpencodePart {
        OpencodePart(type: "tool", id: "p1", messageID: "m1", extra: [
            "tool": .string(tool),
            "state": .object(["status": .string(status), "input": .object(input), "output": .string(output)]),
        ])
    }

    func testOnlyAFinishedCreateOrUpdateIsACard() {
        XCTAssertEqual(RoutineToolRef.from(part: part("routine_create"))?.isUpdate, false)
        XCTAssertEqual(RoutineToolRef.from(part: part("manta_routine_update"))?.isUpdate, true)
        XCTAssertEqual(RoutineToolRef.from(part: part("routine_create"))?.routineId, "1a2b3c4d")
        XCTAssertNil(RoutineToolRef.from(part: part("routine_create", status: "running")))
        XCTAssertNil(RoutineToolRef.from(part: part("routine_create", status: "error")))
        XCTAssertNil(RoutineToolRef.from(part: part("routine_report")))
        XCTAssertNil(RoutineToolRef.from(part: part("read")))
    }

    func testCardWithMissingFieldsStillReads() throws {
        let ref = try XCTUnwrap(RoutineToolRef.from(part: part("routine_update", output: "done")))
        XCTAssertNil(ref.routineId)
        let card = RoutineCardContent(ref: ref, routine: nil, now: now, calendar: calendar)
        XCTAssertEqual(card.title, "Routine")
        XCTAssertEqual(card.kicker, "Routine updated")
        XCTAssertEqual(card.when, "—")
        XCTAssertNil(card.folder)
        XCTAssertEqual(card.tellYou, "When it finds something")
        XCTAssertNil(card.startsKnowing)
    }

    func testCardPrefersTheBoxAndSaysFirstOrNextRun() throws {
        let ref = try XCTUnwrap(RoutineToolRef.from(part: part("routine_create", input: [
            "name": .string("Old name"), "cron": .string("0 8 * * 1-5"), "memory": .string("one\ntwo"),
        ])))
        let fallback = RoutineCardContent(ref: ref, routine: nil, now: now, calendar: calendar)
        // Friday 10:00: the next weekday 08:00 is Monday the 28th.
        XCTAssertEqual(fallback.when, "Weekdays at 8:00 · first run Mon 28 Dec")
        XCTAssertEqual(fallback.startsKnowing, "The baselines from this chat (2 lines)")

        let routine = RoutineInfo(id: "1a2b3c4d", name: "Morning numbers", directory: "/home/dev/projects/atlas",
                                  cron: "0 9 * * *", access: "read", notify: "always", nextRunAt: now + 86_400_000)
        var update = ref
        update = RoutineToolRef(partId: update.partId, isUpdate: true, routineId: update.routineId)
        let card = RoutineCardContent(ref: update, routine: routine, now: now, calendar: calendar)
        XCTAssertEqual(card.title, "Morning numbers")
        XCTAssertEqual(card.when, "Daily at 9:00 · next run tomorrow")
        XCTAssertEqual(card.folder, "~/projects/atlas · read-only")
        XCTAssertEqual(card.tellYou, "Every run")
    }

    /// A routine with an agent and no model of its own runs on the agent's model, and the phone has no
    /// agent name for it: the row is left out.
    func testRoutineSheetModel() {
        var routine = RoutineInfo(id: "1a2b3c4d", name: "Numbers", cron: "0 9 * * *")
        XCTAssertEqual(RoutineWords.modelText(routine, catalogue: [:]), "Model not set")
        routine.agent = "dev"
        XCTAssertNil(RoutineWords.modelText(routine, catalogue: [:]))
        routine.model = RoutineInfo.Model(providerID: "anthropic", modelID: "sonnet", variant: "high")
        XCTAssertEqual(RoutineWords.modelText(routine, catalogue: ["anthropic/sonnet": "Sonnet 5.5"]),
                       "Sonnet 5.5 · high")
    }

    func testNextRunFollowsCronsEitherDayRule() {
        // Day 1 OR Sunday: from Friday the 25th, Sunday the 27th comes first.
        XCTAssertEqual(RoutineWords.nextRun("0 0 1 * 0", from: now, calendar: calendar), 1_798_329_600_000)
        XCTAssertNil(RoutineWords.nextRun("61 * * * *", from: now, calendar: calendar))
    }

    func testRunLineNamesTheDayAndAManualPress() {
        let run = RoutineRunInfo(id: "r", status: "failed", trigger: "manual", queuedAt: now - 3_600_000)
        XCTAssertEqual(RoutineWords.runLine(run, now: now, calendar: calendar), "Today at 9:00 · Failed · you pressed Run now")
    }

    func testOnlyTheBoxesDeletedSentenceCountsAsGone() {
        XCTAssertTrue(RoutineWords.isGone(MantaError.server("That routine no longer exists.")))
        XCTAssertFalse(RoutineWords.isGone(MantaError.server("The box is busy")))
        XCTAssertFalse(RoutineWords.isGone(MantaError.transport("offline")))
        XCTAssertEqual(RoutineWords.runNowFailed("The box is busy"), "Couldn't start the run — The box is busy")
        XCTAssertEqual(RoutineWords.queued(name: "Numbers", alreadyQueued: true), "Numbers is already waiting in line")
    }

    @MainActor
    func testAProjectConversationIsKnownOnlyOnItsOwnBox() {
        let book = ProjectConversations()
        book.remember(box: "one", tmuxSession: "ws", windowIndex: 2, slug: "atlas")
        XCTAssertEqual(book.slug(box: "one", tmuxSession: "ws", windowIndex: 2), "atlas")
        XCTAssertNil(book.slug(box: "two", tmuxSession: "ws", windowIndex: 2))
        XCTAssertNil(book.slug(box: "one", tmuxSession: "ws", windowIndex: 3))
    }

    func testTheBoxNamesTheProjectForItsConversationSessionOnly() throws {
        let projects = try JSONDecoder().decode([MantaProject].self, from: Data("""
        [{"tmuxSession":"a","defaultCwd":"/a","windows":[],"attached":false,
          "conversation":{"sessionId":"ses_w","windowIndex":0,"kind":"workspace","dot":"idle"}},
         {"tmuxSession":"b","defaultCwd":"/b","windows":[],"attached":false,
          "conversation":{"sessionId":"ses_p","windowIndex":null,"kind":"project","slug":"atlas","dot":"idle"}}]
        """.utf8))
        XCTAssertEqual(MantaWorkspaceConversation.projectSlug(of: "ses_p", in: projects), "atlas")
        XCTAssertNil(MantaWorkspaceConversation.projectSlug(of: "ses_w", in: projects))
        XCTAssertNil(MantaWorkspaceConversation.projectSlug(of: "ses_other", in: projects))
    }

    /// An older box sends no slug: the conversation still reads.
    func testAConversationWithoutASlugStillDecodes() throws {
        let conversation = try JSONDecoder().decode(MantaWorkspaceConversation.self, from: Data("""
        {"sessionId":"ses_p","windowIndex":1,"kind":"project","dot":"idle"}
        """.utf8))
        XCTAssertEqual(conversation.kind, "project")
        XCTAssertNil(conversation.slug)
    }
}
