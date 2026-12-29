import XCTest
@testable import MantaUI

/// The desktop's words and order. The words run the shared fixture the box and
/// desktop use; the order cases are the desktop's `homeView.test.ts` ones.
final class WorkWordsTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Status: Decodable { let name: String; let facts: SentenceFacts; let sentence: String }
        struct Lines: Decodable, Equatable { let line1: String; let line2: String? }
        struct Earlier: Decodable { let name: String; let earlier: WorkEarlier?; let lines: Lines? }
        /// The desktop takes the catalogue as an object by key or as a list of models.
        struct Catalogue: Decodable {
            struct Entry: Decodable { let id: String?; let key: String?; let name: String }
            let names: [String: String]
            init(from decoder: Decoder) throws {
                let c = try decoder.singleValueContainer()
                if let list = try? c.decode([Entry].self) {
                    names = Dictionary(uniqueKeysWithValues: list.compactMap { e in (e.id ?? e.key).map { ($0, e.name) } })
                } else {
                    names = try c.decode([String: String].self)
                }
            }
        }
        struct Model: Decodable { let name: String; let key: String?; let catalogue: Catalogue?; let label: String }
        struct Card: Decodable { let name: String; let facts: SentenceFacts; let lastActiveAt: Double?; let line: String }
        struct Failure: Decodable {
            let name: String; let endReason: String?; let durationMs: Double?; let text: String?; let lostLogin: Bool?
        }
        let cases: [Status]
        let earlierCases: [Earlier]
        let modelCases: [Model]
        let cardCases: [Card]
        let failureCases: [Failure]
    }

    private let time: (Double) -> String = { "@\(Int($0))" }

    private func fixture() throws -> Fixture {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().appendingPathComponent("../../../src/shared/workWords.fixture.json")
            .standardized
        // A device can't read the repository; the simulator and Linux can.
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    func testStatusSentenceMatchesTheSharedFixture() throws {
        let cases = try fixture().cases
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            XCTAssertEqual(WorkWords.statusSentence(c.facts, time: time), c.sentence, c.name)
        }
    }

    func testEarlierLinesMatchTheSharedFixture() throws {
        for c in try fixture().earlierCases {
            let got = WorkWords.earlierLines(c.earlier, time: time).map { Fixture.Lines(line1: $0.line1, line2: $0.line2) }
            XCTAssertEqual(got, c.lines, c.name)
        }
    }

    func testModelLabelMatchesTheSharedFixture() throws {
        // The no-model cases are the desktop's own words; the phone's are pinned below.
        for c in try fixture().modelCases where !(c.key ?? "").isEmpty {
            XCTAssertEqual(WorkWords.modelLabel(c.key, catalogue: c.catalogue?.names ?? [:]), c.label, c.name)
        }
    }

    /// An older box still sends a task or routine with no model.
    func testNoModelReadsAsNotSet() {
        XCTAssertEqual(WorkWords.modelLabel(nil), "Model not set")
        XCTAssertEqual(WorkWords.modelLabel(""), "Model not set")
    }

    func testCardLineMatchesTheSharedFixture() throws {
        for c in try fixture().cardCases {
            XCTAssertEqual(WorkWords.cardLine(c.facts, lastActiveAt: c.lastActiveAt, time: time), c.line, c.name)
        }
    }

    func testFailureReasonMatchesTheSharedFixture() throws {
        for c in try fixture().failureCases {
            XCTAssertEqual(WorkWords.failureReason(c.endReason, durationMs: c.durationMs), c.text, c.name)
            if let lost = c.lostLogin { XCTAssertEqual(WorkWords.isLostLogin(c.endReason), lost, c.name) }
        }
    }

    // MARK: - Home's lines and order

    private func project(_ name: String, _ facts: SentenceFacts = SentenceFacts(), strip: [Int] = Array(repeating: 0, count: 24),
                         status: String = "quiet") -> WorkHome.Project {
        WorkHome.Project(slug: name.lowercased(), name: name, status: status, facts: facts, strip: strip)
    }

    private func ran(hoursAgo: Int) -> [Int] {
        (0..<24).map { $0 == 23 - hoursAgo ? 1 : 0 }
    }

    func testLedeLeavesOutZeroLines() {
        let box = WorkHome.Box(needs: 1, ready: 0, facts: SentenceFacts(running: 9, finishedSinceLook: 25, needs: 1, failedOpen: 2))
        XCTAssertEqual(HomeWords.lede(box), ["1 decision needs you", "2 tasks failed", "9 running", "25 finished since you last looked"])
        XCTAssertEqual(HomeWords.lede(WorkHome.Box(needs: 0, ready: 0, facts: SentenceFacts())), [])
    }

    func testProjectsAreOrderedNeedsFailedBlockedRunningRecentQuiet() {
        let projects = [
            project("Quiet"),
            project("Recent", strip: ran(hoursAgo: 3)),
            project("Running", SentenceFacts(running: 1)),
            project("Blocked", SentenceFacts(waits: [WorkWait(kind: "plan", provider: "Codex", count: 1)])),
            project("Failed", SentenceFacts(failedOpen: 1)),
            project("Needs", SentenceFacts(needs: 1)),
        ]
        XCTAssertEqual(HomeWords.order(projects), ["needs", "failed", "blocked", "running", "recent", "quiet"])
    }

    func testOrderWithinATier() {
        XCTAssertEqual(HomeWords.order([
            project("Alpha", SentenceFacts(running: 1)), project("Zed", SentenceFacts(running: 4)),
            project("Mid", SentenceFacts(running: 2)),
        ]), ["zed", "mid", "alpha"])
        XCTAssertEqual(HomeWords.order([
            project("Alpha", strip: ran(hoursAgo: 5)), project("Zed", strip: ran(hoursAgo: 1)),
        ]), ["zed", "alpha"])
        XCTAssertEqual(HomeWords.order([project("beta"), project("Alpha")]), ["alpha", "beta"])
        // Waiting for a free slot is the box being busy, not blocked.
        XCTAssertEqual(HomeWords.order([
            project("Slots", SentenceFacts(waits: [WorkWait(kind: "slots", count: 2)])), project("Status", status: "blocked"),
        ]), ["status", "slots"])
    }

    func testLiveUpdateKeepsTheOrderAndAppendsNewProjects() {
        let now = [project("New", SentenceFacts(needs: 3)), project("B"), project("A")]
        XCTAssertEqual(HomeWords.apply(now, order: ["a", "b"]).map(\.slug), ["a", "b", "new"])
    }

    func testLastActiveIsTheEndOfTheLastBusyHourAndNeverLaterThanNow() {
        let hour = 3_600_000.0
        let now = 500_000 * hour + 1_800_000
        let hourStart = 500_000 * hour
        XCTAssertEqual(HomeWords.lastActive(strip: ran(hoursAgo: 0), now: now), now)
        XCTAssertEqual(HomeWords.lastActive(strip: ran(hoursAgo: 1), now: now), hourStart)
        XCTAssertEqual(HomeWords.lastActive(strip: ran(hoursAgo: 23), now: now), hourStart - 22 * hour)
        XCTAssertNil(HomeWords.lastActive(strip: Array(repeating: 0, count: 24), now: now))
    }

    func testDecodesWorkHomeFromAnOlderBoxWithoutTheNewFacts() throws {
        let json = """
        {"version":1,"box":{"needs":0,"ready":0,"facts":{"running":2,"waits":[]}},
         "projects":[{"slug":"atlas","name":"Atlas","status":"on-track","facts":{"running":2},"strip":[0,1]}]}
        """
        let home = try JSONDecoder().decode(WorkHome.self, from: Data(json.utf8))
        XCTAssertEqual(home.projects.first?.facts.running, 2)
        XCTAssertEqual(home.projects.first?.facts.launchable, 0)
    }
}
