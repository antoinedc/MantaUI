import XCTest
@testable import MantaUI

/// The project page's Waiting, Next and Earlier rows and the task sheet. The
/// words run the fixture the desktop's `phoneWork.test.ts` runs.
final class TaskWordsTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Model: Decodable { let providerID: String; let id: String; let name: String }
        struct Row: Decodable {
            let logo: String; let item: String?; let number: Int?; let title: String; let sub: String?; let at: Double?
        }
        struct Task: Decodable {
            let name: String; let task: WorkItem; let pill: String; let started: String?
            let facts: [[String]]; let history: [[String?]]
        }
        let now: Double
        let catalogue: [Model]
        let next: [WorkNextRow]
        let slotCount: Int
        let slotTitle: String
        let nextRows: [Row]
        let activity: [WorkActivityRow]
        let earlierRows: [Row]
        let tasks: [Task]

        var names: [String: String] {
            Dictionary(uniqueKeysWithValues: catalogue.map { ("\($0.providerID)/\($0.id)", $0.name) })
        }
        func time(_ at: Double?) -> String { at.map { HomeWords.timeText($0, now: now) } ?? "" }
        func filled(_ text: String) -> String {
            var out = text
            while let found = out.range(of: "\\{[0-9]+\\}", options: .regularExpression) {
                out.replaceSubrange(found, with: time(Double(out[found].dropFirst().dropLast())))
            }
            return out
        }
    }

    private func fixture() throws -> Fixture {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().appendingPathComponent("../../../src/shared/phoneWork.fixture.json")
            .standardized
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    private func row(_ r: WorkRowView) -> [String] {
        [r.logo.rawValue, r.item ?? "-", r.number.map(String.init) ?? "-", r.title, r.sub ?? "-", r.time]
    }

    func testNextRowsAndTheSlotCountMatchTheDesktop() throws {
        let f = try fixture()
        XCTAssertEqual(TaskWords.next(f.next, now: f.now, catalogue: f.names).map(row), f.nextRows.map {
            [$0.logo, $0.item ?? "-", $0.number.map(String.init) ?? "-", $0.title, $0.sub ?? "-", f.time($0.at)]
        })
        let waiting = TaskWords.waiting(f.next, facts: SentenceFacts(), catalogue: f.names)
        XCTAssertEqual(waiting.count, f.slotCount)
        XCTAssertEqual(WorkWords.slotsText(waiting.count), f.slotTitle)
        XCTAssertEqual(waiting.rows.map(\.heading), ["#218 Sort the list"])
        XCTAssertEqual(waiting.rows.first?.sub, "dev · Sonnet 5.5")
    }

    /// The box sends 12 upcoming rows at most; its facts count them all.
    func testWaitingCountComesFromTheFactsWhenTheListWasCut() throws {
        let f = try fixture()
        let facts = SentenceFacts(queued: 1, waits: [WorkWait(kind: "slots", count: 6), WorkWait(kind: "plan", count: 4)])
        let waiting = TaskWords.waiting(f.next, facts: facts, catalogue: f.names)
        XCTAssertEqual(waiting.count, 7)
        XCTAssertEqual(waiting.count - waiting.rows.count, 6)
        XCTAssertEqual(TaskWords.waitingLine(4), "4 tasks, the box is busy")
        XCTAssertEqual(TaskWords.waitingLine(1), "1 task, the box is busy")
        XCTAssertEqual(TaskWords.waitingNote(4), "4 tasks. They start by themselves when the box has room.")
        XCTAssertEqual(TaskWords.waitingNote(1), "1 task. It starts by itself when the box has room.")
    }

    func testAnEmptyOrMissingNextDrawsNeitherLine() throws {
        let missing = try JSONDecoder().decode(WorkProject.self, from: Data(
            #"{"project":"atlas","facts":{"queued":3},"now":[]}"#.utf8))
        XCTAssertNil(missing.next)
        for next in [missing.next, []] {
            let facts = next == nil ? missing.facts : SentenceFacts()
            XCTAssertEqual(TaskWords.waiting(next, facts: facts, catalogue: [:]).count, 0)
            XCTAssertNil(TaskWords.nextLine(TaskWords.next(next, now: 0, catalogue: [:])))
        }
    }

    func testNextLineNamesTheFirstAndCountsTheRest() throws {
        let f = try fixture()
        let rows = TaskWords.next(f.next, now: f.now, catalogue: f.names)
        XCTAssertEqual(TaskWords.nextLine(rows), "Write the summary, and 3 more")
        XCTAssertEqual(TaskWords.nextLine(Array(rows.prefix(1))), "Write the summary")
    }

    func testEarlierIsNewestFirstWithNoRowTwice() throws {
        let f = try fixture()
        let rows = TaskWords.earlier(f.activity + f.activity, now: f.now)
        XCTAssertEqual(rows.map { [$0.logo.rawValue, $0.title, $0.sub ?? "-", $0.time] },
                       f.earlierRows.map { [$0.logo, $0.title, $0.sub ?? "-", f.time($0.at)] })
    }

    func testRecoveryGreysAFailureAndLeavesItOutOfTheLine() throws {
        let f = try fixture()
        XCTAssertEqual(TaskWords.earlier(f.activity, now: f.now, recovery: true)[2].logo, .queued)
        let earlier = WorkEarlier(since: 0, counts: .init(shipped: 1, failed: 2),
                                  names: .init(kind: "failed", items: [.init(number: 1, title: "A")], more: 0), total: 3)
        let lines = WorkWords.earlierLines(earlier, time: { _ in "08:10" }, recovery: true)
        XCTAssertEqual(lines?.line1, "Since 08:10 · 1 shipped")
        XCTAssertNil(lines?.line2)
    }

    func testRanges() {
        let day = 86_400_000.0
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let now = 100 * day + 3_600_000
        XCTAssertEqual(TaskWords.rangeStart(.look, since: 5, now: now), 5)
        XCTAssertEqual(TaskWords.rangeStart(.look, since: nil, now: now), now - day)
        XCTAssertEqual(TaskWords.rangeStart(.today, since: 5, now: now, calendar: utc), 100 * day)
        XCTAssertEqual(TaskWords.rangeStart(.week, since: 5, now: now), now - 7 * day)
        XCTAssertEqual(TaskWords.rangeLabel(.look, lastLookedAt: 1, since: 2, time: { "@\(Int($0))" }),
                       "Since you last looked · @2")
        XCTAssertEqual(TaskWords.rangeLabel(.look, lastLookedAt: nil, since: 2), "Last 24 hours")
        XCTAssertEqual(TaskWords.rangeLabel(.today, lastLookedAt: 1, since: 2), "Today")
        XCTAssertEqual(TaskWords.rangeLabel(.week, lastLookedAt: 1, since: 2), "Last 7 days")
    }

    func testTheTaskSheetsWordsMatchTheDesktop() throws {
        let f = try fixture()
        XCTAssertFalse(f.tasks.isEmpty)
        for c in f.tasks {
            XCTAssertEqual(TaskWords.pill(c.task).label, c.pill, c.name)
            XCTAssertEqual(TaskWords.startedLine(c.task, now: f.now), c.started.map(f.filled), c.name)
            XCTAssertEqual(TaskWords.facts(c.task, now: f.now, catalogue: f.names)
                .map { [$0.label, $0.value] + [$0.note].compactMap { $0 } },
                           c.facts.map { $0.map(f.filled) }, c.name)
            XCTAssertEqual(TaskWords.history(c.task, now: f.now, catalogue: f.names)
                .map { [$0.logo.rawValue, $0.title, $0.sub] }, c.history, c.name)
        }
    }

    /// An older box marks a run its router picked; the phone shows only the model.
    func testAnOlderBoxsAutoMarkIsNotShown() throws {
        let task = try JSONDecoder().decode(WorkItem.self, from: Data(#"""
        {"item":{"id":"itm_1","number":1,"title":"A"},"header":{"pill":"running"},
         "now":{"agentName":"Dev","model":"anthropic/sonnet","auto":true,"startedAt":0},
         "history":[{"at":0,"kind":"run-started","agentName":"Dev","model":"anthropic/sonnet","auto":true}],"runs":[]}
        """#.utf8))
        let names = ["anthropic/sonnet": "Sonnet 5.5"]
        XCTAssertEqual(TaskWords.facts(task, now: 60_000, catalogue: names).first { $0.label == "Model" }?.value,
                       "Sonnet 5.5")
        XCTAssertEqual(TaskWords.history(task, now: 60_000, catalogue: names).map(\.sub), ["Dev · Sonnet 5.5"])
    }

    private func project(_ earlier: String) throws -> WorkProject {
        try JSONDecoder().decode(WorkProject.self, from: Data(
            "{\"project\":\"atlas\",\"facts\":{},\"now\":[],\"lastLookedAt\":999000000\(earlier)}".utf8))
    }

    func testTheEarlierLineStaysWhenNothingHappenedSinceTheLastLook() throws {
        let time: (Double) -> String = { "@\(Int($0))" }
        let now = 1_000_000_000.0
        let null = try project(#","earlier":null"#).earlierForVisit(now: now)
        XCTAssertEqual(TaskWords.earlierLine(null, time: time), "Nothing since @999000000")
        let empty = try project(#","earlier":{"since":5,"counts":{},"total":0}"#).earlierForVisit(now: now)
        XCTAssertEqual(TaskWords.earlierLine(empty, time: time), "Nothing since @5")
        let some = try project(#","earlier":{"since":5,"counts":{"shipped":1},"total":1}"#).earlierForVisit(now: now)
        XCTAssertEqual(TaskWords.earlierLine(some, time: time), "Since @5 · 1 shipped")
    }

    func testNothingSinceGoesWhenSomethingHappensDuringTheVisit() throws {
        let opened = WorkEarlier(since: 5, counts: .init(), total: 0)
        let later = try project(#","earlier":{"since":9,"counts":{"shipped":1},"total":1}"#)
        XCTAssertEqual(TaskWords.earlierLine(later.earlierDuringVisit(opened: opened), time: { "@\(Int($0))" }),
                       "Since @5 · 1 shipped")
        XCTAssertEqual(try project(#","earlier":null"#).earlierDuringVisit(opened: opened), opened)
        let told = WorkEarlier(since: 5, counts: .init(shipped: 3), total: 3)
        XCTAssertEqual(later.earlierDuringVisit(opened: told), told)
        XCTAssertNil(later.earlierDuringVisit(opened: nil))
    }

    func testNothingSinceStartsAtTheLastLookWithinTheLastWeek() throws {
        let day = 86_400_000.0
        var read = try project(#","earlier":null"#)
        let now = 100 * day
        read.lastLookedAt = nil
        XCTAssertEqual(read.earlierForVisit(now: now)?.since, 99 * day)
        read.lastLookedAt = 97 * day
        XCTAssertEqual(read.earlierForVisit(now: now)?.since, 97 * day)
        read.lastLookedAt = 70 * day
        XCTAssertEqual(read.earlierForVisit(now: now)?.since, 93 * day)
    }

    func testNoEarlierLineWhenTheBoxSendsNoEarlier() throws {
        XCTAssertNil(TaskWords.earlierLine(try project("").earlierForVisit(now: 1_000_000_000)))
    }

    func testOnlyThisProjectsHintsCount() {
        XCTAssertTrue(WorkHint(projects: ["harbor", "atlas"]).concerns("atlas"))
        XCTAssertFalse(WorkHint(projects: ["harbor"]).concerns("atlas"))
        XCTAssertTrue(WorkHint(projects: []).concerns("atlas"))
        XCTAssertTrue(WorkHint().concerns("atlas"))
    }

    /// Reads that end when the test says so.
    @MainActor
    private final class SlowBox {
        private(set) var asked: [String] = []
        private(set) var delivered: [String] = []
        private var pending: [CheckedContinuation<String, Never>] = []
        let reads = OneReadAtATime<String, String>()

        func ask(_ key: String) -> Task<Void, Never> {
            reads.ask(key, read: { key in
                await withCheckedContinuation { self.asked.append(key); self.pending.append($0) }
            }, deliver: { result in
                if case .success(let value) = result { self.delivered.append(value) }
            })
        }

        func answer(_ value: String) async {
            while pending.isEmpty { await Task.yield() }
            pending.removeFirst().resume(returning: value)
        }

        func started(_ count: Int) async {
            while asked.count < count { await Task.yield() }
        }
    }

    @MainActor
    func testOneReadRunsAtATimeWithOneFollowUp() async {
        let box = SlowBox()
        let task = box.ask("week")
        await box.started(1)
        _ = box.ask("week"); _ = box.ask("week"); _ = box.ask("week")
        for _ in 0..<10 { await Task.yield() }
        XCTAssertEqual(box.asked, ["week"], "no second read beside the first")
        await box.answer("one")
        await box.answer("two")
        await task.value
        XCTAssertEqual(box.asked, ["week", "week"])
        XCTAssertEqual(box.delivered, ["one", "two"])
    }

    @MainActor
    func testAnAnswerToWhatIsNoLongerAskedIsDropped() async {
        let box = SlowBox()
        let task = box.ask("week")
        await box.started(1)
        _ = box.ask("today")
        await box.answer("old")
        await box.answer("new")
        await task.value
        XCTAssertEqual(box.asked, ["week", "today"])
        XCTAssertEqual(box.delivered, ["new"])
    }

    private func failure(_ actions: [String], _ reason: String? = nil) -> [FailureAction] {
        TaskWords.failureActions(WorkItem.Failure(actions: actions, endReason: reason))
    }

    func testAFailedTaskOffersOnlyWhatTheBoxLists() {
        XCTAssertEqual(failure(["drop", "run-again", "resume"]), [.resume, .runAgain, .drop])
        XCTAssertEqual(failure(["drop"]), [.drop])
        XCTAssertEqual(failure(["drop", "something-new"], "OAuth token has been revoked"), [.reconnect, .drop])
        XCTAssertEqual(failure([], "OAuth token has been revoked"), [])
        XCTAssertEqual(FailureAction.runAgain.rawValue, "run-again")
    }

    func testTheSessionOfTheLiveRunIsOpenedElseTheNewest() throws {
        func task(_ runs: String) throws -> WorkItem {
            try JSONDecoder().decode(WorkItem.self, from: Data("""
            {"item":{"id":"itm_1","number":1,"title":"A"},"header":{"pill":"next"},"history":[],"runs":[\(runs)]}
            """.utf8))
        }
        let old = #"{"jobId":"a","sessionId":"s1","live":false}"#, live = #"{"jobId":"b","sessionId":"s2","live":true}"#
        XCTAssertEqual(TaskWords.sessionRun(try task("\(old),\(live)"))?.sessionId, "s2")
        XCTAssertEqual(TaskWords.sessionRun(try task(old))?.jobId, "a")
        XCTAssertNil(TaskWords.sessionRun(try task(#"{"jobId":"c","sessionId":null,"live":true}"#)))
    }

    func testARowIsSaidAsTitleStateDetailTime() {
        let row = WorkRowView(id: "a", logo: .bad, number: 7, title: "Import", sub: "Stopped making progress", time: "10:02")
        XCTAssertEqual(row.spoken, "#7 Import, Failed, Stopped making progress, 10:02")
    }
}
