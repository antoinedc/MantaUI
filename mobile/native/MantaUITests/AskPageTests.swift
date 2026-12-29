import XCTest
@testable import MantaUI

@MainActor
final class AskPageTests: XCTestCase {
    private let box = FakeAnswerBox()
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("ap-\(UUID().uuidString)")

    private func row(_ job: String?, _ title: String) -> WorkNowRow {
        WorkNowRow(jobId: job, title: title, startedAt: 1)
    }

    private func line(_ id: String, question: String? = nil, runs: [String] = []) -> AskLine {
        AskLine(id: id, state: question == nil ? .running : .needs,
                question: question.map { AskQuestion(id: $0, text: "Which?") },
                runs: runs.map { AskRun(id: $0, line: "Step", state: "running") })
    }

    private func page(_ questions: [String]) async -> HomeModel {
        box.needs = NeedsYouRead(questions: questions.enumerated().map {
            askedQuestion($0.element, project: "harbor", askedAt: Double($0.offset))
        })
        box.project = WorkProject(project: "harbor", facts: SentenceFacts(), earlier: nil, now: [])
        let model = HomeModel(scope: "harbor", sender: box.sender(VoiceOutbox(root: root)),
                              now: { Date(timeIntervalSince1970: 1_000_000) })
        await model.load()
        return model
    }

    func testTheSpinnerStaysUntilTheBoxHasAnsweredOrCannot() {
        XCTAssertTrue(AskPage.isReading(answered: false, offline: false, error: nil))
        XCTAssertFalse(AskPage.isReading(answered: true, offline: false, error: nil))
        XCTAssertFalse(AskPage.isReading(answered: false, offline: true, error: nil))
        XCTAssertFalse(AskPage.isReading(answered: false, offline: false, error: "No"))
    }

    func testNowKeepsOnlyWorkNoLineHas() {
        let now = [row("job_1", "In a line"), row("job_2", "Routine"), row(nil, "No run")]
        XCTAssertEqual(AskPage.untied(now, lines: [line("a", runs: ["job_1"])]).map(\.title), ["Routine", "No run"])
    }

    func testALinesQuestionHasNoCardAndAnotherIsOpenInstead() async {
        let model = await page(["mine", "loose"])
        XCTAssertEqual(model.expanded, "question:mine")
        model.hideLineQuestions(AskPage.questions([line("a", question: "mine"), line("b")]))
        XCTAssertEqual(model.shownDecisions.map(\.key), ["question:loose"])
        XCTAssertEqual(model.expanded, "question:loose")
        XCTAssertEqual(model.decisions.count, 2)
        await model.load()
        XCTAssertEqual(model.expanded, "question:loose")
    }

    func testOnlyALinesQuestionLeavesNothingUnderNeedsYou() async {
        let model = await page(["mine"])
        model.hideLineQuestions(["mine"])
        XCTAssertFalse(model.hasNeeds)
        XCTAssertNil(model.expanded)
    }

    func testAQuestionStaysHiddenForTheVisitAndComesBackWithoutAList() async {
        let model = await page(["mine"])
        model.hideLineQuestions(["mine"])
        // Answered in its line: the line no longer names it.
        model.hideLineQuestions([])
        XCTAssertTrue(model.shownDecisions.isEmpty)
        model.hideLineQuestions(nil)
        XCTAssertEqual(model.shownDecisions.map(\.key), ["question:mine"])
        XCTAssertEqual(model.expanded, "question:mine")
    }

    func testADoneRowCountsOnlyInFrontWithTheAppActive() {
        XCTAssertEqual(AskPage.seenNow(onScreen: ["a"], inFront: true, active: true), ["a"])
        XCTAssertEqual(AskPage.seenNow(onScreen: ["a"], inFront: false, active: true), [])
        XCTAssertEqual(AskPage.seenNow(onScreen: ["a"], inFront: true, active: false), [])
    }
}
