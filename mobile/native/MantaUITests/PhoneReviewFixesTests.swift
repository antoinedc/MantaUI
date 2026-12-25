import XCTest
@testable import MantaUI

// The phone's Home, talk bar and alerts: which sessions a project page may touch, which box a
// recording belongs to, when a spoken or given answer may be forgotten, and where an alert lands.

@MainActor
final class PhoneReviewFixesTests: XCTestCase {
    private final class Box: @unchecked Sendable {
        var needs = NeedsYouRead()
        var readError: Error?
        var reply: [String: JSONValue]? = ["ok": .bool(true)]
        var sendError: Error?
        var sent: [DecisionReply] = []
        var project = WorkProject(project: "atlas", facts: SentenceFacts(), earlier: nil, now: [])
        var looked: [(String, Double)] = []
        var conversations: [String?] = []
        var conversationError: Error?
        var uploads: [String] = []
        var prompts: [SendPromptInput] = []
    }

    private let box = Box()
    private let suite = "PhoneReviewFixesTests"
    private lazy var root = FileManager.default.temporaryDirectory.appendingPathComponent("prf-\(UUID().uuidString)")

    override func setUp() {
        UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite)
    }

    private var defaults: UserDefaults { UserDefaults(suiteName: suite)! }

    private func model(scope: String? = nil, outbox: VoiceOutbox? = nil) -> HomeModel {
        let box = box
        let api = HomeAPI(
            home: { WorkHome(box: .init(needs: 0, ready: 0, facts: SentenceFacts()), projects: []) },
            project: { _ in box.project },
            needs: { if let e = box.readError { throw e }; return box.needs },
            ready: { _ in [] },
            send: { reply in
                box.sent.append(reply)
                if let e = box.sendError { throw e }
                return box.reply
            },
            dismiss: { _ in box.reply },
            looked: { box.looked.append(($0, $1)) })
        return HomeModel(scope: scope, api: api, queue: AnswerQueue(defaults: defaults), outbox: outbox,
                         press: PressBudget(lookAfter: [.zero]), boxId: { "box1" },
                         now: { Date(timeIntervalSince1970: 1_000_000) })
    }

    private func question(_ id: String = "a", project: String = "atlas", error: String? = nil) -> TaskQuestionView {
        TaskQuestionView(id: id, project: project, agentName: "Dev", taskName: nil,
                         questions: [.init(question: "Go?", options: [.init(label: "Yes", description: nil)], multiple: false)],
                         state: "open", askedAt: 1, act: nil, error: error)
    }

    private func yes(_ d: Decision) -> DecisionReply {
        DecisionReply.of(d, value: "Yes", isChoice: true)!
    }

    private func recording(_ outbox: VoiceOutbox, in session: String, state: VoiceRecording.State = .waiting) throws -> String {
        let id = outbox.newRecordingID()
        var recording = VoiceRecording(id: id, sessionId: session, state: state)
        try Data("audio".utf8).write(to: outbox.segmentURL(id, "a.m4a"))
        recording.segments = ["a.m4a"]
        try outbox.save(recording)
        return id
    }

    /// The app-wide sender, as it is after a launch.
    private func sender(_ outbox: VoiceOutbox, paired: String = "box1") -> VoiceSender {
        let box = box
        var transport = VoiceTransport(
            upload: { recording, _ in box.uploads.append(recording.sessionId); return "hello" },
            transcribe: { _ in "hello" },
            join: { _, _ in },
            send: { box.prompts.append($0) })
        transport.conversation = { slug in
            box.conversations.append(slug)
            if let e = box.conversationError { throw e }
            return "ses_found"
        }
        return VoiceSender(outbox: outbox, pairedBox: { paired },
                           connect: { $0 == paired ? transport : nil },
                           voiceOver: { false }, background: { {} }, hold: {})
    }

    // MARK: - A project's Sessions

    func testTheSharedWorkspaceShowsOnlyTheProjectsOwnSessionsAndCannotBeClosed() {
        func window(_ index: Int, _ path: String) -> MantaWindow {
            MantaWindow(index: index, name: "w\(index)", active: false, paneCurrentPath: path,
                        opencodeSessionId: "ses_\(index)")
        }
        let windows = [window(0, "/code/atlas"), window(1, "/code/atlas/sub"), window(2, "/code/atlas-2"),
                       window(3, "/home/agents/manta/home")]
        let project = MantaProject(tmuxSession: "manta-agents", defaultCwd: "/home", windows: windows, attached: false)
        let rows = [SessionProjectRows(name: "manta-agents", rows: windows.map { .window($0) }
                        + [.virtual(SessionVirtualRow(key: "v", sessionId: "s", title: "", outside: false))]),
                    SessionProjectRows(name: "other", rows: [.window(window(0, "/code/atlas"))])]
        let shown = ProjectSessions.rows(rows, projects: [project], tmuxSession: "manta-agents", mainIndex: 0)
        XCTAssertEqual(shown.map(\.name), ["manta-agents"])
        XCTAssertEqual(shown.first?.rows.map(\.id), ["w0", "w1"])
        XCTAssertFalse(ProjectSessions.ownsWorkspace("manta-agents"))
        // No conversation of its own to take the folder from: nothing is listed.
        XCTAssertEqual(ProjectSessions.rows(rows, projects: [project], tmuxSession: "manta-agents", mainIndex: 9), [])
        XCTAssertTrue(ProjectSessions.ownsWorkspace("other"))
        XCTAssertEqual(ProjectSessions.rows(rows, projects: [], tmuxSession: "other", mainIndex: 0).first?.rows.count, 1)
    }

    // MARK: - Box binding

    func testALateConversationLookupIsFiledUnderTheBoxItAsked() async throws {
        defaults.set("ses_new_box", forKey: "talkSession.box2.atlas")
        let found = try await TalkConversationCache.sessionId(boxId: "box1", key: "atlas", defaults: defaults) { "ses_old_box" }
        XCTAssertEqual(found, "ses_old_box")
        XCTAssertEqual(TalkConversationCache.kept(boxId: "box2", key: "atlas", defaults: defaults), "ses_new_box")
        XCTAssertEqual(TalkConversationCache.kept(boxId: "box1", key: "atlas", defaults: defaults), "ses_old_box")
        let away = try await TalkConversationCache.sessionId(boxId: "box1", key: "atlas", defaults: defaults) {
            throw MantaError.transport("offline")
        }
        XCTAssertEqual(away, "ses_old_box")
    }

    // MARK: - Offline voice

    func testTheMicWorksOfflineOnAPairedBox() {
        let offline = MantaError.transport("offline")
        XCTAssertTrue(TalkMic.available(paired: true, answer: nil, failure: offline, remembered: nil))
        XCTAssertTrue(TalkMic.available(paired: true, answer: nil, failure: nil, remembered: true))
        XCTAssertFalse(TalkMic.available(paired: true, answer: nil, failure: offline, remembered: false))
        XCTAssertFalse(TalkMic.available(paired: true, answer: false, failure: nil, remembered: true))
        XCTAssertFalse(TalkMic.available(paired: false, answer: nil, failure: offline, remembered: nil))
    }

    func testATakeWithNoConversationIsSentOnceByTheAppWideSenderAfterARelaunch() async throws {
        let place = TalkPlace(boxId: "box1", key: "atlas")
        // Killed before anything gave it a box.
        let id = try recording(VoiceOutbox(root: root), in: place.id)
        box.conversationError = MantaError.transport("offline")
        let offline = sender(VoiceOutbox(root: root))
        await offline.flush()
        XCTAssertEqual(offline.outbox.recording(id)?.sessionId, place.id)
        XCTAssertTrue(box.uploads.isEmpty)

        // Another box paired meanwhile: not sent there.
        box.conversationError = nil
        await sender(VoiceOutbox(root: root), paired: "box2").reconnected()
        XCTAssertTrue(box.prompts.isEmpty)

        let back = sender(VoiceOutbox(root: root))
        await back.reconnected()
        await back.flush()
        XCTAssertEqual(box.conversations, ["atlas", "atlas"])
        XCTAssertEqual(box.prompts.map(\.sessionId), ["ses_found"])
        XCTAssertNil(back.outbox.recording(id))
    }

    func testAReplyStaysInTheConversationItRepliesTo() async throws {
        let outbox = VoiceOutbox(root: root)
        _ = try recording(outbox, in: TalkPlace(boxId: "box1", key: "manta", session: "ses_replied").id)
        await sender(outbox).flush()
        XCTAssertEqual(box.conversations, [])
        XCTAssertEqual(box.prompts.map(\.sessionId), ["ses_replied"])
    }

    // MARK: - Spoken answers

    func testASpokenAnswerShowsOnlyWhereItsQuestionIsAndTheSenderLeavesItAlone() async throws {
        let outbox = VoiceOutbox(root: root)
        let place = AnswerPlace(boxId: "box1", project: "atlas", key: "question:a")
        XCTAssertEqual(AnswerPlace(place.id), place)
        let id = try recording(outbox, in: place.id)
        let draft = try recording(outbox, in: place.id, state: .draft)
        func shown(_ box: String, _ key: String, _ scope: String?, answers: Bool = true) -> [String] {
            TalkRecordings.shown(outbox.recordings, boxId: box, key: key, scope: scope, answers: answers,
                                 handled: { _ in false }).map(\.id)
        }
        XCTAssertEqual(shown("box1", "manta", nil), [id])
        XCTAssertEqual(shown("box1", "atlas", "atlas"), [id])
        XCTAssertEqual(shown("box1", "beacon", "beacon"), [])
        XCTAssertEqual(shown("box2", "manta", nil), [])
        XCTAssertEqual(shown("box1", "manta", nil, answers: false), [])
        XCTAssertNil(TalkRecordings.draft(outbox.recordings, boxId: "box1", key: "beacon", scope: "beacon", answers: true))
        XCTAssertEqual(TalkRecordings.draft(outbox.recordings, boxId: "box1", key: "atlas", scope: "atlas", answers: true)?.id, draft)
        await sender(outbox).reconnected()
        await sender(outbox).retry(id)
        XCTAssertTrue(box.uploads.isEmpty)
    }

    func testAnAnswerHeldForItsTapSurvivesAKillUntilItIsHandedOff() async throws {
        box.needs = NeedsYouRead(questions: [question()])
        let place = AnswerPlace(boxId: "box1", project: "atlas", key: "question:a")
        let id = try recording(VoiceOutbox(root: root), in: place.id)
        let first = model(outbox: VoiceOutbox(root: root))
        await first.load()
        first.askTap("question:a", words: "Yes, go")

        let outbox = VoiceOutbox(root: root)
        let again = model(outbox: outbox)
        await again.load()
        XCTAssertEqual(again.states["question:a"], .confirm(words: "Yes, go"))
        // "Not yet" sends nothing and throws nothing away.
        again.unconfirm("question:a")
        XCTAssertEqual(outbox.recording(id)?.words, "Yes, go")

        box.reply = ["ok": .bool(false), "code": .string("STALE"), "error": .string("It moved on.")]
        await again.answer(again.decisions[0], reply: yes(again.decisions[0]), shown: "Yes")
        XCTAssertNotNil(outbox.recording(id))

        box.reply = ["ok": .bool(true), "state": .string("open")]
        again.open("question:a")
        await again.answer(again.decisions[0], reply: yes(again.decisions[0]), shown: "Yes")
        XCTAssertNil(outbox.recording(id))
        XCTAssertNil(VoiceOutbox(root: root).recording(id))
    }

    func testTypeInsteadOpensTheQuestionWithRoomToType() async {
        box.needs = NeedsYouRead(questions: [question("b"), question("a")])
        let model = model()
        await model.load()
        model.typeAnswer("question:a")
        XCTAssertEqual(model.expanded, "question:a")
        XCTAssertEqual(model.typing, "question:a")
        let decision = model.decisions.first { $0.key == "question:a" }!
        XCTAssertEqual(NeedsCards.typedReply(decision, answers: [["Later"]])?.reply.answers, [["Later"]])
    }

    // MARK: - Delivery

    private let delivering: [String: JSONValue] = ["ok": .bool(true), "state": .string("open"), "delivering": .object([:])]

    func testAnAcknowledgedAnswerIsSentOnlyOnceItStaysOffTheList() async {
        box.needs = NeedsYouRead(questions: [question()])
        let model = model()
        await model.load()
        box.reply = delivering
        box.needs = NeedsYouRead()
        await model.answer(model.decisions[0], reply: yes(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"],
                       .settled(Settled(lead: "Answer sent · “Yes”.", rest: "Dev gets your answer and carries on.")))
    }

    func testAnAcknowledgedAnswerNothingCanConfirmIsNeitherSentNorAnswered() async {
        box.needs = NeedsYouRead(questions: [question()])
        let model = model()
        await model.load()
        box.reply = delivering
        box.readError = MantaError.transport("offline")
        await model.answer(model.decisions[0], reply: yes(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .accepted(NeedsCards.sending("Yes")))
        XCTAssertFalse(model.allAnswered)
    }

    func testAFailedDeliveryReopensTheCardWithTheReasonAndTheAnswer() async {
        box.needs = NeedsYouRead(questions: [question()])
        let model = model()
        await model.load()
        box.reply = delivering
        box.needs = NeedsYouRead(questions: [question(error: "The task is gone.")])
        await model.answer(model.decisions[0], reply: yes(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .failed("Couldn’t send: The task is gone. Your choice is kept."))
        XCTAssertEqual(model.tried["question:a"]?.shown, "Yes")
        XCTAssertFalse(model.allAnswered)
    }

    func testADeliveryThatFailsAfterAKillStillHasTheAnswer() async {
        box.needs = NeedsYouRead(questions: [question()])
        let first = model()
        await first.load()
        box.reply = delivering
        // The list can't say yet (still listed nowhere, then the app closes before any look succeeds).
        AnswerQueue(defaults: defaults, key: AnswerQueue.sentKey)
            .add(QueuedAnswer(boxId: "box1", key: "question:a", shown: "Yes", reply: yes(first.decisions[0])))
        box.needs = NeedsYouRead(questions: [question(error: "No")])
        let again = model()
        await again.load()
        XCTAssertEqual(again.states["question:a"], .failed("Couldn’t send: No. Your choice is kept."))
        XCTAssertEqual(again.tried["question:a"]?.shown, "Yes")
    }

    func testAWaitingAnswerDoesNotSayAnswered() async {
        box.needs = NeedsYouRead(questions: [question()])
        let model = model()
        await model.load()
        box.sendError = MantaError.transport("offline")
        await model.answer(model.decisions[0], reply: yes(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .waiting(AnswerWords.waits("Yes")))
        XCTAssertFalse(model.allAnswered)
    }

    // MARK: - Alerts

    private func landing(_ destination: AlertDestination, cards: [String] = [], action: String = "open",
                         kind: String = "page", project: String? = "atlas", gone: Bool = false) async -> AlertLanding {
        let row = ReadyArtifact(id: "art", project: "atlas", projectName: "Atlas", kind: kind, title: "T",
                                action: action, createdAt: 1, ready: true)
        let content = ArtifactContent(body: "words", availability: "available", file: nil,
                                      page: .init(url: "https://example.test/p"))
        return await AlertLanding.of(
            destination, now: 10,
            hasDecision: { cards.contains($0) },
            artifact: { _ in
                if gone { throw MantaError.server("Not found") }
                return (row, content)
            },
            projectOfItem: { _ in
                if gone { throw MantaError.server("Task not found") }
                return project
            })
    }

    func testEachAlertOpensWhatItNames() async {
        let open = await landing(.decision("question:a", sessionId: "ses_1"), cards: ["question:a"])
        XCTAssertEqual(open, .decision("question:a"))
        let gone = await landing(.decision("question:a", sessionId: "ses_1"))
        XCTAssertEqual(gone, .session("ses_1"))
        let goneNoChat = await landing(.decision("question:a", sessionId: nil))
        XCTAssertEqual(goneNoChat, .home(failure: nil))
        let page = await landing(.artifact("art"))
        XCTAssertEqual(page, .page(id: "art", project: "atlas", url: URL(string: "https://example.test/p")!))
        let report = await landing(.artifact("art"), action: "read", kind: "report")
        XCTAssertEqual(report, .report(id: "art", project: "atlas", title: "T", body: "words"))
        let missing = await landing(.artifact("art"), gone: true)
        XCTAssertEqual(missing, .home(failure: "Couldn’t open the artifact: Not found"))
        let failed = await landing(.failure("itm_1"))
        XCTAssertEqual(failed, .project(slug: "atlas"))
        let olderBox = await landing(.failure("itm_1"), project: nil)
        XCTAssertEqual(olderBox, .home(failure: nil))
        let stale = await landing(.failure("itm_1"), gone: true)
        XCTAssertEqual(stale, .home(failure: "Couldn’t open the failed task: Task not found"))
    }

    // MARK: - The mic without a finger

    func testAHandsFreeStartRecordsOnceAndStaysHandsFree() {
        let device = FakeCaptureDevice()
        let recorder = VoiceRecorder(device: device, outbox: VoiceOutbox(root: root))
        recorder.startHandsFree()
        recorder.startHandsFree()
        XCTAssertEqual(recorder.phase, .recordingLocked)
        XCTAssertEqual(device.opened.count, 1)
    }

    // MARK: - A project's page

    func testAVisitIsRecordedOnceAndEarlierHoldsStillDuringIt() async {
        let before = WorkEarlier(since: 1, counts: .init(shipped: 2), names: nil, total: 2)
        box.project = WorkProject(project: "atlas", facts: SentenceFacts(), earlier: before, now: [])
        let model = model(scope: "atlas")
        await model.load()
        await model.markLooked()
        await model.markLooked()
        XCTAssertEqual(box.looked.map(\.0), ["atlas"])
        XCTAssertEqual(box.looked.map(\.1), [1_000_000_000])
        box.project = WorkProject(project: "atlas", facts: SentenceFacts(), earlier: nil, now: [])
        await model.load()
        XCTAssertEqual(model.earlier, before)
    }

    func testARunningJobWithNoLinkedItemDoesNotFailThePage() throws {
        let json = #"{"project":"atlas","facts":{},"now":[{"itemId":null,"number":null,"title":"A job","startedAt":1,"jobId":"j1"}]}"#
        let project = try JSONDecoder().decode(WorkProject.self, from: Data(json.utf8))
        XCTAssertEqual(project.now.map(\.id), ["j1"])
    }
}
