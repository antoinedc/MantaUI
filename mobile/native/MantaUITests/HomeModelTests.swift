import XCTest
@testable import MantaUI

@MainActor
final class HomeModelTests: XCTestCase {
    private let box = FakeAnswerBox()
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("hm-\(UUID().uuidString)")

    private func model(scope: String? = nil) -> HomeModel {
        HomeModel(scope: scope, sender: box.sender(VoiceOutbox(root: root)),
                  now: { Date(timeIntervalSince1970: 1_000_000) })
    }

    private func question(_ id: String, askedAt: Double, project: String = "atlas") -> TaskQuestionView {
        askedQuestion(id, project: project, askedAt: askedAt)
    }

    private func reply(_ d: Decision) throws -> DecisionReply {
        try XCTUnwrap(DecisionReply.of(d, value: "Yes", isChoice: true))
    }

    func testOneQuestionIsOpenAndAnsweringOpensTheNext() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1), question("b", askedAt: 2)])
        let model = model()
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
        let model = model()
        await model.load()
        await model.answer(model.decisions[0], reply: try reply(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .failed("Couldn’t send: The task is gone. Your choice is kept."))
        XCTAssertEqual(VoiceOutbox(root: root).recordings.map { $0.answer?.stage }, [.failed("The task is gone.")])
    }

    func testASpokenAnswerTheBoxWantsTappedAsksForTheTap() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        box.reply = ["ok": .bool(false), "code": .string("CONFIRM_REQUIRED")]
        let model = model()
        await model.load()
        await model.answer(model.decisions[0], reply: try reply(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .confirm(words: "Yes"))
        model.unconfirm(model.decisions[0])
        XCTAssertNil(model.states["question:a"])
    }

    func testAnAnswerWithNoBoxWaitsAndSendsWhenItIsBack() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        let model = model()
        await model.load()
        box.sendError = MantaError.transport("offline")
        await model.answer(model.decisions[0], reply: try reply(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .waiting(AnswerWords.waits("Yes")))
        XCTAssertEqual(VoiceOutbox(root: root).recordings.map { $0.answer?.stage }, [.waiting])
        XCTAssertTrue(model.offline)
        box.sendError = nil
        await model.load()
        XCTAssertEqual(box.sent.count, 2)
        XCTAssertTrue(VoiceOutbox(root: root).recordings.isEmpty)
        XCTAssertFalse(model.offline)
    }

    func testOfflineKeepsWhatWasShown() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        let model = model()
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
        let model = model()
        await model.load()
        XCTAssertEqual(model.error, "work reads are off")
        XCTAssertFalse(model.offline)
        XCTAssertFalse(model.hasNeeds)
    }

    func testAProjectsPageShowsItsOwnQuestions() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1), question("h", askedAt: 2, project: "harbor")])
        box.project = WorkProject(project: "harbor", facts: SentenceFacts(), earlier: nil, now: [])
        let model = model(scope: "harbor")
        await model.load()
        XCTAssertEqual(model.decisions.map(\.key), ["question:h"])
        XCTAssertEqual(model.project?.project, "harbor")
    }

    func testDismissSaysWhatItDid() async throws {
        box.needs = NeedsYouRead(questions: [question("a", askedAt: 1)])
        let model = model()
        await model.load()
        await model.dismiss(model.decisions[0])
        XCTAssertEqual(model.states["question:a"],
                       .settled(Settled(lead: "Dismissed.", rest: "The question from Dev closes.")))
    }
}
