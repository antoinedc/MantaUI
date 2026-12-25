#if canImport(Combine)
import Combine
#endif
import Foundation

// ===========================================================================
// Voice capture (BET-1027) — the metering recorder built around the pure
// gesture machine (`VoiceGesture.swift`) and the shared waveform maths
// (`Waveform.swift`).
//
// The recording AND transcription live on the box (Groq via `voice:transcribe`)
// — the device's only job here is to capture the audio, sample its amplitude
// into the shared peak contract, and hand the bytes over, exactly as the
// desktop does. This file owns the take + the
// amplitude metering; it does NOT transcribe.
//
// The mime is `audio/mp4`: iOS records AAC-in-.m4a via AVAudioRecorder, the
// only sane container on Apple platforms.
//
// A take is written into the `VoiceOutbox` as it goes. Pause, or an
// interruption, closes the current segment and releases the microphone; resume
// opens a new segment, and the segments are joined when it is sent.
//
// Foundation-only (the microphone is behind `VoiceCaptureDevice`, implemented
// in AVVoiceCaptureDevice.swift), so it is unit-tested on Linux too.
// ===========================================================================

/// The microphone, as the recorder needs it.
@MainActor
protocol VoiceCaptureDevice: AnyObject {
    /// The system took the audio session (call, Siri, alarm). Start only.
    var onInterruption: (() -> Void)? { get set }
    var onRouteChange: (() -> Void)? { get set }
    var isCapturing: Bool { get }
    var hasInput: Bool { get }
    func begin(writingTo url: URL) throws
    /// Current linear level, `0...1`.
    func level() -> Double
    /// Stop and finalize the file.
    func end()
}

@MainActor
final class VoiceRecorder {

    /// The current gesture phase (the machine's own `VoicePhase`), so the
    /// recording UI can render held/locked/paused/cancelling surfaces.
    #if canImport(Combine)
    @Published
    #endif
    private(set) var phase: VoicePhase = .idle

    /// The live meter tail — the last `VOICE_LIVE_WINDOW_BARS` quantized
    /// samples. NOT renormalised (see `Waveform.normalizeForDisplay` doc — the
    /// live meter pins its ceiling at 1.0 on purpose).
    #if canImport(Combine)
    @Published
    #endif
    private(set) var livePeaks: [UInt8] = []

    /// Elapsed recording time in ms, with paused time excluded (decision #5).
    #if canImport(Combine)
    @Published
    #endif
    private(set) var durationMs: Int = 0

    /// Whether capture is actively running (the take is live on the mic).
    var isRecording: Bool {
        phase == .recordingHeld || phase == .lockArmed || phase == .recordingLocked
    }

    /// A take with a finger down on it (both armed states included).
    var isHeld: Bool { phase == .recordingHeld || phase == .cancelling || phase == .lockArmed }

    /// A take that no longer needs the finger: the hands-free bar owns it.
    var isHandsFree: Bool { phase == .recordingLocked || phase == .paused }

    /// The haptic the machine just asked the UI to play (arm / lock /
    /// cancelArmed / send). The recorder computes it from the machine's output
    /// but never plays it — the VIEW plays the haptic it describes, so the view
    /// chooses nothing on its own (BET-1028: "Fire the haptics the machine
    /// asks for; the view chooses no haptics itself"). Cleared by
    /// `consumeHaptic()` once fired.
    #if canImport(Combine)
    @Published
    #endif
    private(set) var haptic: VoiceHaptic?

    /// Last non-phase error surfaced to the UI (e.g. a denied permission).
    #if canImport(Combine)
    @Published
    #endif
    private(set) var lastError: String?

    /// A take the hard cap finished, waiting to be sent.
    #if canImport(Combine)
    @Published
    #endif
    private(set) var cappedTake: VoiceRecording?

    /// The conversation new takes belong to.
    var sessionId = ""

    let outbox: VoiceOutbox
    private let device: VoiceCaptureDevice
    /// False for terminal dictation, which has no paused bar: an interrupted
    /// take is dropped there.
    private let keepsInterruptedTakes: Bool
    private let now: () -> Date
    private var take: VoiceRecording?
    /// File name of the segment being recorded; nil once it is closed.
    private var openSegment: String?
    private var meterTimer: Timer?

    // Timekeeping (decision #5: paused time never counts toward the cap).
    private var segmentStart: Date?
    private var accumulatedMs: Int = 0

    // Levels (one every VOICE_SAMPLE_INTERVAL_MS).
    private var samples: [UInt8] = []

    // Guards: a stop arriving twice must not double-fire; pause must not double.
    private var stopRequested = false

    init(device: VoiceCaptureDevice, outbox: VoiceOutbox,
         keepsInterruptedTakes: Bool = true, now: @escaping () -> Date = { Date() }) {
        self.device = device
        self.outbox = outbox
        self.keepsInterruptedTakes = keepsInterruptedTakes
        self.now = now
        device.onInterruption = { [weak self] in self?.interrupt() }
        device.onRouteChange = { [weak self] in self?.routeChanged() }
    }

    // MARK: - Capture lifecycle

    /// Begin capturing. Call `requestPermission()` first; start() is a no-op
    /// when a take is already in flight.
    func start() {
        guard phase == .idle else { return }

        // Recording starts on PRESS (decision #4); the machine arms the take.
        let (nextPhase, effect) = VoiceGesture.transition(
            currentPhase: phase, input: .press, elapsedMs: 0)
        phase = nextPhase
        publishHaptic(effect)

        stopRequested = false
        cappedTake = nil
        accumulatedMs = 0
        durationMs = 0
        samples = []
        take = VoiceRecording(id: outbox.newRecordingID(), sessionId: sessionId, state: .draft)

        do {
            try beginSegment()
            startMetering()
        } catch {
            lastError = "Couldn't start recording"
            reset()
        }
    }

    /// Recording with no finger on the mic (VoiceOver, Reply): straight to the hands-free bar.
    func startHandsFree() {
        guard phase == .idle else { return }
        start()
        lockTake()
    }

    /// The finger lifted on a held take. Returns the take to send; nil for a
    /// too-short press (an accidental tap — silent, decision #7) or a cancelled
    /// take. A paused take is left alone: the bar owns it.
    @discardableResult
    func stop() -> VoiceRecording? {
        guard !stopRequested else { return nil }
        stopRequested = true
        defer { stopRequested = false }

        // The cap may have finished the take mid-hold (decision #6).
        if let capped = cappedTake {
            cappedTake = nil
            return capped
        }
        guard phase == .recordingHeld || phase == .cancelling else { return nil }

        let (_next, effect) = VoiceGesture.transition(
            currentPhase: phase, input: .release, elapsedMs: currentElapsedMs())
        publishHaptic(effect)

        switch effect {
        case .send:
            return finalizeTake()
        default:
            // Too short (silent mis-tap) or cancelled.
            reset()
            return nil
        }
    }

    /// The shared tail of every send path: close the file, mark the take as
    /// waiting for the box, and reset. `nil` only when nothing was captured
    /// (treated as "no speech", not an error).
    private func finalizeTake() -> VoiceRecording? {
        let elapsed = currentElapsedMs()
        endSegment()
        guard var finished = take, !finished.segments.isEmpty else {
            reset()
            return nil
        }
        finished.state = .waiting
        finished.durationMs = elapsed
        finished.samples = samples
        persist(finished)
        take = nil // the outbox owns it now; reset() must not remove it
        publishHaptic(.send)
        reset()
        return finished
    }

    /// The system, the route or the app stopped capture: keep the take in the
    /// paused hands-free bar, whether it was held or locked. Never sends.
    func interrupt() {
        guard phase != .idle else { return }
        guard keepsInterruptedTakes else {
            reset()
            return
        }
        let (next, _) = VoiceGesture.transition(
            currentPhase: phase, input: .interrupted, elapsedMs: currentElapsedMs())
        holdTake(in: next, nothingCaptured: "Recording was interrupted before anything was captured")
    }

    /// Stop the microphone and keep what was captured, in the given phase.
    private func holdTake(in next: VoicePhase, nothingCaptured: String) {
        accumulatedMs = currentElapsedMs()
        segmentStart = nil
        meterTimer?.invalidate()
        meterTimer = nil
        endSegment()
        guard var kept = take, !kept.segments.isEmpty else {
            reset()
            lastError = nothingCaptured
            return
        }
        kept.durationMs = accumulatedMs
        kept.samples = samples
        take = kept
        durationMs = accumulatedMs
        phase = next
        persist(kept)
    }

    /// A route change ends nothing by itself; only capture really stopping does.
    private func routeChanged() {
        guard openSegment != nil else { return }
        if !device.isCapturing || !device.hasInput { interrupt() }
    }

    /// Bring back a take the app was closed on, as it was: paused.
    func restore(_ recording: VoiceRecording) {
        guard phase == .idle, recording.state == .draft else { return }
        take = recording
        sessionId = recording.sessionId
        samples = recording.samples
        accumulatedMs = recording.durationMs
        durationMs = recording.durationMs
        livePeaks = Array(samples.suffix(Waveform.Constants.liveWindowBars))
        phase = .paused
    }

    private func beginSegment() throws {
        guard let take else { return }
        let name = "part-\(take.segments.count).m4a"
        try device.begin(writingTo: outbox.segmentURL(take.id, name))
        openSegment = name
        segmentStart = now()
        lastError = nil
    }

    private func endSegment() {
        guard let name = openSegment, let id = take?.id else { return }
        device.end()
        openSegment = nil
        let attributes = try? FileManager.default.attributesOfItem(atPath: outbox.url(id, name).path)
        if let size = attributes?[.size] as? NSNumber, size.intValue > 0 { take?.segments.append(name) }
    }

    private func persist(_ recording: VoiceRecording) {
        do {
            try outbox.save(recording)
        } catch {
            lastError = "Couldn't save the recording on this phone"
        }
    }

    /// Feed a drag translation from the held surface to the machine (BET-1028
    /// slide-to-cancel / slide-up-to-lock). Only meaningful while the take is
    /// held or cancelling; locked takes ignore drags. Returns the effect so the
    /// view can play the haptic the machine asked for.
    @discardableResult
    func drag(dx: Double, dy: Double, isRTL: Bool = false) -> VoiceEffect {
        guard phase == .recordingHeld || phase == .cancelling || phase == .lockArmed else { return .none }
        let (next, effect) = VoiceGesture.transition(
            currentPhase: phase, input: .drag(dx: dx, dy: dy),
            elapsedMs: currentElapsedMs(), isRTL: isRTL)
        phase = next
        publishHaptic(effect)
        return effect
    }

    /// Lock a held take into the hands-free bar (decision #5/#6): a press that
    /// ended under the hold threshold is a tap and locks rather than sending.
    /// Feeds the machine's `.tapLock`; a locked take keeps recording hands-free.
    func lockTake() {
        let (next, effect) = VoiceGesture.transition(
            currentPhase: phase, input: .tapLock, elapsedMs: currentElapsedMs())
        publishHaptic(effect)
        guard next != phase else { return }
        phase = next
    }

    /// Commit an ARMED lock: the finger left the screen at the top of the lock
    /// lane, so the take goes hands-free rather than being sent. The mirror of a
    /// release while `.cancelling`, which discards — the drag ARMS, the release
    /// COMMITS.
    func commitArmedLock() {
        guard phase == .lockArmed else { return }
        let (next, effect) = VoiceGesture.transition(
            currentPhase: phase, input: .release, elapsedMs: currentElapsedMs())
        publishHaptic(effect)
        phase = next
    }

    /// Locked-bar send: feed the machine's `.tapSend` and return the take.
    @discardableResult
    func sendLockedTake() -> VoiceRecording? {
        guard phase == .recordingLocked || phase == .paused else { return nil }
        let (next, effect) = VoiceGesture.transition(
            currentPhase: phase, input: .tapSend, elapsedMs: currentElapsedMs())
        publishHaptic(effect)
        guard next == .idle else { return nil }
        return finalizeTake()
    }

    /// Locked-bar discard: feed the machine's `.tapDiscard` and reset. Returns
    /// whether the take was actually discarded (false when no live take).
    @discardableResult
    func discardLockedTake() -> Bool {
        guard phase == .recordingLocked || phase == .paused else { return false }
        let (next, _effect) = VoiceGesture.transition(
            currentPhase: phase, input: .tapDiscard, elapsedMs: currentElapsedMs())
        guard next == .idle else { return false }
        reset()
        return true
    }

    /// Clear the published haptic after the view has played it, so a later
    /// identical haptic still fires its `.onChange`.
    func consumeHaptic() {
        haptic = nil
    }

    /// Pause an active locked take (the sibling locked-bar UI). The microphone
    /// stops, and paused time is frozen out of the elapsed clock (decision #5).
    func pause() {
        guard phase == .recordingLocked else { return }
        let (nextPhase, _) = VoiceGesture.transition(
            currentPhase: phase, input: .tapPause, elapsedMs: currentElapsedMs())
        guard nextPhase == .paused else { return }
        holdTake(in: nextPhase, nothingCaptured: "Nothing was recorded before the pause")
    }

    /// Resume a paused take, re-basing the time origin so the paused interval
    /// never counts toward the cap. A paused take's file is closed, so capture
    /// continues in a new segment.
    func resume() {
        guard phase == .paused else { return }
        let (nextPhase, _) = VoiceGesture.transition(
            currentPhase: phase, input: .tapResume, elapsedMs: currentElapsedMs())
        guard nextPhase == .recordingLocked else { return }
        do {
            try beginSegment()
        } catch {
            lastError = "Couldn't resume — send or discard what you have"
            return
        }
        phase = .recordingLocked
        startMetering()
    }

    func clearError() {
        lastError = nil
    }

    func consumeCappedTake() {
        cappedTake = nil
    }

    /// Publish the machine's haptic intent (arm / lock / cancelArmed / send).
    /// The recorder never plays a haptic — the view does, from the value the
    /// machine produced.
    private func publishHaptic(_ effect: VoiceEffect) {
        switch effect {
        case .haptic(let h): haptic = h
        case .send: haptic = .send
        case .none, .discard: break
        }
    }

    // MARK: - Metering

    private func currentElapsedMs() -> Int {
        if let start = segmentStart {
            return accumulatedMs + Int(now().timeIntervalSince(start) * 1000)
        }
        return accumulatedMs
    }

    private func startMetering() {
        meterTimer?.invalidate()
        let timer = Timer(timeInterval: Double(Waveform.Constants.sampleIntervalMs) / 1000.0, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.meterTick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        meterTimer = timer
    }

    func meterTick() {
        // Paused or idle: no accumulation (paused time never counts).
        guard segmentStart != nil else { return }
        // Capture that stopped without a notification is an interruption too.
        guard device.isCapturing else {
            interrupt()
            return
        }
        let elapsed = currentElapsedMs()
        durationMs = elapsed
        samples.append(Waveform.quantizePeak(device.level()))
        livePeaks = Array(samples.suffix(Waveform.Constants.liveWindowBars))

        // Let the machine observe elapsed time so the hard cap auto-sends.
        let (_next, effect) = VoiceGesture.transition(
            currentPhase: phase, input: .tick, elapsedMs: elapsed)
        if effect == .send {
            cappedTake = finalizeTake()
        }
    }

    // MARK: - Teardown

    /// Drop whatever take is left (its files too) and go idle.
    private func reset() {
        meterTimer?.invalidate()
        meterTimer = nil
        if openSegment != nil { device.end() }
        openSegment = nil
        if let take { outbox.remove(take.id) }
        take = nil
        segmentStart = nil
        accumulatedMs = 0
        durationMs = 0
        samples = []
        livePeaks = []
        haptic = nil
        phase = .idle
    }
}

#if canImport(Combine)
extension VoiceRecorder: ObservableObject {}
#endif
