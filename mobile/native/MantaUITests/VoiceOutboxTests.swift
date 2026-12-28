import XCTest
@testable import MantaUI

// A recording the box has not confirmed: kept on the phone, resent under the
// same id, back after a restart, and removed once confirmed.

/// The box, as the outbox sees it.
@MainActor
final class FakeVoiceBox {
    /// What each upload/transcribe answers, in order.
    var answers: [Result<String, Error>] = []
    var uploads: [(id: String, sessionId: String, audio: String)] = []
    var retried: [String] = []
    var joinFails = false
    /// Runs while an upload is under way, or once a join has written its file.
    var duringUpload: (@MainActor () async throws -> Void)?
    var duringJoin: (@MainActor () async throws -> Void)?

    var prompts: [SendPromptInput] = []
    var sendErrors: [Error] = []
    var duringSend: (@MainActor () -> Void)?

    private func post(_ prompt: SendPromptInput) throws {
        prompts.append(prompt)
        duringSend?()
        if !sendErrors.isEmpty { throw sendErrors.removeFirst() }
    }

    var transport: VoiceTransport {
        VoiceTransport(
            upload: { recording, audio in
                try await self.upload(recording, audio)
            },
            transcribe: { noteID in
                try await self.transcribe(noteID)
            },
            join: { parts, output in
                try await self.join(parts, output)
            },
            send: { try await self.post($0) })
    }

    private func upload(_ recording: VoiceRecording, _ audio: Data) async throws -> String {
        uploads.append((recording.id, recording.sessionId, String(decoding: audio, as: UTF8.self)))
        try await duringUpload?()
        return try answers.removeFirst().get()
    }
    private func transcribe(_ noteID: String) throws -> String {
        retried.append(noteID)
        return try answers.removeFirst().get()
    }
    private func join(_ parts: [URL], _ output: URL) async throws {
        if joinFails { throw CocoaError(.fileWriteUnknown) }
        var all = Data()
        for part in parts { all.append(try Data(contentsOf: part)) }
        try all.write(to: output)
        try await duringJoin?()
    }
}

@MainActor
final class VoiceOutboxTests: XCTestCase {

    private var root: URL!

    private func makeOutbox() -> VoiceOutbox {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("vo-\(UUID().uuidString)")
        return VoiceOutbox(root: root)
    }

    private func record(_ outbox: VoiceOutbox, parts: [String] = ["audio"],
                        state: VoiceRecording.State = .waiting) throws -> VoiceRecording {
        var recording = VoiceRecording(id: outbox.newRecordingID(), sessionId: "ses_a", state: state)
        for (index, part) in parts.enumerated() {
            let name = "part-\(index).m4a"
            try Data(part.utf8).write(to: outbox.segmentURL(recording.id, name))
            recording.segments.append(name)
        }
        try outbox.save(recording)
        return recording
    }

    private func files(_ recording: VoiceRecording) -> [String] {
        ((try? FileManager.default.contentsOfDirectory(
            atPath: root.appendingPathComponent(recording.id).path)) ?? []).sorted()
    }

    private let offline = MantaError.transport("timed out")

    func testDiscardingAnUnheardSpokenAnswerDeletesItsAudioAndAnswersNothing() throws {
        let outbox = makeOutbox()
        var recording = VoiceRecording(id: outbox.newRecordingID(),
                                       sessionId: AnswerPlace(boxId: "box", project: "atlas", key: "q1").id, state: .waiting)
        try Data("audio".utf8).write(to: outbox.segmentURL(recording.id, "part-0.m4a"))
        recording.segments = ["part-0.m4a"]
        recording.unheard = true
        try outbox.save(recording)

        XCTAssertTrue(outbox.discard(recording.id))
        XCTAssertNil(outbox.recording(recording.id))
        XCTAssertEqual(files(recording), [])
    }

    /// Two takes paused by the old app, one on Home (an answer) and one in the project's Sessions.
    func testResolvingTheShownPausedTakeBringsBackTheNext() throws {
        let outbox = makeOutbox()
        let ids = [AnswerPlace(boxId: "box", project: "atlas", key: "q1").id, TalkPlace(boxId: "box", key: "atlas").id]
        for sessionId in ids {
            var recording = VoiceRecording(id: outbox.newRecordingID(), sessionId: sessionId, state: .draft)
            try Data("audio".utf8).write(to: outbox.segmentURL(recording.id, "part-0.m4a"))
            recording.segments = ["part-0.m4a"]
            try outbox.save(recording)
        }
        let recorder = VoiceRecorder(device: FakeCaptureDevice(), outbox: outbox)
        func next() -> VoiceRecording? {
            TalkRecordings.draft(outbox.recordings, boxId: "box", key: "atlas", scope: "atlas", answers: true)
        }

        let first = try XCTUnwrap(next())
        recorder.restore(first)
        XCTAssertTrue(recorder.discardLockedTake())
        let second = try XCTUnwrap(next())
        XCTAssertNotEqual(second.id, first.id)
        recorder.restore(second)
        XCTAssertEqual(recorder.phase, .paused)
        XCTAssertEqual(recorder.sessionId, second.sessionId)
    }

    func testAFailedUploadKeepsTheRecordingAndRetrySendsTheSameOne() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.failure(offline), .success("hello there")]
        let recording = try record(outbox)

        let first = await outbox.deliver(recording.id, using: box.transport)
        guard case .failed = first else { return XCTFail("expected a failure, got \(first)") }
        XCTAssertNotNil(outbox.waiting(sessionId: "ses_a").first?.error)
        XCTAssertEqual(files(recording), ["meta.json", "part-0.m4a"])

        let second = await outbox.deliver(recording.id, using: box.transport)
        XCTAssertEqual(second, .transcript("hello there"))
        XCTAssertEqual(box.uploads.map(\.id), [recording.id, recording.id])
        XCTAssertEqual(box.uploads.map(\.audio), ["audio", "audio"])
        XCTAssertEqual(outbox.recording(recording.id)?.words, "hello there", "kept until the message is sent")
        outbox.update(recording.id) { $0.messageID = "msg_1" }
        let posted = await outbox.send(recording.id, using: box.transport)
        XCTAssertEqual(posted, .sent)
        XCTAssertEqual(files(recording), [], "removed once the box has the message")
    }

    func testAWaitingRecordingIsBackAfterARestart() async throws {
        let recording = try record(makeOutbox())

        let restarted = VoiceOutbox(root: root)
        let waiting = restarted.waiting(sessionId: "ses_a")
        XCTAssertEqual(waiting.map(\.id), [recording.id])
        XCTAssertNotNil(waiting.first?.error, "so the row offers Retry")
        XCTAssertTrue(restarted.waiting(sessionId: "ses_other").isEmpty)
    }

    func testAudioTheBoxStoredButCouldNotTranscribeLeavesThePhone() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.failure(MantaError.storedButUntranscribed(noteID: "n1")), .success("later")]
        let recording = try record(outbox)

        _ = await outbox.deliver(recording.id, using: box.transport)
        XCTAssertEqual(files(recording), ["meta.json"])

        let restarted = VoiceOutbox(root: root)
        let result = await restarted.deliver(recording.id, using: box.transport)
        XCTAssertEqual(result, .transcript("later"))
        XCTAssertEqual(box.retried, ["n1"])
        XCTAssertEqual(box.uploads.count, 1, "not uploaded again")
        XCTAssertEqual(files(recording), ["meta.json"])
    }

    // MARK: - A take and a paused composer (handoff spec §4)

    private func makeSender(_ outbox: VoiceOutbox, _ box: FakeVoiceBox) -> VoiceSender {
        VoiceSender(outbox: outbox, pairedBox: { "box" }, connect: { _ in box.transport },
                    voiceOver: { false }, background: { {} }, hold: {})
    }

    func testATakeEndingWhilePausedGoesToTheDraftAndStaysThereAfterAFailure() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.failure(offline), .success("say this")]
        let sender = makeSender(outbox, box)
        let recording = try record(outbox)

        sender.takeForDraft(recording.id)
        await sender.process(recording.id)
        await sender.retry(recording.id)
        await sender.flush()
        await sender.sendNow(recording.id)

        XCTAssertEqual(box.prompts.count, 0, "never posted")
        XCTAssertEqual(outbox.recording(recording.id)?.draftWords, "say this")
        XCTAssertEqual(outbox.recording(recording.id)?.isHeard, false, "no Heard card offers to send it")
        XCTAssertEqual(VoiceOutbox(root: root).recording(recording.id)?.draftWords, "say this", "kept across a restart")
    }

    func testAPausedTakesWordsComeBackToAReopenedChatUntilTheDraftIsSentOrEmptied() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("say this")]
        let sender = makeSender(outbox, box)
        let recording = try record(outbox)
        sender.takeForDraft(recording.id)
        await sender.process(recording.id)

        var composer = DraftTakes()
        XCTAssertEqual(composer.take(sessionId: "ses_a", from: outbox), ["say this"])
        XCTAssertEqual(composer.take(sessionId: "ses_a", from: outbox), [], "once")
        // The conversation switches under the same text box: nothing is added twice.
        outbox.reassign(from: "ses_a", to: "ses_b")
        XCTAssertEqual(composer.take(sessionId: "ses_b", from: outbox), [])

        // The app is closed with the draft unsent, and the chat opened again.
        let reopened = VoiceOutbox(root: root)
        var next = DraftTakes()
        XCTAssertEqual(next.take(sessionId: "ses_b", from: reopened), ["say this"])
        await makeSender(reopened, box).flush()
        XCTAssertEqual(box.prompts.count, 0, "never posted by itself")

        next.release(from: reopened)
        XCTAssertNil(VoiceOutbox(root: root).recording(recording.id))
    }

    func testRetryWhilePausedRefusesWhatWouldBePosted() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("send me")]
        let sender = makeSender(outbox, box)
        let recording = try record(outbox)
        sender.take(recording.id, model: nil, agent: nil, attachments: [])

        let refused = await sender.retry(recording.id, paused: true)
        XCTAssertEqual(refused, "You can write again in a moment.")
        XCTAssertEqual(box.uploads.count, 0)
        XCTAssertEqual(box.prompts.count, 0)

        await sender.retry(recording.id)
        XCTAssertEqual(box.prompts.map(\.text), ["send me"])
    }

    func testRetryDuringAHandoffTheBoxQueuesPostsTheMessage() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("send me")]
        let sender = makeSender(outbox, box)
        let recording = try record(outbox)
        sender.take(recording.id, model: nil, agent: nil, attachments: [])
        let row = HandoffThreadState(id: "h", state: .running, paused: true).pausing(boxQueues: true)

        await sender.retry(recording.id, paused: row.paused)

        XCTAssertEqual(box.prompts.map(\.text), ["send me"])
        XCTAssertNil(outbox.recording(recording.id))
    }

    func testATakeSubmittedBeforeThePauseIsPostedOnceAcrossTheSwitch() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("already sent")]
        let sender = makeSender(outbox, box)
        let recording = try record(outbox)
        sender.take(recording.id, model: nil, agent: nil, attachments: [])
        // The conversation moves on while the message is on its way.
        box.duringSend = { outbox.reassign(from: "ses_a", to: "ses_b") }

        await sender.process(recording.id)
        await sender.flush()

        XCTAssertEqual(box.prompts.map(\.text), ["already sent"])
        XCTAssertNil(outbox.recording(recording.id))
    }

    func testARecordingWithNoSpeechStays() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("  ")]
        let recording = try record(outbox)

        let result = await outbox.deliver(recording.id, using: box.transport)
        XCTAssertEqual(result, .noSpeech)
        XCTAssertEqual(files(recording), ["meta.json", "part-0.m4a"])
    }

    func testARecordingTheBoxNoLongerHasIsRemoved() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.failure(MantaError.storedButUntranscribed(noteID: "n1")), .failure(VoiceRecordingGone())]
        let recording = try record(outbox)

        _ = await outbox.deliver(recording.id, using: box.transport)
        _ = await outbox.deliver(recording.id, using: box.transport)
        XCTAssertTrue(outbox.waiting(sessionId: "ses_a").isEmpty)
        XCTAssertEqual(files(recording), [])
    }

    func testPartsAreJoinedIntoOneUpload() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("both")]
        let recording = try record(outbox, parts: ["one;", "two;"])

        _ = await outbox.deliver(recording.id, using: box.transport)
        XCTAssertEqual(box.uploads.map(\.audio), ["one;two;"])
    }

    func testPartsThatCannotBeJoinedAreAllKept() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.joinFails = true
        let recording = try record(outbox, parts: ["one;", "two;"])

        let result = await outbox.deliver(recording.id, using: box.transport)
        guard case .failed = result else { return XCTFail("expected a failure, got \(result)") }
        XCTAssertEqual(files(recording), ["meta.json", "part-0.m4a", "part-1.m4a"])
        XCTAssertTrue(box.uploads.isEmpty)
    }

    func testDiscardRemovesTheRecordingForGood() async throws {
        let outbox = makeOutbox()
        let recording = try record(outbox)

        XCTAssertTrue(outbox.discard(recording.id))
        XCTAssertTrue(outbox.waiting(sessionId: "ses_a").isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent(recording.id).path))
        XCTAssertTrue(VoiceOutbox(root: root).waiting(sessionId: "ses_a").isEmpty, "not back after a restart")
    }

    func testDiscardingOneLeavesTheOthers() async throws {
        let outbox = makeOutbox()
        let first = try record(outbox, parts: ["first"])
        let second = try record(outbox, parts: ["second"])

        XCTAssertTrue(outbox.discard(first.id))
        XCTAssertEqual(outbox.waiting(sessionId: "ses_a").map(\.id), [second.id])
        XCTAssertEqual(files(second), ["meta.json", "part-0.m4a"])
        XCTAssertEqual(VoiceOutbox(root: root).waiting(sessionId: "ses_a").map(\.id), [second.id])
    }

    /// Starts sending and returns once the box is receiving it.
    private func startSending(_ recording: VoiceRecording, _ outbox: VoiceOutbox,
                              _ box: FakeVoiceBox) async -> Task<VoiceDelivery, Never> {
        let send = Task { await outbox.deliver(recording.id, using: box.transport) }
        while box.uploads.isEmpty { await Task.yield() }
        return send
    }

    func testDiscardDuringAnUploadStopsIt() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("never heard")]
        box.duringUpload = { try await Task.sleep(nanoseconds: 5_000_000_000) }
        let recording = try record(outbox)
        let send = await startSending(recording, outbox, box)

        let started = Date()
        XCTAssertTrue(outbox.discard(recording.id))
        let result = await send.value
        XCTAssertLessThan(Date().timeIntervalSince(started), 4, "the upload was cancelled, not waited out")
        XCTAssertEqual(result, .busy, "nothing to send or report")
        XCTAssertTrue(outbox.waiting(sessionId: "ses_a").isEmpty)
        XCTAssertEqual(files(recording), [])
    }

    func testDiscardBeatsAnUploadTheBoxAlreadyAccepted() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("too late")]
        // The answer is already on its way: cancelling changes nothing.
        box.duringUpload = { try? await Task.sleep(nanoseconds: 100_000_000) }
        let recording = try record(outbox)
        let send = await startSending(recording, outbox, box)

        XCTAssertTrue(outbox.discard(recording.id))
        let result = await send.value
        XCTAssertEqual(result, .busy)
        XCTAssertEqual(files(recording), [])
    }

    func testAFailureArrivingAfterDiscardDoesNotBringItBack() async throws {
        for failure in [offline, MantaError.storedButUntranscribed(noteID: "n1")] {
            let outbox = makeOutbox()
            let box = FakeVoiceBox()
            box.answers = [.failure(failure)]
            box.duringUpload = { try? await Task.sleep(nanoseconds: 100_000_000) }
            let recording = try record(outbox)
            let send = await startSending(recording, outbox, box)

            XCTAssertTrue(outbox.discard(recording.id))
            let result = await send.value
            XCTAssertEqual(result, .busy)
            XCTAssertTrue(outbox.waiting(sessionId: "ses_a").isEmpty)
            XCTAssertEqual(files(recording), [])
        }
    }

    func testDiscardWhileThePartsAreBeingJoinedSendsNothing() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        var joining = false
        box.duringJoin = {
            joining = true
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        let recording = try record(outbox, parts: ["one;", "two;"])
        let send = Task { await outbox.deliver(recording.id, using: box.transport) }
        while !joining { await Task.yield() }

        XCTAssertTrue(outbox.discard(recording.id))
        let result = await send.value
        XCTAssertEqual(result, .busy)
        XCTAssertTrue(box.uploads.isEmpty)
        XCTAssertEqual(files(recording), [])
    }

    func testADraftIsNeverSent() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        let recording = try record(outbox, state: .draft)

        let result = await outbox.deliver(recording.id, using: box.transport)
        XCTAssertEqual(result, .busy)
        XCTAssertTrue(box.uploads.isEmpty)
    }

    func testAHandoffTakesTheWaitingRecordingToTheNewConversation() async throws {
        let outbox = makeOutbox()
        let recording = try record(outbox)
        outbox.reassign(from: "ses_a", to: "ses_b")

        XCTAssertEqual(outbox.waiting(sessionId: "ses_b").map(\.id), [recording.id])
        XCTAssertEqual(VoiceOutbox(root: root).waiting(sessionId: "ses_b").map(\.id), [recording.id])
        // A take still in the old composer when the swap happens lands there too.
        _ = try record(outbox, state: .draft)
        XCTAssertNotNil(outbox.draft(sessionId: "ses_b"))
    }

    /// The chat was handed off while it wasn't open on the phone: the box's
    /// links are all that says which conversation replaced which.
    func testARecordingLeftUnderAReplacedChatShowsInItsSuccessorAfterTwoHandoffs() async throws {
        let outbox = makeOutbox()
        let oldest = try record(outbox) // under ses_a
        var middle = VoiceRecording(id: outbox.newRecordingID(), sessionId: "ses_b", state: .draft)
        middle.segments = []
        try outbox.save(middle)
        var origin = VoiceRecording(id: outbox.newRecordingID(), sessionId: "ses_origin", state: .waiting)
        origin.segments = []
        try outbox.save(origin)

        // ses_origin branched into ses_a, which was handed off to ses_b, then ses_c.
        let previous = HandoffPrevious.entries(lineage: [
            (sessionId: "ses_c", links: HandoffLinks(replaces: "ses_b")),
            (sessionId: "ses_b", links: HandoffLinks(replaces: "ses_a")),
            (sessionId: "ses_a", links: HandoffLinks(branchedFrom: "ses_origin")),
        ])
        outbox.adopt(previous, into: "ses_c")

        XCTAssertEqual(outbox.waiting(sessionId: "ses_c").map(\.id), [oldest.id])
        XCTAssertEqual(outbox.draft(sessionId: "ses_c")?.id, middle.id)
        XCTAssertEqual(outbox.waiting(sessionId: "ses_origin").map(\.id), [origin.id],
                       "a branch origin was not replaced")
        XCTAssertEqual(VoiceOutbox(root: root).waiting(sessionId: "ses_c").map(\.id), [oldest.id])
    }

    func testLeftoversWithoutARecordAreSweptAtStartButUnreadableRecordsAreKept() async throws {
        _ = makeOutbox()
        let orphan = root.appendingPathComponent("orphan")
        let unreadable = root.appendingPathComponent("unreadable")
        for folder in [orphan, unreadable] {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        }
        try Data("half".utf8).write(to: orphan.appendingPathComponent("part-0.m4a"))
        try Data("not json".utf8).write(to: unreadable.appendingPathComponent("meta.json"))

        _ = VoiceOutbox(root: root)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: unreadable.path))
    }
}

@MainActor
final class VoiceSenderTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent("vs-\(UUID().uuidString)")
    private let box = FakeVoiceBox()
    private var paired = "box_a"
    private var voiceOver = false
    private var duringHold: (() -> Void)?
    private var backgroundTime = 0
    private var cannotDelete = false

    private func sender() -> VoiceSender {
        let outbox = VoiceOutbox(root: root, deleteFolder: {
            if self.cannotDelete { throw CocoaError(.fileWriteNoPermission) }
            try FileManager.default.removeItem(at: $0)
        })
        return VoiceSender(outbox: outbox, pairedBox: { self.paired },
                           connect: { $0 == self.paired ? self.box.transport : nil },
                           voiceOver: { self.voiceOver },
                           background: {
                               self.backgroundTime += 1
                               return { self.backgroundTime -= 1 }
                           },
                           hold: { self.duringHold?() })
    }

    private func take(_ sender: VoiceSender, at seconds: TimeInterval = 100) throws -> String {
        let id = sender.outbox.newRecordingID()
        var recording = VoiceRecording(id: id, sessionId: "ses_a", state: .waiting,
                                       createdAt: Date(timeIntervalSince1970: seconds))
        try Data("audio".utf8).write(to: sender.outbox.segmentURL(id, "a.m4a"))
        recording.segments = ["a.m4a"]
        try sender.outbox.save(recording)
        sender.take(id, model: nil, agent: nil, attachments: [])
        return id
    }

    func testItSendsItselfOnceAfterARestartWithItsSpokenTime() async throws {
        let first = sender()
        let id = try take(first)
        box.answers = [.failure(MantaError.transport("offline")), .success("ship it")]
        await first.process(id)

        let restarted = sender()
        await restarted.reconnected()
        await restarted.reconnected()
        XCTAssertEqual(box.prompts.count, 1)
        XCTAssertEqual(box.prompts.first?.spoken, .init(noteId: id, recordedAt: 100_000))
        XCTAssertEqual(box.prompts.first?.delivery, "steer")
    }

    func testAResendReusesTheMessageID() async throws {
        let s = sender()
        let id = try take(s)
        box.answers = [.success("hi")]
        box.sendErrors = [MantaError.transport("lost")]
        await s.process(id)
        await s.flush()
        XCTAssertEqual(box.prompts.count, 2)
        XCTAssertEqual(box.prompts[0].messageID, box.prompts[1].messageID)
    }

    func testAnotherBoxGetsNothing() async throws {
        let s = sender()
        let id = try take(s)
        paired = "box_b"
        await s.reconnected()
        await s.retry(id)
        XCTAssertTrue(box.uploads.isEmpty && box.prompts.isEmpty)
    }

    func testFixDuringTheHoldAndVoiceOverWaitForATap() async throws {
        for useVoiceOver in [false, true] {
            let s = sender()
            let id = try take(s)
            s.watch("ses_a")
            voiceOver = useVoiceOver
            duringHold = useVoiceOver ? nil : { s.waitForTap(id) }
            box.answers = [.success("delete it")]
            box.prompts = []
            await s.process(id)
            await s.reconnected()
            XCTAssertTrue(box.prompts.isEmpty)
            await s.sendNow(id, words: "keep it")
            XCTAssertEqual(box.prompts.map(\.text), ["keep it"])
        }
    }

    func testTryAgainAfterNoWordsSendsTheSameRecording() async throws {
        let s = sender()
        let id = try take(s)
        box.answers = [.success(" "), .success("now heard")]
        await s.process(id)
        await s.reconnected()
        XCTAssertEqual(box.uploads.count, 1, "no words is not retried by itself")
        await s.retry(id)
        XCTAssertEqual(box.prompts.map(\.text), ["now heard"])
    }

    func testARefusalWaitsForTheBoxToComeBack() async throws {
        let s = sender()
        let id = try take(s)
        box.answers = [.success("hi")]
        box.sendErrors = [MantaError.server("opencode sendPrompt 404: gone")]
        await s.process(id)
        await s.flush()
        XCTAssertEqual(box.prompts.count, 1)
        XCTAssertEqual(s.outbox.recording(id)?.error, "Couldn't send: the box refused it (404): gone — tap to retry")
        await s.reconnected()
        XCTAssertEqual(box.prompts.count, 2)
    }

    func testARecordingFromAnEarlierVersionWaitsForRetry() async throws {
        let s = sender()
        let id = try take(s)
        s.outbox.update(id) { $0.boxId = nil }
        box.answers = [.success("old")]
        await s.reconnected()
        XCTAssertTrue(box.uploads.isEmpty)
        await s.retry(id)
        XCTAssertEqual(box.prompts.map(\.text), ["old"])
    }

    func testOnlyADefiniteNoStopsAMessageSendingItself() async throws {
        let cases: [(error: String, stops: Bool)] = [
            ("connect ECONNREFUSED 127.0.0.1:4096", false),
            ("opencode postSynthetic 503: starting", false),
            ("box upgrading", false),
            ("opencode postSynthetic 404: gone", true),
            ("opencode sendPrompt 404: gone", true),
        ]
        for (error, stops) in cases {
            let s = sender()
            let id = try take(s)
            box.answers = [.success("hi")]
            box.prompts = []
            box.sendErrors = [MantaError.server(error)]
            await s.process(id)
            XCTAssertEqual(s.outbox.stuck.contains(id), stops, error)
            if !stops { XCTAssertEqual(s.outbox.recording(id)?.error, "not sent yet — saved on this phone") }
            await s.flush()
            XCTAssertEqual(box.prompts.count, stops ? 1 : 2, error)
            XCTAssertEqual(Set(box.prompts.map(\.messageID)).count, 1, error)
            _ = s.outbox.discard(id)
        }
    }

    func testTwoRoundsAtOnceSendInRecordedOrderEachOnce() async throws {
        let s = sender()
        let older = try take(s, at: 100)
        let newer = try take(s, at: 200)
        box.answers = [.success("one"), .success("two")]
        // The first upload is slow: a second round must not pass it.
        box.duringUpload = { [box] in
            if box.uploads.count == 1 { try await Task.sleep(nanoseconds: 50_000_000) }
        }
        async let reconnected: Void = s.reconnected()
        async let reopened: Void = s.reconnected()
        _ = await (reconnected, reopened)
        XCTAssertEqual(box.prompts.compactMap { $0.spoken?.noteId }, [older, newer])
    }

    func testUploadPauseAndSendHaveBackgroundTime() async throws {
        let s = sender()
        let id = try take(s)
        s.watch("ses_a")
        var during: [Int] = []
        box.answers = [.success("hi")]
        box.duringUpload = { during.append(self.backgroundTime) }
        duringHold = { during.append(self.backgroundTime) }
        box.duringSend = { during.append(self.backgroundTime) }
        await s.process(id)
        XCTAssertEqual(during, [1, 1, 1])
        XCTAssertEqual(backgroundTime, 0, "given back")
    }

    func testDontSendSendsNothingWhenTheFileCannotBeDeleted() async throws {
        let s = sender()
        let id = try take(s)
        s.watch("ses_a")
        cannotDelete = true
        duringHold = { XCTAssertFalse(s.outbox.discard(id)) }
        box.answers = [.success("never")]
        await s.process(id)
        await s.reconnected()
        XCTAssertTrue(box.prompts.isEmpty)
    }

    func testDiscardThatCannotDeleteStopsAReleasedMessageUntilRetry() async throws {
        let s = sender()
        let id = try take(s)
        box.answers = [.success("hi")]
        box.sendErrors = [MantaError.transport("offline")]
        await s.process(id)
        cannotDelete = true
        XCTAssertFalse(s.outbox.discard(id))
        await s.reconnected()
        XCTAssertEqual(box.prompts.count, 1)
        await s.retry(id)
        XCTAssertEqual(box.prompts.count, 2)
    }

    func testSpokenYesNeedsATapUnlessTheBoxSaysThatAnswerIsFree() {
        let caps = BoxCapabilities(ids: ["question-act-1"])
        let free = QuestionAct(confirm: false, option: "Yes")
        XCTAssertFalse(SpokenAnswer.needsTap("Yes", act: free, box: caps))
        XCTAssertTrue(SpokenAnswer.needsTap("No", act: free, box: caps))
        XCTAssertTrue(SpokenAnswer.needsTap("Yes", act: nil, box: caps))
        XCTAssertTrue(SpokenAnswer.needsTap("Yes", act: free, box: BoxCapabilities(ids: [])))
    }
}
