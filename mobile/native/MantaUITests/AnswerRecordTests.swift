import XCTest
@testable import MantaUI

// Every answer is one saved record, tied to one box and kept until that box says what became of it.

/// The box, as Home and the answer sender see it.
final class FakeAnswerBox: @unchecked Sendable {
    var needs = NeedsYouRead()
    var readError: Error?
    var reply: [String: JSONValue]? = FakeAnswerBox.answered("Yes")
    var sendError: Error?
    /// What `agents:question-get` answers.
    var read: Result<TaskQuestionRead, Error> = .success(TaskQuestionRead(question: FakeAnswerBox.delivering))
    var home = WorkHome(box: .init(needs: 0, ready: 0, facts: SentenceFacts()), projects: [])
    var project = WorkProject(project: "atlas", facts: SentenceFacts(), earlier: nil, now: [])
    var looked: [(String, Double)] = []
    /// What was sent, with the box paired as the request left.
    var sent: [DecisionReply] = []
    var received: [(box: String, id: String)] = []
    var dismissed = 0
    /// What a dismissal replies; a test sets nil for a reply with no result.
    var dismissReply: [String: JSONValue]? = ["ok": .bool(true), "state": .string("dismissed")]
    var paired = "box1"
    var onSend: (() -> Void)?
    /// Runs while the answer is on the wire.
    var duringSend: (@Sendable () async -> Void)?

    static let delivering: [String: JSONValue] = ["state": .string("open"), "delivering": .object([:])]
    static func answered(_ words: String) -> [String: JSONValue] {
        ["state": .string("answered"), "answer": .array([.array([.string(words)])])]
    }
    static func open(error: String) -> [String: JSONValue] { ["state": .string("open"), "error": .string(error)] }

    var api: HomeAPI {
        HomeAPI(
            home: { [self] in if let e = readError { throw e }; return home },
            project: { [self] _ in if let e = readError { throw e }; return project },
            needs: { [self] in if let e = readError { throw e }; return needs },
            ready: { _ in [] },
            send: { [self] reply in
                sent.append(reply)
                if case .question(let id) = reply.target { received.append((paired, id)) }
                onSend?()
                await duringSend?()
                if let e = sendError { throw e }
                return self.reply
            },
            dismiss: { [self] _ in dismissed += 1; return dismissReply },
            looked: { [self] in looked.append(($0, $1)) },
            question: { [self] _ in if let e = readError { throw e }; return try read.get() })
    }

    @MainActor
    func sender(_ outbox: VoiceOutbox, now: @escaping @MainActor () -> Date = { Date(timeIntervalSince1970: 1_000_000) }) -> AnswerSender {
        AnswerSender(
            outbox: outbox, pairedBox: { self.paired },
            connect: { id in
                guard id == self.paired else { return nil }
                return self.api.bound(to: BoxBinding(boxId: id, isPaired: { self.paired == id }))
            },
            press: PressBudget(lookAfter: [.zero, .zero, .zero, .zero]), now: now)
    }
}

func askedQuestion(_ id: String, project: String = "atlas", error: String? = nil, askedAt: Double = 1) -> TaskQuestionView {
    TaskQuestionView(id: id, project: project, agentName: "Dev", taskName: nil,
                     questions: [.init(question: "Go?", options: [.init(label: "Yes", description: nil)], multiple: false)],
                     state: "open", askedAt: askedAt, act: nil, error: error)
}

@MainActor
final class AnswerRecordTests: XCTestCase {
    private let box = FakeAnswerBox()
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("ar-\(UUID().uuidString)")
    private let sent = CardState.settled(Settled(lead: "Answer sent · “Yes”.", rest: "Dev gets your answer and carries on."))
    private let sending = CardState.accepted(NeedsCards.sending("Yes"))
    private var time = Date(timeIntervalSince1970: 1_000_000)

    /// What is on disk, as a launch reads it.
    private func disk() -> [VoiceRecording] { VoiceOutbox(root: root).recordings }

    /// The app as it is after a launch.
    private func launch(scope: String? = nil) -> (model: HomeModel, sender: AnswerSender) {
        let sender = box.sender(VoiceOutbox(root: root), now: { self.time })
        return (HomeModel(scope: scope, sender: sender, now: { self.time }), sender)
    }

    private func yes(_ d: Decision) -> DecisionReply { DecisionReply.of(d, value: "Yes", isChoice: true)! }

    private func press(_ model: HomeModel, _ key: String = "question:a") async {
        let decision = model.decisions.first { $0.key == key }!
        await model.answer(decision, reply: yes(decision), shown: "Yes")
    }

    private func reply(_ id: String) -> DecisionReply {
        DecisionReply(target: .question(id: id), answers: [["Yes"]], isChoice: true)
    }

    private func keep(_ sender: AnswerSender, _ id: String, box: String = "box1") {
        sender.keep(AnswerPlace(boxId: box, project: "atlas", key: "question:\(id)"), reply: reply(id), shown: "Yes")
        time.addTimeInterval(1)
    }

    private func take(_ outbox: VoiceOutbox, for key: String) throws -> String {
        let id = outbox.newRecordingID()
        var recording = VoiceRecording(id: id, sessionId: AnswerPlace(boxId: "box1", project: "atlas", key: key).id,
                                       state: .waiting)
        try Data("audio".utf8).write(to: outbox.segmentURL(id, "a.m4a"))
        recording.segments = ["a.m4a"]
        try outbox.save(recording)
        return id
    }

    /// The row came on screen, then the screen was left.
    private func see(_ model: HomeModel, _ key: String) {
        let decision = model.decisions.first { $0.key == key }!
        model.rowShown(key)
        model.rowHidden(decision)
    }

    /// A record kept without its card.
    private func forgetCard() {
        let outbox = VoiceOutbox(root: root)
        for recording in outbox.recordings { outbox.update(recording.id) { $0.answer?.card = nil } }
    }

    // MARK: - One box

    func testABoxSwitchDuringARetryKeepsTheOtherAnswersForTheirBox() async {
        let (_, sender) = launch()
        keep(sender, "one")
        keep(sender, "two")
        box.onSend = { self.box.paired = "box2" }
        await sender.run()
        XCTAssertEqual(box.received.map(\.box), ["box1"], "box2 gets nothing")
        XCTAssertEqual(disk().map(\.sessionId), ["answer:box1:atlas:question:two"])
        XCTAssertEqual(disk().first?.answer?.stage, .waiting)

        box.paired = "box1"
        box.onSend = nil
        await launch().sender.run()
        XCTAssertEqual(box.received.map(\.id), ["one", "two"])
        XCTAssertTrue(disk().isEmpty)
    }

    func testARemovedBoxGetsNoUploadAfterTheConversationLookup() async throws {
        let box = box
        var uploads = 0
        let counted = { @MainActor in uploads += 1 }
        for duringJoin in [false, true] {
            box.paired = "box1"
            let folder = root.appendingPathComponent("\(duringJoin)")
            let outbox = VoiceOutbox(root: folder)
            let id = outbox.newRecordingID()
            var recording = VoiceRecording(id: id, sessionId: TalkPlace(boxId: "box1", key: "atlas").id, state: .waiting)
            for name in ["a.m4a", "b.m4a"] {
                try Data("audio".utf8).write(to: outbox.segmentURL(id, name))
                recording.segments.append(name)
            }
            try outbox.save(recording)
            var transport = VoiceTransport(
                upload: { _, _ in await counted(); return "hello" }, transcribe: { _ in "hello" },
                join: { _, output in
                    try Data("joined".utf8).write(to: output)
                    if duringJoin { box.paired = "" }
                },
                send: { _ in })
            transport.conversation = { _ in
                if !duringJoin { box.paired = "" }
                return "ses_found"
            }
            let bound = transport.bound(to: BoxBinding(boxId: "box1", isPaired: { box.paired == "box1" }))
            let sender = VoiceSender(outbox: outbox, pairedBox: { "box1" }, connect: { _ in bound },
                                     voiceOver: { false }, background: { {} }, hold: {})
            await sender.flush()
            XCTAssertEqual(uploads, 0, "removed during the \(duringJoin ? "join" : "lookup")")
            let kept = try XCTUnwrap(VoiceOutbox(root: folder).recording(id))
            XCTAssertEqual(kept.state, .waiting)
            XCTAssertNil(kept.words)
        }
    }

    func testADismissalFromACardOfAnotherBoxIsNotSent() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, _) = launch()
        await model.load()
        box.paired = "box2"
        await model.dismiss(model.decisions[0])
        XCTAssertEqual(box.dismissed, 0)
        XCTAssertEqual(model.states["question:a"],
                       .failed("Couldn’t dismiss: This phone is no longer paired with your box."))
    }

    func testACardsAnswerGoesToTheBoxItWasReadFrom() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, _) = launch()
        await model.load()
        box.paired = "box2"
        await press(model)
        XCTAssertTrue(box.sent.isEmpty)
        XCTAssertEqual(disk().map(\.boxId), ["box1"])
    }

    // MARK: - Delivery

    func testAnAnswerIsSavedBeforeItLeavesAndItsCardSaysSending() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, _) = launch()
        await model.load()
        let root = root
        box.duringSend = { @MainActor [sending] in
            XCTAssertEqual(VoiceOutbox(root: root).recordings.map { $0.answer?.stage }, [.waiting])
            XCTAssertEqual(model.states["question:a"], sending)
        }
        await press(model)
        XCTAssertEqual(box.sent.count, 1)
    }

    func testAnAnswerStillBeingDeliveredNeverSaysSent() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, _) = launch()
        await model.load()
        box.reply = FakeAnswerBox.delivering
        box.needs = NeedsYouRead()
        await press(model)
        XCTAssertEqual(model.states["question:a"], sending)
        XCTAssertEqual(disk().count, 1)

        var continuing = FakeAnswerBox.answered("Yes")
        continuing["delivery"] = .string("continue-pending")
        box.read = .success(TaskQuestionRead(question: continuing))
        await model.load()
        XCTAssertEqual(model.states["question:a"], sending)
        XCTAssertEqual(disk().count, 1)

        box.read = .success(TaskQuestionRead(question: FakeAnswerBox.answered("Yes")))
        await model.load()
        XCTAssertEqual(model.states["question:a"], sent)
        XCTAssertTrue(disk().isEmpty)
        XCTAssertEqual(box.sent.count, 1)
    }

    func testAnAnswerAnotherDeviceReplacedSaysItWasSettled() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, _) = launch()
        await model.load()
        box.reply = FakeAnswerBox.delivering
        box.read = .success(TaskQuestionRead(question: FakeAnswerBox.answered("No")))
        await press(model)
        XCTAssertEqual(model.states["question:a"], .settled(NeedsCards.settled("It was already answered")))
        see(model, "question:a")
        XCTAssertTrue(disk().isEmpty)
    }

    func testAFailedAnswerSurvivesARelaunchAfterItWasSeen() async throws {
        let why = "The task is gone."
        let failed = CardState.failed("Couldn’t send: The task is gone. Your choice is kept.")
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (first, _) = launch()
        await first.load()
        box.reply = FakeAnswerBox.delivering
        box.read = .success(TaskQuestionRead(question: FakeAnswerBox.open(error: why)))
        await press(first)
        XCTAssertEqual(first.states["question:a"], failed)
        XCTAssertEqual(first.expanded, "question:a")

        for _ in 1...2 {
            let (again, _) = launch()
            await again.appeared()
            XCTAssertEqual(again.states["question:a"], failed)
            XCTAssertEqual(again.kept("question:a")?.shown, "Yes")
            XCTAssertEqual(again.expanded, "question:a")
        }
        XCTAssertEqual(box.sent.count, 1, "a failed answer never sends itself again")
    }

    func testAWaitingSpokenAnswerThatNowNeedsATapSurvivesARelaunch() async throws {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (first, sender) = launch()
        await first.load()
        let take = try take(sender.outbox, for: "question:a")
        box.sendError = MantaError.transport("offline")
        var spoken = yes(first.decisions[0])
        spoken.spoken = true
        await first.answer(first.decisions[0], reply: spoken, shown: "Yes", take: take)

        box.sendError = nil
        box.reply = ["ok": .bool(false), "code": .string("CONFIRM_REQUIRED")]
        for _ in 1...2 {
            let (again, _) = launch()
            await again.appeared()
            XCTAssertEqual(again.states["question:a"], .confirm(words: "Yes"))
        }
        XCTAssertEqual(box.sent.count, 2)
        XCTAssertEqual(disk().map(\.id), [take])
        XCTAssertEqual(disk().first?.segments, ["a.m4a"])

        // "Not yet": nothing is sent, and the words are back on the talk bar.
        let (last, _) = launch()
        await last.appeared()
        last.unconfirm(last.decisions[0])
        XCTAssertNil(last.states["question:a"])
        XCTAssertNil(disk().first?.answer)
        XCTAssertEqual(disk().first?.words, "Yes")
        XCTAssertEqual(TalkRecordings.shown(disk(), boxId: "box1", key: "manta", scope: nil, answers: true,
                                            handled: { _ in false }).map(\.id), [take])
    }

    func testTwentyOneOfflineAnswersAllArrive() async {
        let (_, sender) = launch()
        // More than twenty for one box, and one for another.
        for n in 1...22 { keep(sender, "q\(n)", box: n <= 21 ? "box1" : "box2") }
        box.sendError = MantaError.transport("offline")
        await sender.run()
        XCTAssertEqual(box.sent.count, 1, "stops when the box can't be reached")
        XCTAssertEqual(disk().count, 22)

        box.sendError = nil
        box.sent = []
        box.received = []
        await launch().sender.run()
        box.paired = "box2"
        await launch().sender.run()
        XCTAssertEqual(box.received.map(\.box), Array(repeating: "box1", count: 21) + ["box2"])
        XCTAssertEqual(box.received.map(\.id), (1...22).map { "q\($0)" })
        XCTAssertTrue(disk().isEmpty)
    }

    func testARoundLooksAgainAfterAnAcknowledgement() async {
        let (_, sender) = launch()
        keep(sender, "a")
        box.reply = FakeAnswerBox.delivering
        box.read = .success(TaskQuestionRead(question: FakeAnswerBox.answered("Yes")))
        await sender.run()
        for look in sender.looking { await look.value }
        XCTAssertTrue(disk().isEmpty)
    }

    func testOnlyARefusalTheBoxWordedFailsAnAnswer() async {
        let cases: [(Error, Bool)] = [
            (MantaError.authRequired, false),
            (MantaError.transport("offline"), false),
            (MantaError.server("box upgrading"), false),
            (CocoaError(.propertyListReadCorrupt), false),
            (MantaError.server("That question was dismissed."), true),
        ]
        for (n, (error, fails)) in cases.enumerated() {
            let (_, sender) = launch()
            keep(sender, "q\(n)")
            box.sendError = error
            await sender.run()
            XCTAssertEqual(disk().first?.answer?.stage,
                           fails ? .failed("That question was dismissed.") : .waiting, "\(error)")
            sender.remove(sender.outbox.recordings[0].id)
        }
    }

    // MARK: - What the box says of an acknowledged answer

    private func acknowledged() async -> HomeModel {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, _) = launch()
        await model.load()
        box.reply = FakeAnswerBox.delivering
        box.needs = NeedsYouRead()
        await press(model)
        return model
    }

    func testAForgottenQuestionGoesQuietly() async {
        let model = await acknowledged()
        box.read = .success(TaskQuestionRead(question: nil))
        await model.load()
        XCTAssertTrue(model.decisions.isEmpty)
        XCTAssertNil(model.queueError)
        XCTAssertTrue(disk().isEmpty)
    }

    func testAClosedQuestionSaysWhyOnItsCardAndGoes() async {
        let model = await acknowledged()
        box.read = .success(TaskQuestionRead(question: ["state": .string("lapsed")], closed: "Its task no longer exists"))
        await model.load()
        XCTAssertEqual(model.states["question:a"], .settled(NeedsCards.settled("Its task no longer exists")))
        XCTAssertNil(model.queueError)
        XCTAssertEqual(disk().count, 1, "not on screen yet")
        see(model, "question:a")
        XCTAssertTrue(disk().isEmpty)
        XCTAssertEqual(model.states["question:a"], .settled(NeedsCards.settled("Its task no longer exists")))
    }

    /// No card to say it on: the line, kept until the screen is opened again.
    func testAFailureWithNoCardIsSaidOnceAndThenDeleted() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (first, _) = launch()
        await first.load()
        box.reply = FakeAnswerBox.delivering
        await press(first)

        // Answered on a phone that was then closed: its next launch has a record with no card to draw.
        box.needs = NeedsYouRead()
        first.lineHidden()
        forgetCard()
        let line = "Couldn’t send “Yes”: That question was dismissed."
        box.read = .success(TaskQuestionRead(question: ["state": .string("dismissed")], closed: "That question was dismissed."))
        let (again, _) = launch()
        await again.appeared()
        XCTAssertEqual(again.queueError, line)
        again.lineShown()
        await again.load()
        XCTAssertEqual(again.queueError, line, "still the same visit")
        XCTAssertEqual(disk().count, 1)

        again.lineHidden()
        // Out of reach: nothing is deleted on a screen that couldn't check.
        box.readError = MantaError.transport("offline")
        await again.appeared()
        XCTAssertEqual(disk().count, 1)
        box.readError = nil
        await again.appeared()
        XCTAssertNil(again.queueError)
        XCTAssertTrue(disk().isEmpty)
    }

    func testAProjectsPageKeepsAFailureWhoseQuestionIsStillAsked() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a", project: "harbor")])
        let (home, _) = launch()
        await home.load()
        box.reply = ["ok": .bool(false), "error": .string("No.")]
        await press(home)
        // Atlas's page doesn't hold harbor's card, and has nothing to say about it.
        let (atlas, _) = launch(scope: "atlas")
        await atlas.appeared()
        XCTAssertNil(atlas.queueError)
        await atlas.appeared()
        XCTAssertEqual(disk().count, 1)
    }

    func testAnOlderBoxNeverSaysSentWithoutProof() async {
        box.read = .failure(MantaError.server("unknown rpc channel: agents:question-get"))
        let model = await acknowledged()
        XCTAssertEqual(model.states["question:a"], sending)
        XCTAssertEqual(disk().count, 1)

        box.needs = NeedsYouRead(questions: [askedQuestion("a", error: "The task is gone.")])
        await model.load()
        XCTAssertEqual(model.states["question:a"], .failed("Couldn’t send: The task is gone. Your choice is kept."))

        // Off the list for eight days after the acknowledgement: forgotten, never called sent.
        box.reply = FakeAnswerBox.delivering
        box.needs = NeedsYouRead()
        await press(model)
        time.addTimeInterval(AnswerSender.forgetAfter - 60)
        await model.load()
        XCTAssertEqual(model.states["question:a"], sending)
        XCTAssertEqual(disk().count, 1)
        time.addTimeInterval(120)
        await model.load()
        XCTAssertNil(model.states["question:a"])
        XCTAssertTrue(disk().isEmpty)
    }

    func testAReadThatDoesNotSayIsNotAForgottenQuestion() throws {
        func read(_ json: String) throws -> TaskQuestionRead {
            try JSONDecoder().decode(TaskQuestionRead.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try read(#"{"question":null,"closed":null}"#), TaskQuestionRead(question: nil))
        XCTAssertThrowsError(try read("{}"))
    }

    func testATrackersAnswerIsDeliveredOnlyWhenTheBoxSaysItStoredIt() {
        let hold = DecisionReply(target: .wait(waitId: "itm_1", holdSeq: 4), answers: [["Drop it"]], isChoice: true)
        XCTAssertEqual(AnswerOutcome.of(reply: ["ok": .bool(true)], to: hold), .delivered)
        XCTAssertNil(AnswerOutcome.of(reply: [:], to: hold))
        XCTAssertNil(AnswerOutcome.of(reply: nil, to: hold))
        XCTAssertEqual(AnswerOutcome.of(reply: ["ok": .bool(false), "code": .string("STALE"), "error": .string("It moved on")],
                                        to: hold), .closed("It moved on"))
    }

    // MARK: - One answer per question

    func testSavedAnswersSurviveAndArePerBoxAndQuestion() {
        let (_, sender) = launch()
        let place = AnswerPlace(boxId: "box1", project: "atlas", key: "question:a")
        sender.keep(place, reply: reply("a"), shown: "a")
        sender.keep(place, reply: reply("a"), shown: "b")
        sender.keep(AnswerPlace(boxId: "box2", project: "atlas", key: "question:a"), reply: reply("a"), shown: "c")
        XCTAssertEqual(Set(disk().compactMap { $0.answer?.shown }), ["b", "c"])
        XCTAssertEqual(disk().count, 2)
        XCTAssertTrue(TalkRecordings.shown(disk(), boxId: "box1", key: "manta", scope: nil, answers: true,
                                           handled: { _ in false }).isEmpty, "its card shows it")
    }

    func testDismissingAQuestionDropsItsAnswerAndItsTakes() async throws {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, sender) = launch()
        await model.load()
        box.sendError = MantaError.transport("offline")
        await press(model)
        _ = try take(sender.outbox, for: "question:a")
        box.sendError = nil
        box.reply = ["ok": .bool(true)]
        await model.dismiss(model.decisions[0])
        XCTAssertTrue(disk().isEmpty)
    }

    func testASpokenAnswerAwaitingItsTapForAQuestionThatIsGoneReturnsToTheTalkBar() async throws {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, sender) = launch()
        await model.load()
        let take = try take(sender.outbox, for: "question:a")
        model.holdForTap(model.decisions[0], reply: yes(model.decisions[0]), words: "Yes", take: take)
        box.needs = NeedsYouRead()
        await model.load()
        XCTAssertNil(disk().first?.answer)
        XCTAssertEqual(disk().first?.words, "Yes")
        XCTAssertTrue(box.sent.isEmpty)
    }

    // MARK: - Another screen

    func testEveryScreenDrawsTheSameAnswer() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let sender = box.sender(VoiceOutbox(root: root))
        let home = HomeModel(sender: sender, now: { self.time })
        let page = HomeModel(scope: "atlas", sender: sender, now: { self.time })
        await home.load()
        await page.load()
        box.sendError = MantaError.transport("offline")
        await press(page)
        XCTAssertEqual(home.states["question:a"], .waiting(AnswerWords.waits("Yes")))
        box.sendError = nil
        box.needs = NeedsYouRead()
        await home.load()
        XCTAssertEqual(home.states["question:a"], sent)
        XCTAssertEqual(page.states["question:a"], sent)
        XCTAssertEqual(box.sent.count, 2)
    }

    // MARK: - A reused window number

    func testAReusedWindowNumberKeepsTheProjectsOwnSessions() {
        func window(_ index: Int, _ path: String) -> MantaWindow {
            MantaWindow(index: index, name: "w\(index)", active: false, paneCurrentPath: path, opencodeSessionId: "ses_\(index)")
        }
        func project(_ windows: [MantaWindow]) -> MantaProject {
            MantaProject(tmuxSession: "manta-agents", defaultCwd: "/home", windows: windows, attached: false)
        }
        let opened = [window(0, "/code/atlas"), window(1, "/code/atlas")]
        let folder = ProjectSessions.folder(projects: [project(opened)], tmuxSession: "manta-agents", windowIndex: 0)
        XCTAssertEqual(folder, "/code/atlas")
        XCTAssertNil(ProjectSessions.folder(projects: [project(opened)], tmuxSession: "manta-agents", windowIndex: 9))
        // Window 0 closed and another project's chat took its number.
        let windows = [window(0, "/code/beacon"), window(1, "/code/atlas")]
        let rows = [SessionProjectRows(name: "manta-agents", rows: windows.map { .window($0) })]
        let shown = ProjectSessions.rows(rows, projects: [project(windows)], tmuxSession: "manta-agents", folder: folder!)
        XCTAssertEqual(shown.first?.rows.map(\.id), ["w1"])
    }

    // MARK: - A stale alert

    func testAStaleAlertForAnAnsweredQuestionOpensItsConversation() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (model, _) = launch()
        await model.load()
        box.needs = NeedsYouRead()
        await press(model)
        let landing = await AlertLanding.of(
            .decision("question:a", sessionId: "ses_1"), now: 10,
            // What the router asks (SessionListView.open).
            hasDecision: { key in
                await model.load()
                return model.canOpen(key)
            },
            artifact: { _ in throw MantaError.server("unused") },
            projectOfItem: { _ in nil })
        XCTAssertEqual(landing, .session("ses_1"))
        XCTAssertEqual(model.decisions.map(\.key), ["question:a"], "its done row is still on screen")
    }
}

// The owner review's blockers (docs/reviews/2026-12-25-owner-review-iphone-answers-one-record.md).
@MainActor
final class OwnerReviewTests: XCTestCase {
    private let box = FakeAnswerBox()
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("or-\(UUID().uuidString)")
    private let sending = CardState.accepted(NeedsCards.sending("Yes"))

    private func model(scope: String? = nil) -> HomeModel {
        HomeModel(scope: scope, sender: box.sender(VoiceOutbox(root: root)))
    }

    private func disk() -> [VoiceRecording] { VoiceOutbox(root: root).recordings }
    private func stages() -> [OutgoingAnswer.Stage?] { disk().map { $0.answer?.stage } }

    private func yes(_ d: Decision) -> DecisionReply { DecisionReply.of(d, value: "Yes", isChoice: true)! }

    private func push(_ model: HomeModel, _ card: Decision) async {
        await model.answer(card, reply: yes(card), shown: "Yes")
    }

    private func asked() async -> (HomeModel, Decision) {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let home = model()
        await home.load()
        return (home, home.decisions[0])
    }

    // MARK: - Another box

    func testOwnerLateCardActionAfterReadingNewBoxDoesNotCrossBoxes() async {
        let (home, boxACard) = await asked()
        box.paired = "box2"
        box.needs = NeedsYouRead(questions: [askedQuestion("b")])
        await home.load()
        await push(home, boxACard)
        XCTAssertTrue(box.received.isEmpty, "an action captured from A must never send to B")
    }

    func testALateDismissalOrSpokenAnswerOfAnotherBoxSendsNothing() async {
        let (home, boxACard) = await asked()
        box.paired = "box2"
        await home.load()
        await home.dismiss(boxACard)
        home.holdForTap(boxACard, reply: yes(boxACard), words: "Yes")
        XCTAssertEqual(box.dismissed, 0)
        XCTAssertTrue(box.sent.isEmpty)
        XCTAssertEqual(disk().map(\.boxId), ["box1"], "kept for its own box")
    }

    func testASwitchDuringDelayedTranscriptionAnswersNothingOnTheNewBox() async throws {
        let (home, _) = await asked()
        let outbox = VoiceOutbox(root: root)
        let place = AnswerPlace(boxId: "box1", project: "atlas", key: "question:a")
        let id = outbox.newRecordingID()
        var recording = VoiceRecording(id: id, sessionId: place.id, state: .waiting)
        try Data("audio".utf8).write(to: outbox.segmentURL(id, "a.m4a"))
        recording.segments = ["a.m4a"]
        try outbox.save(recording)
        let box = box
        let transport = VoiceTransport(
            upload: { _, _ in box.paired = "box2"; return "Yes" }, transcribe: { _ in "Yes" },
            join: { _, _ in }, send: { _ in })
        _ = await outbox.deliver(id, using: transport.bound(to: BoxBinding(boxId: "box1", isPaired: { box.paired == "box1" })))
        // The new box asks under the same key.
        await home.load()
        XCTAssertEqual(home.decisions.map(\.key), ["question:a"])
        XCTAssertNil(home.decision(for: place), "box B's card is not what was spoken to")
        XCTAssertEqual(outbox.recording(id)?.words, "Yes")
        XCTAssertTrue(box.sent.isEmpty)
    }

    func testAlertsAreClearedOnlyWhenTheBoxIsChangedOrRemoved() {
        XCTAssertTrue(BoxAlerts.belongToAnotherBox(previous: "box1", current: "box2"))
        XCTAssertTrue(BoxAlerts.belongToAnotherBox(previous: "box1", current: nil))
        XCTAssertFalse(BoxAlerts.belongToAnotherBox(previous: "box1", current: "box1"))
        XCTAssertFalse(BoxAlerts.belongToAnotherBox(previous: nil, current: "box1"))
    }

    func testTheIconNumberChecksItsBoxBeforeAskingAndBeforeSetting() async {
        let box = box
        let binding = BoxBinding(boxId: "box1", isPaired: { box.paired == "box1" })
        final class Log: @unchecked Sendable { var reads = 0; var set: [Int] = [] }
        let log = Log()
        for switchDuringRead in [false, true] {
            box.paired = switchDuringRead ? "box1" : "box2"
            try? await BoxAlerts.setNumber(
                for: binding, read: { log.reads += 1; box.paired = "box2"; return 3 }, set: { log.set.append($0) })
        }
        XCTAssertEqual(log.reads, 1)
        XCTAssertEqual(log.set, [])
    }

    // MARK: - One send per question

    func testOwnerTwoScreenActionsBeforeAndAfterAcknowledgement() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        box.reply = FakeAnswerBox.delivering
        let sender = box.sender(VoiceOutbox(root: root))
        let home = HomeModel(sender: sender)
        let project = HomeModel(scope: "atlas", sender: sender)
        await home.load()
        await project.load()
        let card = home.decisions[0]
        let otherCard = project.decisions[0]
        let sameReply = DecisionReply.of(otherCard, value: "Yes", isChoice: true)!
        box.duringSend = { await project.answer(otherCard, reply: sameReply, shown: "Yes") }
        await push(home, card)
        XCTAssertEqual(box.sent.count, 1, "the simultaneous send should coalesce")
        box.duringSend = nil
        await push(project, otherCard)
        XCTAssertEqual(box.sent.count, 1, "an acknowledged send should also coalesce a delayed second action")
    }

    func testNothingElseTouchesAnAnswerTheBoxHas() async throws {
        let (home, card) = await asked()
        box.reply = FakeAnswerBox.delivering
        await push(home, card)
        let kept = disk()
        XCTAssertEqual(kept.count, 1)
        await home.answer(card, reply: DecisionReply.of(card, value: "No", isChoice: true)!, shown: "No")
        home.holdForTap(card, reply: yes(card), words: "Yes")
        await home.dismiss(card)
        XCTAssertEqual(disk(), kept)
        XCTAssertEqual(box.sent.count, 1)
        XCTAssertEqual(box.dismissed, 0)
        XCTAssertEqual(home.states["question:a"], sending)
    }

    // MARK: - After a relaunch

    func testOwnerRelaunchStillPendingHasVisibleRowAndNeverResends() async {
        let (first, card) = await asked()
        box.reply = FakeAnswerBox.delivering
        box.needs = NeedsYouRead()
        await push(first, card)
        let reopened = model()
        await reopened.appeared()
        XCTAssertEqual(box.sent.count, 1)
        XCTAssertEqual(disk().count, 1)
        XCTAssertTrue(reopened.hasNeeds)
        XCTAssertEqual(reopened.decisions.map(\.key), ["question:a"])
    }

    func testAnOfflineLaunchShowsTheTakenAndTheWaitingRow() async {
        for taken in [true, false] {
            box.sendError = taken ? nil : MantaError.transport("offline")
            box.readError = nil
            box.reply = FakeAnswerBox.delivering
            let (first, card) = await asked()
            await push(first, card)
            box.sendError = MantaError.transport("offline")
            box.readError = MantaError.transport("offline")
            let expected = taken ? sending : .waiting(AnswerWords.waits("Yes"))
            for scope in [nil, "atlas"] {
                let cold = model(scope: scope)
                await cold.appeared()
                XCTAssertEqual(cold.decisions.map(\.title), ["Go?"], "\(taken) \(scope ?? "home")")
                XCTAssertEqual(cold.decisions.first?.options.map(\.label), ["Yes"])
                XCTAssertEqual(cold.states["question:a"], expected)
            }
            let other = model(scope: "harbor")
            await other.appeared()
            XCTAssertFalse(other.hasNeeds)
            box.paired = "box2"
            let elsewhere = model()
            await elsewhere.appeared()
            XCTAssertFalse(elsewhere.hasNeeds, "only for the paired box")
            box.paired = "box1"
            try? FileManager.default.removeItem(at: root)
        }
    }

    // MARK: - Deleting

    func testADismissalWithNoClearReplyLeavesEverything() async {
        let (home, card) = await asked()
        box.sendError = MantaError.transport("offline")
        await push(home, card)
        let kept = disk()
        for reply in [nil, [:] as [String: JSONValue]] {
            box.dismissReply = reply
            await home.dismiss(card)
            XCTAssertEqual(disk(), kept)
            XCTAssertEqual(home.states["question:a"], .failed("Couldn’t dismiss: Your box gave no clear reply."))
        }
    }

    func testAFailureLineLoadedOffScreenIsKeptUntilItHasBeenSeen() async throws {
        let outbox = VoiceOutbox(root: root)
        let place = AnswerPlace(boxId: "box1", project: "atlas", key: "question:a")
        let sender = box.sender(outbox)
        sender.keep(place, reply: DecisionReply(target: .question(id: "a"), answers: [["Yes"]], isChoice: true),
                    shown: "Yes", stage: .failed("No."))
        let take = outbox.newRecordingID()
        try outbox.save(VoiceRecording(id: take, sessionId: place.id, state: .waiting))
        let line = "Couldn’t send “Yes”: No."
        let home = HomeModel(sender: sender)
        // A covered Home, or an alert's load: nothing shows the line.
        await home.load()
        await home.appeared()
        await home.appeared()
        XCTAssertEqual(home.queueError, line)
        XCTAssertEqual(disk().count, 2)
        // Back on screen: seen, then the screen is left and opened again.
        home.lineShown()
        await home.appeared()
        XCTAssertEqual(home.queueError, line, "still the visit it was seen on")
        home.lineHidden()
        await home.appeared()
        XCTAssertNil(home.queueError)
        XCTAssertTrue(disk().isEmpty, "with the other takes of that question")
    }

    // MARK: - What the box said

    func testABoxErrorLeavesTheRecordAsItWas() async throws {
        let (home, card) = await asked()
        box.sendError = BoxFailed(message: "Something went wrong on the box — try again.")
        await push(home, card)
        XCTAssertEqual(stages(), [.waiting])
        let failedSends = box.sent.count
        box.sendError = nil
        box.reply = FakeAnswerBox.delivering
        box.read = .failure(BoxFailed(message: "HTTP 503"))
        await home.load()
        let taken = stages()
        await home.load()
        XCTAssertEqual(stages(), taken)
        XCTAssertEqual(home.states["question:a"], sending)
        XCTAssertEqual(box.sent.count, failedSends + 1, "tried again until the box took it")

        XCTAssertThrowsError(try BoxFailed.check(status: 503, body: Data(#"{"error":"box upgrading"}"#.utf8)))
        XCTAssertThrowsError(try BoxFailed.check(status: 502, body: Data("<html>".utf8)))
        XCTAssertNoThrow(try BoxFailed.check(status: 400, body: Data(#"{"error":"That question was dismissed."}"#.utf8)))
        XCTAssertNoThrow(try BoxFailed.check(status: 500, body: Data(#"{"error":"unknown rpc channel: x"}"#.utf8)))
    }

    func testOwnerDifferentContinuePendingAnswerIsNotClosedEarly() {
        let answer = DecisionReply(target: .question(id: "a"), answers: [["Yes"]], isChoice: true)
        var wire = FakeAnswerBox.answered("No")
        wire["delivery"] = .string("continue-pending")
        XCTAssertEqual(AnswerOutcome.of(reply: wire, to: answer), .pending)
    }

    func testTheSameWireReadsTheSameOnBothPaths() {
        let answer = DecisionReply(target: .question(id: "a"), answers: [["Yes"]], isChoice: true)
        var pending = FakeAnswerBox.answered("No")
        pending["delivery"] = .string("continue-pending")
        let cases: [([String: JSONValue], AnswerOutcome)] = [
            (pending, .pending),
            (FakeAnswerBox.delivering, .pending),
            (FakeAnswerBox.answered("Yes"), .delivered),
            (FakeAnswerBox.answered("No"), .closed("It was already answered")),
            (["state": .string("answered")], .pending),
            (FakeAnswerBox.open(error: "No."), .failed("No.")),
        ]
        for (wire, outcome) in cases {
            XCTAssertEqual(AnswerOutcome.of(reply: wire, to: answer), outcome, "\(wire)")
            XCTAssertEqual(AnswerOutcome.of(TaskQuestionRead(question: wire), sent: answer), outcome, "\(wire)")
        }
    }

    func testAPendingDifferentAnswerCanStillReopen() async {
        let (home, card) = await asked()
        var pending = FakeAnswerBox.answered("No")
        pending["delivery"] = .string("continue-pending")
        box.reply = pending
        box.read = .success(TaskQuestionRead(question: pending))
        await push(home, card)
        XCTAssertEqual(home.states["question:a"], sending)
        box.read = .success(TaskQuestionRead(question: FakeAnswerBox.open(error: "No.")))
        await home.load()
        XCTAssertEqual(home.states["question:a"], .failed("Couldn’t send: No. Your choice is kept."))
    }
}

@MainActor
final class AnswerRecordFinalTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("answers-final-\(UUID())")

    func testDiscardBeforeQueuedVoiceSendDoesNotSendDiscardedWords() async throws {
        let box = FakeAnswerBox()
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let outbox = VoiceOutbox(root: root)
        let home = HomeModel(sender: box.sender(outbox))
        await home.load()
        let card = home.decisions[0]
        let id = try makeTake(outbox, card)
        let reply = DecisionReply.of(card, value: "Yes", isChoice: false)!
        XCTAssertTrue(outbox.discard(id)) // existing TalkDock discard path
        await home.answer(card, reply: reply, shown: "Yes", take: id)
        XCTAssertTrue(box.sent.isEmpty)
    }

    func testDiscardDuringVoiceSendDoesNotEraseSubmittedRecord() async throws {
        let box = FakeAnswerBox()
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        box.reply = FakeAnswerBox.delivering
        let outbox = VoiceOutbox(root: root)
        let home = HomeModel(sender: box.sender(outbox))
        await home.load()
        let card = home.decisions[0]
        let id = try makeTake(outbox, card)
        let reply = DecisionReply.of(card, value: "Yes", isChoice: false)!
        box.duringSend = { await MainActor.run { _ = outbox.discard(id) } }
        await home.answer(card, reply: reply, shown: "Yes", take: id)
        XCTAssertEqual(box.sent.count, 1)
        XCTAssertEqual(VoiceOutbox(root: root).recordings.count, 1)
    }

    private func makeTake(_ outbox: VoiceOutbox, _ card: Decision) throws -> String {
        let id = outbox.newRecordingID()
        let place = AnswerPlace(boxId: card.box, project: card.project, key: card.key)
        var take = VoiceRecording(id: id, sessionId: place.id, state: .waiting)
        take.words = "Yes"
        try outbox.save(take)
        return id
    }

    func testRealBoxNormalizationOfPastedTextIsRecognizedOnBothPaths() {
        let pasted = "\u{FEFF}Yes"
        let answer = DecisionReply(target: .question(id: "a"), answers: [[pasted]], isChoice: false)
        // taskQuestions.mjs's ECMAScript /\s+/g + trim stores "Yes".
        let wire = FakeAnswerBox.answered("Yes")
        XCTAssertEqual(AnswerOutcome.of(reply: wire, to: answer), .delivered)
        XCTAssertEqual(AnswerOutcome.of(TaskQuestionRead(question: wire), sent: answer), .delivered)
    }

    func testOnlyTheBoxsOwnSpacesAreFolded() {
        let sent = DecisionReply(target: .question(id: "a"), answers: [["Yes\u{85}now", " "]], isChoice: false)
        XCTAssertEqual(AnswerOutcome.of(reply: FakeAnswerBox.answered("Yes\u{85}now"), to: sent), .delivered)
        XCTAssertEqual(AnswerOutcome.of(reply: FakeAnswerBox.answered("Yes now"), to: sent), .closed("It was already answered"))
    }

    func testAlreadyClosedDismissalKeepsTheAnswerUntilItsReasonWasOnScreen() async {
        let box = FakeAnswerBox()
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        box.sendError = MantaError.server("Couldn't send your answer.")
        let home = HomeModel(sender: box.sender(VoiceOutbox(root: root)))
        await home.load()
        let card = home.decisions[0]
        await home.answer(card, reply: DecisionReply.of(card, value: "Yes", isChoice: true)!, shown: "Yes")
        XCTAssertEqual(VoiceOutbox(root: root).recordings.count, 1)

        // The user took Dismiss from a stale card after another device answered.
        // The box returns the existing answered question, not a dismissal.
        box.dismissReply = FakeAnswerBox.answered("No")
        await home.dismiss(card)
        XCTAssertEqual(home.states[card.key], .settled(NeedsCards.settled("It was already answered")))
        XCTAssertEqual(VoiceOutbox(root: root).recordings.count, 1, "no row has appeared")
        home.rowShown(card.key)
        home.rowHidden(card)
        XCTAssertTrue(VoiceOutbox(root: root).recordings.isEmpty)
    }

    func testLateDismissalCannotSettleTheNewBoxsCard() async {
        let box = FakeAnswerBox()
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let sender = AnswerSender(
            outbox: VoiceOutbox(root: root), pairedBox: { box.paired },
            connect: { id in
                guard id == box.paired else { return nil }
                var api = box.api
                api.dismiss = { _ in
                    await NotificationCenterBoxSwitch.shared.switchAndLoad(box)
                    return ["state": .string("dismissed")]
                }
                return api.bound(to: BoxBinding(boxId: id, isPaired: { box.paired == id }))
            })
        let home = HomeModel(sender: sender)
        await home.load()
        NotificationCenterBoxSwitch.shared.home = home
        await home.dismiss(home.decisions[0])
        XCTAssertEqual(home.decisions.first?.box, "box2")
        XCTAssertTrue(home.canOpen("question:a"))
    }
}

@MainActor
private final class NotificationCenterBoxSwitch {
    static let shared = NotificationCenterBoxSwitch()
    weak var home: HomeModel?

    func switchAndLoad(_ box: FakeAnswerBox) async {
        box.paired = "box2"
        await home?.load()
    }
}
