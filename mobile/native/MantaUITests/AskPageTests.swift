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

    private func heldWait(_ id: String) -> ItemWaitView {
        ItemWaitView(itemId: id, number: 1, project: "harbor", title: "Item", reason: "question", text: "Which?",
                     since: 5, waitId: id, holdSeq: 3, next: ItemWaitView.Next(kind: "resume"))
    }

    /// A page with one card question and two questions held on work items.
    private func heldPage() async -> HomeModel {
        let model = await page(["mine"])
        box.needs.itemWaits = [heldWait("itm_line"), heldWait("itm_loose")]
        box.needs.chatPermissions = [ChatPermissionView(id: "per_1", sessionId: "ses_1", project: "harbor", chatTitle: "Chat",
                                                        permission: "bash", target: "ls", askedAt: 1)]
        await model.load()
        return model
    }

    private var heldLine: AskLine {
        var line = line("a", question: "itm_line")
        line.question?.held = true
        line.held = ["itm_line"]
        return line
    }

    func testTheProjectPageHidesAHeldCardOfALineAndKeepsAnother() async {
        let model = await heldPage()
        model.hideLineQuestions(AskPage.questions([heldLine]))
        XCTAssertEqual(Set(model.shownDecisions.map(\.key)), ["question:mine", "wait:itm_loose:3"])
    }

    func testASideChatShowsItsOwnCardsAndTheMainChatNoHeldOne() {
        var both = line("b", question: "mine")
        both.held = ["itm_line"]
        XCTAssertEqual(AskPage.lineCards(both), ["mine", "itm_line"])
        XCTAssertEqual(AskPage.lineCards(heldLine), ["itm_line"])
        XCTAssertEqual(AskPage.mainCards([both, heldLine, line("c")]), ["mine"])
    }

    func testAConversationDrawsOnlyItsCardsAndNoOtherRows() async {
        let model = await heldPage()
        XCTAssertEqual(model.shownOthers.count, 1)
        model.showCards(["itm_line"])
        XCTAssertEqual(model.shownDecisions.map(\.key), ["wait:itm_line:3"])
        XCTAssertEqual(model.expanded, "wait:itm_line:3")
        XCTAssertTrue(model.shownOthers.isEmpty)
    }

    func testAnAnswerInAConversationSettlesTheOneQuestionEverywhere() async throws {
        let home = await page(["mine"])
        let chat = HomeModel(scope: "harbor", sender: box.sender(VoiceOutbox(root: root)),
                             now: { Date(timeIntervalSince1970: 1_000_000) })
        chat.showCards(["mine"])
        await chat.load()
        let card = try XCTUnwrap(chat.shownDecisions.first)
        let reply = try XCTUnwrap(DecisionReply.of(card, value: "Yes", isChoice: true))
        // The box no longer lists it once it has the answer.
        box.onSend = { [box] in box.needs = NeedsYouRead() }
        await chat.answer(card, reply: reply, shown: "Yes")
        // The list stops naming it: its done row stays for the visit.
        chat.showCards([])
        XCTAssertEqual(chat.shownDecisions.map(\.key), ["question:mine"])
        XCTAssertTrue(chat.states["question:mine"]?.isDone == true)
        await home.appeared()
        XCTAssertTrue(home.decisions.isEmpty)
        XCTAssertEqual(box.sent.count, 1)
    }

    func testAQuestionAnsweredElsewhereLeavesTheConversation() async {
        let model = await page(["mine"])
        model.showCards(["mine"])
        box.needs = NeedsYouRead()
        await model.load()
        XCTAssertFalse(model.hasNeeds)
    }

    // MARK: - Inside the transcript

    private func message(_ id: String, _ role: String, extra: String = "", job: String? = nil) throws -> OpencodeMessage {
        let part = job.map {
            #"{"type":"tool","id":"\#(id)-t","messageID":"\#(id)","tool":"delegate","state":{"metadata":{"jobId":"\#($0)"}}}"#
        } ?? #"{"type":"text","id":"\#(id)-p","messageID":"\#(id)","text":"Invented words"}"#
        let json = #"{"info":{"id":"\#(id)","sessionID":"s","role":"\#(role)"\#(extra)},"parts":[\#(part)]}"#
        return try JSONDecoder().decode(OpencodeMessage.self, from: Data(json.utf8))
    }

    private let mail = AskLine(id: "ask_mail", title: "Email", state: .done)

    func testTheMainChatLinksSitUnderTheLastRowOfTheReplyAndTheFinish() throws {
        let messages = [
            try message("u1", "user"), try message("a1", "assistant"),
            try message("done", "assistant", extra: #","background":true,"askDone":{"ask":"ask_mail","title":"Email"}"#),
        ]
        let asks = TranscriptAsks(line: nil, lines: [mail], filed: [
            AskFiled(messageId: "u1", ask: "ask_mail", how: "opened"),
            AskFiled(messageId: "u1", ask: "ask_gone", how: "added"),
        ])
        let placed = AskPage.placement(messages: messages, owners: ["u1", "a1", "a1", "done"], asks: asks)
        XCTAssertEqual(placed.links, [
            2: [.line(ask: "ask_mail", prefix: "Following", title: "Email", state: .done, dropped: false)],
            3: [.line(ask: "ask_mail", prefix: nil, title: "Email", state: .done, dropped: false)],
        ])
        XCTAssertTrue(placed.steps.isEmpty && placed.atEnd.isEmpty)
    }

    func testALineShowsTheWayBackAndItsStepsButNoMainChatLinks() throws {
        let messages = [
            try message("u1", "user", extra: #","askFrom":{"sessionId":"main","messageId":"m1"}"#),
            try message("u2", "user", extra: #","askManta":{"ask":"ask_mail"},"askFrom":{"sessionId":"main","messageId":"m2"}"#),
            try message("a1", "assistant", job: "job_1"),
        ]
        var line = mail
        line.runs = [AskRun(id: "job_1", line: "Tried it", state: "done"),
                     AskRun(id: "job_old", line: "Started before what is loaded", state: "done")]
        let asks = TranscriptAsks(line: line, lines: [line],
                                  filed: [AskFiled(messageId: "u1", ask: "ask_mail", how: "opened")])
        let placed = AskPage.placement(messages: messages, owners: ["u1", "u2", "a1"], asks: asks)
        XCTAssertEqual(placed.links, [0: [.show(sessionId: "main", messageId: "m1")]])
        XCTAssertEqual(placed.steps, [2: [line.runs[0]]])
        XCTAssertEqual(placed.atEnd, [line.runs[1]])
    }
}
