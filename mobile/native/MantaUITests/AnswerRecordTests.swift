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
            dismiss: { [self] _ in dismissed += 1; return reply },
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
        last.unconfirm("question:a")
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
        XCTAssertTrue(disk().isEmpty)
    }

    /// No card to say it on: the line, kept until the screen is opened again.
    func testAFailureWithNoCardIsSaidOnceAndThenDeleted() async {
        box.needs = NeedsYouRead(questions: [askedQuestion("a")])
        let (first, _) = launch()
        await first.load()
        box.reply = FakeAnswerBox.delivering
        await press(first)

        let line = "Couldn’t send “Yes”: That question was dismissed."
        box.needs = NeedsYouRead()
        box.read = .success(TaskQuestionRead(question: ["state": .string("dismissed")], closed: "That question was dismissed."))
        let (again, _) = launch()
        await again.appeared()
        XCTAssertEqual(again.queueError, line)
        await again.load()
        XCTAssertEqual(again.queueError, line, "still the same visit")
        XCTAssertEqual(disk().count, 1)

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
