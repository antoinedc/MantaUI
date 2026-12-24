import XCTest
@testable import MantaUI

// The recorder against a fake microphone: what happens to a take on pause, and
// when a call, Siri or an unplugged headset gets in the way. The fake writes each segment's
// bytes where the real one records, so what is kept on disk is observable.

@MainActor
final class FakeCaptureDevice: VoiceCaptureDevice {
    var onInterruption: (() -> Void)?
    var onRouteChange: (() -> Void)?
    var isCapturing = false
    var hasInput = true
    var failNextBegin = false
    /// One entry per segment opened.
    var opened: [URL] = []

    func begin(writingTo url: URL) throws {
        if failNextBegin {
            failNextBegin = false
            throw CocoaError(.fileWriteUnknown)
        }
        opened.append(url)
        try Data("part\(opened.count);".utf8).write(to: url)
        isCapturing = true
    }
    func level() -> Double { 0.5 }
    func end() { isCapturing = false }

    /// The system takes the microphone, then says so.
    func interrupt() {
        isCapturing = false
        onInterruption?()
    }
}

final class RecorderTestClock: @unchecked Sendable {
    var date = Date(timeIntervalSince1970: 1_000)
    func advance(_ seconds: Double) { date += seconds }
}

@MainActor
final class VoiceRecorderTests: XCTestCase {

    private var root: URL!
    private var device: FakeCaptureDevice!
    private var clock: RecorderTestClock!

    private func makeRecorder(keepsInterruptedTakes: Bool = true) -> VoiceRecorder {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("vr-\(UUID().uuidString)")
        device = FakeCaptureDevice()
        clock = RecorderTestClock()
        let clock = clock!
        let recorder = VoiceRecorder(device: device, outbox: VoiceOutbox(root: root),
                                     keepsInterruptedTakes: keepsInterruptedTakes, now: { clock.date })
        recorder.sessionId = "ses_a"
        return recorder
    }

    private func storedFolders() -> [String] {
        (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
    }

    private func contents(_ recording: VoiceRecording, _ recorder: VoiceRecorder) -> [String] {
        recording.segments.map {
            String(decoding: (try? Data(contentsOf: recorder.outbox.url(recording.id, $0))) ?? Data(), as: UTF8.self)
        }
    }

    func testPauseStopsTheMicrophoneAndResumeRecordsANewPart() async throws {
        let recorder = makeRecorder()
        recorder.start()
        recorder.lockTake()
        clock.advance(2)
        recorder.pause()

        XCTAssertEqual(recorder.phase, .paused)
        XCTAssertFalse(device.isCapturing, "nothing said while paused may be recorded")
        XCTAssertEqual(recorder.outbox.draft(sessionId: "ses_a")?.durationMs, 2000)
        XCTAssertTrue(recorder.outbox.waiting(sessionId: "ses_a").isEmpty, "pause sends nothing")

        clock.advance(60)
        recorder.resume()
        XCTAssertEqual(recorder.phase, .recordingLocked)
        XCTAssertTrue(device.isCapturing)
        clock.advance(3)
        let take = try XCTUnwrap(recorder.sendLockedTake())
        XCTAssertEqual(contents(take, recorder), ["part1;", "part2;"])
        XCTAssertEqual(take.durationMs, 5000)
    }

    func testInterruptedHeldTakeIsKeptPausedAndLiftingTheFingerDoesNothing() async {
        let recorder = makeRecorder()
        recorder.start()
        clock.advance(3)
        device.interrupt()

        XCTAssertEqual(recorder.phase, .paused)
        XCTAssertNil(recorder.stop(), "the lifted finger must not send it")
        recorder.commitArmedLock()
        XCTAssertEqual(recorder.phase, .paused, "nor discard it")
        XCTAssertEqual(recorder.outbox.draft(sessionId: "ses_a")?.durationMs, 3000)
        XCTAssertTrue(recorder.outbox.waiting(sessionId: "ses_a").isEmpty, "nothing is sent by itself")
    }

    func testInterruptedLockedTakeIsKeptPaused() async {
        let recorder = makeRecorder()
        recorder.start()
        recorder.lockTake()
        clock.advance(2)
        device.interrupt()

        XCTAssertEqual(recorder.phase, .paused)
        XCTAssertNotNil(recorder.outbox.draft(sessionId: "ses_a"))
        XCTAssertTrue(recorder.outbox.waiting(sessionId: "ses_a").isEmpty)
    }

    func testResumeAfterAnInterruptionRecordsAgainAndTheTakeHasBothParts() async throws {
        let recorder = makeRecorder()
        recorder.start()
        recorder.lockTake()
        clock.advance(2)
        device.interrupt()
        clock.advance(60) // the call: not part of the take
        recorder.resume()

        XCTAssertEqual(recorder.phase, .recordingLocked)
        XCTAssertTrue(device.isCapturing, "resume really records")
        clock.advance(3)
        let take = try XCTUnwrap(recorder.sendLockedTake())
        XCTAssertEqual(contents(take, recorder), ["part1;", "part2;"])
        XCTAssertEqual(take.durationMs, 5000)
    }

    func testResumeThatCannotRecordStaysPausedAndSaysSo() async throws {
        let recorder = makeRecorder()
        recorder.start()
        recorder.lockTake()
        clock.advance(2)
        device.interrupt()
        device.failNextBegin = true
        recorder.resume()

        XCTAssertEqual(recorder.phase, .paused)
        XCTAssertNotNil(recorder.lastError)
        let take = try XCTUnwrap(recorder.sendLockedTake())
        XCTAssertEqual(contents(take, recorder), ["part1;"])
    }

    func testRouteChangeThatLeavesCaptureRunningChangesNothing() async {
        let recorder = makeRecorder()
        recorder.start()
        recorder.lockTake()
        device.onRouteChange?()

        XCTAssertEqual(recorder.phase, .recordingLocked)
        XCTAssertTrue(device.isCapturing)
        XCTAssertEqual(device.opened.count, 1)
    }

    func testRouteChangeThatStopsCaptureKeepsTheTakePaused() async {
        let recorder = makeRecorder()
        recorder.start()
        clock.advance(2)
        device.isCapturing = false
        device.onRouteChange?()

        XCTAssertEqual(recorder.phase, .paused)
        XCTAssertNotNil(recorder.outbox.draft(sessionId: "ses_a"))
    }

    func testRouteChangeThatRemovesTheInputKeepsTheTakePaused() async {
        let recorder = makeRecorder()
        recorder.start()
        clock.advance(2)
        device.hasInput = false
        device.onRouteChange?()

        XCTAssertEqual(recorder.phase, .paused)
    }

    func testCaptureThatStopsWithoutAnyNoticeKeepsTheTakePaused() async {
        let recorder = makeRecorder()
        recorder.start()
        clock.advance(2)
        device.isCapturing = false
        recorder.meterTick()

        XCTAssertEqual(recorder.phase, .paused)
        XCTAssertNotNil(recorder.outbox.draft(sessionId: "ses_a"))
    }

    func testAnInterruptedTakeComesBackAfterARestart() async throws {
        let recorder = makeRecorder()
        recorder.start()
        recorder.lockTake()
        clock.advance(4)
        device.interrupt()

        let restarted = VoiceRecorder(device: FakeCaptureDevice(), outbox: VoiceOutbox(root: root))
        restarted.restore(try XCTUnwrap(restarted.outbox.draft(sessionId: "ses_a")))
        XCTAssertEqual(restarted.phase, .paused)
        XCTAssertEqual(restarted.durationMs, 4000)
        let take = try XCTUnwrap(restarted.sendLockedTake())
        XCTAssertEqual(contents(take, restarted), ["part1;"])
    }

    func testDiscardingAnInterruptedTakeRemovesItsFiles() async {
        let recorder = makeRecorder()
        recorder.start()
        clock.advance(2)
        device.interrupt()
        XCTAssertTrue(recorder.discardLockedTake())

        XCTAssertEqual(storedFolders(), [])
        XCTAssertNil(recorder.outbox.draft(sessionId: "ses_a"))
    }

    func testTooShortTapAndSlideToCancelLeaveNothingBehind() async {
        let recorder = makeRecorder()
        recorder.start()
        clock.advance(0.2)
        XCTAssertNil(recorder.stop())
        XCTAssertEqual(storedFolders(), [])

        recorder.start()
        clock.advance(2)
        recorder.drag(dx: -200, dy: 0)
        XCTAssertNil(recorder.stop())
        XCTAssertEqual(recorder.phase, .idle)
        XCTAssertEqual(storedFolders(), [])
    }

    func testTheCapHandsOverTheTakeToBeSent() async throws {
        let recorder = makeRecorder()
        recorder.start()
        recorder.lockTake()
        clock.advance(Double(Waveform.Constants.maxDurationMs) / 1000)
        recorder.meterTick()

        XCTAssertEqual(recorder.phase, .idle)
        let take = try XCTUnwrap(recorder.cappedTake)
        XCTAssertEqual(recorder.outbox.waiting(sessionId: "ses_a").map(\.id), [take.id])
    }

    func testTerminalDictationStillDropsAnInterruptedTake() async {
        let recorder = makeRecorder(keepsInterruptedTakes: false)
        recorder.start()
        clock.advance(2)
        device.interrupt()

        XCTAssertEqual(recorder.phase, .idle)
        XCTAssertEqual(storedFolders(), [])
    }
}
