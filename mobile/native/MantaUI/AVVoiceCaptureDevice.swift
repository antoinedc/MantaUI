import AVFoundation
import Foundation
import UIKit

// The AVFoundation half of voice capture: the real microphone behind
// `VoiceCaptureDevice`, the permission gate, joining a take's segments, and
// the box behind `VoiceTransport`.

@MainActor
final class AVVoiceCaptureDevice: VoiceCaptureDevice {
    var onInterruption: (() -> Void)?
    var onRouteChange: (() -> Void)?

    private var recorder: AVAudioRecorder?
    private var observers: [NSObjectProtocol] = []

    var isCapturing: Bool { recorder?.isRecording ?? false }
    var hasInput: Bool { !AVAudioSession.sharedInstance().currentRoute.inputs.isEmpty }

    func begin(writingTo url: URL) throws {
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 48000,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .default)
        try session.setActive(true)

        let recorder = try AVAudioRecorder(url: url, settings: settings)
        // Metering is REQUIRED for the waveform — no amplitude data otherwise.
        recorder.isMeteringEnabled = true
        guard recorder.record() else {
            deactivateSession()
            throw CocoaError(.fileWriteUnknown)
        }
        self.recorder = recorder
        observe()
    }

    func level() -> Double {
        guard let recorder else { return 0 }
        recorder.updateMeters()
        let peakDB = Double(recorder.peakPower(forChannel: 0))
        return min(1, max(0, pow(10, peakDB / 20)))
    }

    func end() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        recorder?.stop()
        recorder = nil
        deactivateSession()
    }

    private func deactivateSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Only the START of an interruption counts; its end must change nothing.
    nonisolated static func isInterruptionStart(_ userInfo: [AnyHashable: Any]?) -> Bool {
        let raw = userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        return raw == AVAudioSession.InterruptionType.began.rawValue
    }

    private func observe() {
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                guard AVVoiceCaptureDevice.isInterruptionStart(note.userInfo) else { return }
                Task { @MainActor in self?.onInterruption?() }
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.onRouteChange?() }
            },
        ]
    }
}

extension VoiceRecorder {
    convenience init(outbox: VoiceOutbox = .shared, keepsInterruptedTakes: Bool = true) {
        self.init(device: AVVoiceCaptureDevice(), outbox: outbox,
                  keepsInterruptedTakes: keepsInterruptedTakes)
    }

    /// Request mic permission the first time it is pressed. Returns true only
    /// when granted. Must be called before `start()`.
    func requestPermission() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        case .undetermined:
            return await withCheckedContinuation { continuation in
                AVAudioApplication.requestRecordPermission { granted in
                    continuation.resume(returning: granted)
                }
            }
        @unknown default:
            return false
        }
    }
}

enum VoiceAudioJoiner {
    /// Concatenate the segments of one take into a single `.m4a`.
    static func join(_ parts: [URL], into output: URL) async throws {
        let composition = AVMutableComposition()
        guard let track = composition.addMutableTrack(
            withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            throw CocoaError(.fileWriteUnknown)
        }
        var cursor = CMTime.zero
        for part in parts {
            let asset = AVURLAsset(url: part)
            guard let source = try await asset.loadTracks(withMediaType: .audio).first else { continue }
            let range = try await source.load(.timeRange)
            try track.insertTimeRange(range, of: source, at: cursor)
            cursor = CMTimeAdd(cursor, range.duration)
        }
        guard cursor > .zero,
              let export = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetAppleM4A) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try await export.export(to: output, as: .m4a)
    }
}

extension MantaAPIClient {
    /// The paired box's identity, address and credential, read together and fixed: a re-pair
    /// during a request can't send the new credential to the old address.
    static func paired(session: URLSession = .shared) -> (boxId: String, api: MantaAPIClient, box: BoxBinding)? {
        guard let creds = try? KeychainCredentialStore.shared.load(),
              let url = URL(string: creds.serverUrl) else { return nil }
        let token = creds.boxToken
        let box = BoxBinding(boxId: creds.boxId, isPaired: { (try? KeychainCredentialStore.shared.load()) == creds })
        return (creds.boxId, MantaAPIClient(serverURL: url, tokenProvider: { token }, session: session), box)
    }
}

extension VoiceSender {
    static let shared = VoiceSender(
        outbox: .shared,
        pairedBox: { KeychainCredentialStore.shared.boxId },
        connect: { boxId in
            // URL and token are fixed here, so a box switch can't redirect a send.
            guard let bound = MantaAPIClient.paired(), bound.boxId == boxId else { return nil }
            let api = bound.api
            let box = bound.box
            var transport = VoiceTransport.box(api)
            transport.conversation = { @MainActor slug in
                try await TalkConversationCache.sessionId(boxId: boxId, key: slug ?? "manta") {
                    try await TalkConversations.open(TalkTarget(slug: slug), api: api, box: box).sessionId
                }
            }
            return transport.bound(to: box)
        },
        voiceOver: { UIAccessibility.isVoiceOverRunning },
        background: {
            let time = VoiceBackgroundTime()
            return { time.end() }
        })
}

extension AnswerSender {
    static let shared = AnswerSender(
        outbox: .shared,
        pairedBox: { KeychainCredentialStore.shared.boxId },
        connect: { boxId in
            guard let bound = MantaAPIClient.paired(), bound.boxId == boxId else { return nil }
            let api = bound.api
            return HomeAPI.box { api }.bound(to: bound.box)
        })
}

/// Time to finish a send after the phone is locked. Ended when the work is done
/// or when iOS says it is up, whichever comes first.
@MainActor
private final class VoiceBackgroundTime {
    private var id: UIBackgroundTaskIdentifier = .invalid

    init() {
        id = UIApplication.shared.beginBackgroundTask(withName: "send-voice") { [weak self] in
            MainActor.assumeIsolated { self?.end() }
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

extension VoiceTransport {
    static func box(_ api: MantaAPIClient) -> VoiceTransport {
        VoiceTransport(
            upload: { recording, audio in
                try await api.uploadVoiceNote(
                    sessionId: recording.sessionId, noteID: recording.id, audio: audio,
                    mime: "audio/mp4", durationMs: recording.durationMs, peaks: recording.peaks
                ).transcript
            },
            transcribe: { try await api.retryVoiceNote(id: $0).transcript },
            join: { try await VoiceAudioJoiner.join($0, into: $1) },
            send: { try await api.sendPrompt($0) })
    }
}
