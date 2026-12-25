import XCTest
@testable import MantaUI

@MainActor
final class HomeModelTests: XCTestCase {
    /// What the fake box does next.
    private final class Box: @unchecked Sendable {
        var needs = NeedsYouRead()
        var reply: [String: JSONValue]? = ["ok": .bool(true), "state": .string("open")]
        var sendError: Error?
        var readError: Error?
        var sent: [DecisionReply] = []
        var home = WorkHome(box: .init(needs: 0, ready: 0, facts: SentenceFacts()), projects: [])
    }

    private let box = Box()
    private let suite = "HomeModelTests"

    private func queue() throws -> AnswerQueue {
        AnswerQueue(defaults: try XCTUnwrap(UserDefaults(suiteName: suite)))
    }

    override func setUp() {
        UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite)
    }

    private func model(scope: String? = nil) throws -> HomeModel {
        let box = box
        let api = HomeAPI(
            home: { if let e = box.readError { throw e }; return box.home },
            project: { slug in WorkProject(project: slug, facts: SentenceFacts(), earlier: nil, now: []) },
            needs: { if let e = box.readError { throw e }; return box.needs },
            ready: { _ in [] },
            send: { reply in
                box.sent.append(reply)
                if let e = box.sendError { throw e }
                return box.reply
            },
            dismiss: { _ in box.reply },
            looked: { _, _ in })
        return HomeModel(scope: scope, api: api, queue: try queue(), boxId: { "box1" },
                         now: { Date(timeIntervalSince1970: 1_000_000) })
    }

    private func question(_ id: String, askedAt: Double, project: String = "atlas") -> TaskQuestionView {
        TaskQuestionView(id: id, project: project, agentName: "Dev", taskName: nil,
                         questions: [.init(question: "Go?", options: [.init(label: "Yes", description: nil)], multiple: false)],
                         state: "open", askedAt: askedAt, act: nil)
    }

    private func reply(_ d: Decision) throws -> DecisionReply {
        try XCTUnwrap(DecisionReply.of(d, value: "Yes", isChoice: true))
    }

    func testOneQuestionIsOpenAndAnsweringOpensTheNext() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1), question("b", askedAt: 2)])
        let model = try model()
        await model.load()
        XCTAssertEqual(model.expanded, "question:a")
        model.open("question:b")
        XCTAssertEqual(model.expanded, "question:b")
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        await model.answer(model.decisions[1], reply: try reply(model.decisions[1]), shown: "Yes")
        XCTAssertEqual(model.expanded, "question:a")
        // The answered one stays as its done row after the box stops listing it.
        XCTAssertEqual(model.decisions.map(\.key), ["question:a", "question:b"])
        XCTAssertEqual(model.states["question:b"],
                       .settled(Settled(lead: "Answer sent · “Yes”.", rest: "Dev gets your answer and carries on.")))
        XCTAssertFalse(model.allAnswered)
    }

    func testARefusedAnswerKeepsTheCardAndSaysWhy() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        box.reply = ["ok": .bool(false), "error": .string("The task is gone.")]
        let model = try model()
        await model.load()
        await model.answer(model.decisions[0], reply: try reply(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .failed("Couldn’t send: The task is gone. Your choice is kept."))
        XCTAssertTrue(try queue().all.isEmpty)
    }

    func testASpokenAnswerTheBoxWantsTappedAsksForTheTap() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        box.reply = ["ok": .bool(false), "code": .string("CONFIRM_REQUIRED")]
        let model = try model()
        await model.load()
        await model.answer(model.decisions[0], reply: try reply(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .confirm(words: "Yes"))
        model.unconfirm("question:a")
        XCTAssertNil(model.states["question:a"])
    }

    func testAnAnswerWithNoBoxWaitsAndSendsWhenItIsBack() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        let model = try model()
        await model.load()
        box.sendError = MantaError.transport("offline")
        await model.answer(model.decisions[0], reply: try reply(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .waiting(AnswerWords.waits("Yes")))
        XCTAssertEqual(try queue().all.map(\.key), ["question:a"])
        XCTAssertTrue(model.offline)
        box.sendError = nil
        await model.load()
        XCTAssertEqual(box.sent.count, 2)
        XCTAssertTrue(try queue().all.isEmpty)
        XCTAssertFalse(model.offline)
    }

    func testOfflineKeepsWhatWasShown() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        let model = try model()
        XCTAssertTrue(model.isLoading)
        await model.load()
        box.readError = MantaError.transport("offline")
        await model.load()
        XCTAssertTrue(model.offline)
        XCTAssertEqual(model.decisions.count, 1)
        XCTAssertNotNil(model.loadedAt)
    }

    func testARefusedReadSaysWhy() async throws {
        box.readError = MantaError.server("work reads are off")
        let model = try model()
        await model.load()
        XCTAssertEqual(model.error, "work reads are off")
        XCTAssertFalse(model.offline)
        XCTAssertFalse(model.hasNeeds)
    }

    func testAProjectsPageShowsItsOwnQuestions() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1), question("h", askedAt: 2, project: "harbor")])
        let model = try model(scope: "harbor")
        await model.load()
        XCTAssertEqual(model.decisions.map(\.key), ["question:h"])
        XCTAssertEqual(model.project?.project, "harbor")
    }

    func testDismissSaysWhatItDid() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        let model = try model()
        await model.load()
        await model.dismiss(model.decisions[0])
        XCTAssertEqual(model.states["question:a"],
                       .settled(Settled(lead: "Dismissed.", rest: "The question from Dev closes.")))
    }
}
