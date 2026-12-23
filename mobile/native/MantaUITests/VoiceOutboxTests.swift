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
            })
    }

    private func upload(_ recording: VoiceRecording, _ audio: Data) throws -> String {
        uploads.append((recording.id, recording.sessionId, String(decoding: audio, as: UTF8.self)))
        return try answers.removeFirst().get()
    }
    private func transcribe(_ noteID: String) throws -> String {
        retried.append(noteID)
        return try answers.removeFirst().get()
    }
    private func join(_ parts: [URL], _ output: URL) throws {
        if joinFails { throw CocoaError(.fileWriteUnknown) }
        var all = Data()
        for part in parts { all.append(try Data(contentsOf: part)) }
        try all.write(to: output)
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
        XCTAssertTrue(outbox.waiting(sessionId: "ses_a").isEmpty)
        XCTAssertEqual(files(recording), [], "removed once the box has it")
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
        XCTAssertEqual(files(recording), [])
    }

    func testARecordingWithNoSpeechIsCleanedUp() async throws {
        let outbox = makeOutbox()
        let box = FakeVoiceBox()
        box.answers = [.success("  ")]
        let recording = try record(outbox)

        let result = await outbox.deliver(recording.id, using: box.transport)
        XCTAssertEqual(result, .noSpeech)
        XCTAssertEqual(files(recording), [])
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
