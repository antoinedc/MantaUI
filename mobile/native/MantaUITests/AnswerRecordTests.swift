import XCTest
@testable import MantaUI

// The six findings of the second review of Home's answers, as scenarios against the code as it was.

@MainActor
final class AnswerRecordTests: XCTestCase {
    private final class Box: @unchecked Sendable {
        var needs = NeedsYouRead()
        var reply: [String: JSONValue]? = ["ok": .bool(true)]
        var sendError: Error?
        /// (box paired when the request left, question)
        var sent: [(String, String)] = []
        var paired = "box_a"
        var switchOnSend: String?
        var uploads = 0
    }

    private let box = Box()
    private let suite = "AnswerRecordTests"
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("ar-\(UUID().uuidString)")

    override func setUp() {
        UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite)
    }

    private var defaults: UserDefaults { UserDefaults(suiteName: suite)! }

    private func model() -> HomeModel {
        let box = box
        let api = HomeAPI(
            home: { WorkHome(box: .init(needs: 0, ready: 0, facts: SentenceFacts()), projects: []) },
            project: { WorkProject(project: $0, facts: SentenceFacts(), earlier: nil, now: []) },
            needs: { box.needs },
            ready: { _ in [] },
            send: { reply in
                if case .question(let id) = reply.target { box.sent.append((box.paired, id)) }
                if let next = box.switchOnSend { box.paired = next; box.switchOnSend = nil }
                if let e = box.sendError { throw e }
                return box.reply
            },
            dismiss: { _ in box.reply },
            looked: { _, _ in })
        return HomeModel(api: api,
                         connect: { id in api.bound(to: BoxBinding(boxId: id, isPaired: { box.paired == id })) },
                         queue: AnswerQueue(defaults: defaults), press: PressBudget(lookAfter: [.zero]),
                         boxId: { box.paired }, now: { Date(timeIntervalSince1970: 1_000_000) })
    }

    private func question(_ id: String, error: String? = nil) -> TaskQuestionView {
        TaskQuestionView(id: id, project: "atlas", agentName: "Dev", taskName: nil,
                         questions: [.init(question: "Go?", options: [.init(label: "Yes", description: nil)], multiple: false)],
                         state: "open", askedAt: 1, act: nil, error: error)
    }

    private func yes(_ d: Decision) -> DecisionReply { DecisionReply.of(d, value: "Yes", isChoice: true)! }

    private func queued(_ id: String, box: String = "box_a") -> QueuedAnswer {
        QueuedAnswer(boxId: box, key: "question:\(id)", shown: "Yes",
                     reply: DecisionReply(target: .question(id: id), answers: [["Yes"]], isChoice: true))
    }

    // MARK: 1. Another box

    func testABoxSwitchDuringARetryKeepsTheOtherAnswersForTheirBox() async {
        let queue = AnswerQueue(defaults: defaults)
        queue.add(queued("one"))
        queue.add(queued("two"))
        box.switchOnSend = "box_b"
        await model().flushQueue()
        XCTAssertEqual(box.sent.filter { $0.0 == "box_b" }.map(\.1), [], "box B gets nothing")
        XCTAssertEqual(queue.all.map(\.key), ["question:two"])
    }

    func testARemovedBoxGetsNoUploadAfterTheConversationLookup() async throws {
        let box = box
        for duringJoin in [false, true] {
            box.paired = "box_a"
            let outbox = VoiceOutbox(root: root.appendingPathComponent("\(duringJoin)"))
            let id = outbox.newRecordingID()
            var recording = VoiceRecording(id: id, sessionId: TalkPlace(boxId: "box_a", key: "atlas").id, state: .waiting)
            for name in ["a.m4a", "b.m4a"] {
                try Data("audio".utf8).write(to: outbox.segmentURL(id, name))
                recording.segments.append(name)
            }
            try outbox.save(recording)
            var transport = VoiceTransport(
                upload: { _, _ in box.uploads += 1; return "hello" }, transcribe: { _ in "hello" },
                join: { _, output in
                    try Data("joined".utf8).write(to: output)
                    if duringJoin { box.paired = "" }
                },
                send: { _ in })
            transport.conversation = { _ in
                if !duringJoin { box.paired = "" }
                return "ses_found"
            }
            let bound = transport.bound(to: BoxBinding(boxId: "box_a", isPaired: { box.paired == "box_a" }))
            let sender = VoiceSender(outbox: outbox, pairedBox: { "box_a" }, connect: { _ in bound },
                                     voiceOver: { false }, background: { {} }, hold: {})
            await sender.flush()
            XCTAssertEqual(box.uploads, 0, "removed during the \(duringJoin ? "join" : "lookup")")
            let kept = try XCTUnwrap(VoiceOutbox(root: root.appendingPathComponent("\(duringJoin)")).recording(id))
            XCTAssertEqual(kept.state, .waiting)
            XCTAssertNil(kept.words)
        }
    }

    // MARK: 2. Told too early

    func testAnAnswerStillBeingDeliveredNeverSaysSent() async {
        box.needs = NeedsYouRead(questions: [question("a")])
        let model = model()
        await model.load()
        box.reply = ["ok": .bool(true), "question": .object([:]), "delivering": .object([:])]
        // Off the list while the box delivers it.
        box.needs = NeedsYouRead()
        await model.answer(model.decisions[0], reply: yes(model.decisions[0]), shown: "Yes")
        XCTAssertEqual(model.states["question:a"], .accepted(NeedsCards.sending("Yes")))
    }

    // MARK: 3. Lost on relaunch

    func testAFailedAnswerSurvivesARelaunchAfterItWasSeen() async {
        box.needs = NeedsYouRead(questions: [question("a")])
        let first = model()
        await first.load()
        box.reply = ["ok": .bool(true), "delivering": .object([:])]
        box.needs = NeedsYouRead(questions: [question("a", error: "The task is gone.")])
        await first.answer(first.decisions[0], reply: yes(first.decisions[0]), shown: "Yes")
        XCTAssertEqual(first.states["question:a"], .failed("Couldn’t send: The task is gone. Your choice is kept."))

        let again = model()
        await again.load()
        XCTAssertEqual(again.states["question:a"], .failed("Couldn’t send: The task is gone. Your choice is kept."))
        XCTAssertEqual(again.tried["question:a"]?.shown, "Yes")
    }

    // MARK: 4. Eviction

    func testTwentyOneOfflineAnswersAllArrive() async {
        let queue = AnswerQueue(defaults: defaults)
        for n in 1...21 { queue.add(queued("q\(n)", box: n <= 11 ? "box_a" : "box_b")) }
        await model().flushQueue()
        box.paired = "box_b"
        await model().flushQueue()
        XCTAssertEqual(box.sent.count, 21)
    }

    // MARK: 5. A reused window number

    func testAReusedWindowNumberKeepsTheProjectsOwnSessions() {
        func window(_ index: Int, _ path: String) -> MantaWindow {
            MantaWindow(index: index, name: "w\(index)", active: false, paneCurrentPath: path, opencodeSessionId: "ses_\(index)")
        }
        // The list was opened when window 0 was atlas's conversation; it closed and another project took the number.
        let windows = [window(0, "/code/beacon"), window(1, "/code/atlas")]
        let project = MantaProject(tmuxSession: "manta-agents", defaultCwd: "/home", windows: windows, attached: false)
        let rows = [SessionProjectRows(name: "manta-agents", rows: windows.map { .window($0) })]
        let shown = ProjectSessions.rows(rows, projects: [project], tmuxSession: "manta-agents", mainIndex: 0)
        XCTAssertEqual(shown.first?.rows.map(\.id), ["w1"])
    }

    // MARK: 6. A stale alert

    func testAStaleAlertForAnAnsweredQuestionOpensItsConversation() async {
        box.needs = NeedsYouRead(questions: [question("a")])
        let model = model()
        await model.load()
        box.needs = NeedsYouRead()
        await model.answer(model.decisions[0], reply: yes(model.decisions[0]), shown: "Yes")
        let landing = await AlertLanding.of(
            .decision("question:a", sessionId: "ses_1"), now: 10,
            // What the router asks today (SessionListView.open).
            hasDecision: { key in
                await model.load()
                return model.decisions.contains { $0.key == key }
            },
            artifact: { _ in throw MantaError.server("unused") },
            projectOfItem: { _ in nil })
        XCTAssertEqual(landing, .session("ses_1"))
    }
}
