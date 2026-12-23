#if canImport(Combine)
import Combine
#endif
import Foundation

// ===========================================================================
// The recordings the box has not confirmed yet, on the phone's disk.
//
// One folder per recording under Application Support (never the temporary
// directory): the audio segments plus `meta.json`. A folder is removed once the
// box has the recording and its words, or the user discards it. Protected while
// the phone is locked and excluded from backup.
//
// Foundation-only, so it is unit-tested on Linux (Package.swift).
// ===========================================================================

struct VoiceRecording: Codable, Equatable, Identifiable, Sendable {
    enum State: String, Codable, Sendable {
        /// Paused by an interruption; the user has not chosen send or discard.
        case draft
        /// Sent by the user; the box has not confirmed it.
        case waiting
    }

    /// 32 hex characters. Also the box's note id, so a resend stores one copy.
    let id: String
    var sessionId: String
    var state: State
    var createdAt = Date()
    var durationMs = 0
    /// Quantized levels, one per meter tick.
    var samples: [UInt8] = []
    /// Audio file names inside the recording's folder, in order.
    var segments: [String] = []
    /// Set once the box holds the audio but could not transcribe it.
    var noteID: String?
    /// Why it is still waiting; nil while it is being sent.
    var error: String?

    var peaks: [UInt8] {
        Waveform.downsamplePeaks(samples.map { Double($0) / 255 }, max: Waveform.Constants.maxStoredPeaks)
    }
}

/// What sending needs from the box and the audio stack.
struct VoiceTransport: Sendable {
    /// Store and transcribe; returns the transcript.
    let upload: @Sendable (_ recording: VoiceRecording, _ audio: Data) async throws -> String
    /// Transcribe audio the box already has.
    let transcribe: @Sendable (_ noteID: String) async throws -> String
    let join: @Sendable (_ parts: [URL], _ output: URL) async throws -> Void
}

/// The box no longer has a note it had stored (expired or removed).
struct VoiceRecordingGone: Error {}

enum VoiceDelivery: Equatable {
    case transcript(String)
    case noSpeech
    case failed(String)
    /// Nothing to report: already being sent, not something to send, or
    /// discarded while it was being sent.
    case busy
}

@MainActor
final class VoiceOutbox {
    static let shared = VoiceOutbox(root: FileManager.default
        .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("VoiceRecordings", isDirectory: true))

    #if canImport(Combine)
    @Published
    #endif
    private(set) var recordings: [VoiceRecording] = []

    private let root: URL
    /// Sends under way, so a Discard can stop one.
    private var sending: [String: Task<String, Error>] = [:]
    /// Conversations replaced by another one (clear, handoff), old → new.
    private var moved: [String: String] = [:]

    init(root: URL) {
        self.root = root
        load()
    }

    func draft(sessionId: String) -> VoiceRecording? {
        recordings.first { $0.sessionId == sessionId && $0.state == .draft }
    }

    func waiting(sessionId: String) -> [VoiceRecording] {
        recordings.filter { $0.sessionId == sessionId && $0.state == .waiting }
    }

    func newRecordingID() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    func url(_ id: String, _ name: String) -> URL {
        root.appendingPathComponent(id, isDirectory: true).appendingPathComponent(name)
    }

    /// Where a new audio segment goes; creates the protected folder.
    func segmentURL(_ id: String, _ name: String) throws -> URL {
        try makeFolder(id)
        return url(id, name)
    }

    /// Keeps the recording in memory even when the disk write throws, so it can
    /// still be sent.
    func save(_ recording: VoiceRecording) throws {
        var recording = recording
        if let successor = moved[recording.sessionId] { recording.sessionId = successor }
        if let index = recordings.firstIndex(where: { $0.id == recording.id }) {
            recordings[index] = recording
        } else {
            recordings.append(recording)
        }
        try makeFolder(recording.id)
        var options: Data.WritingOptions = [.atomic]
        #if os(iOS)
        options.insert(.completeFileProtectionUnlessOpen)
        #endif
        try JSONEncoder().encode(recording).write(to: url(recording.id, "meta.json"), options: options)
    }

    func remove(_ id: String) {
        recordings.removeAll { $0.id == id }
        try? FileManager.default.removeItem(at: root.appendingPathComponent(id, isDirectory: true))
    }

    /// The conversation `old` is now `new`: its recordings go with it.
    func reassign(from old: String, to new: String) {
        for (key, value) in moved where value == old { moved[key] = new }
        moved[old] = new
        for recording in recordings where recording.sessionId == old {
            // A failed write leaves it under the old id on disk; memory is moved.
            try? save(recording)
        }
    }

    /// Bring over what was left under the conversations `sessionId` replaced
    /// (handoffs that happened while the chat wasn't open here). A branch origin
    /// is still its own conversation.
    func adopt(_ previous: [HandoffPreviousEntry], into sessionId: String) {
        for entry in previous where entry.kind == .predecessor {
            reassign(from: entry.sessionId, to: sessionId)
        }
    }

    /// The audio of a single-segment recording, removing it from the phone
    /// (terminal dictation, which keeps nothing).
    func takeAudio(_ recording: VoiceRecording) -> Data? {
        defer { remove(recording.id) }
        guard let name = recording.segments.first else { return nil }
        return try? Data(contentsOf: url(recording.id, name))
    }

    /// The user's Discard: stops a send under way and deletes the audio and its
    /// record. False when the files couldn't be deleted (the row stays).
    func discard(_ id: String) -> Bool {
        sending[id]?.cancel()
        do {
            try FileManager.default.removeItem(at: root.appendingPathComponent(id, isDirectory: true))
        } catch CocoaError.fileNoSuchFile {
            // Never reached the disk.
        } catch {
            return false
        }
        recordings.removeAll { $0.id == id }
        return true
    }

    /// Send a waiting recording. It leaves the phone only once the box has it.
    func deliver(_ id: String, using transport: VoiceTransport) async -> VoiceDelivery {
        guard sending[id] == nil,
              var recording = recordings.first(where: { $0.id == id }),
              recording.state == .waiting else { return .busy }
        recording.error = nil
        keep(recording)
        let send = Task { [recording] in try await self.transcript(of: recording, using: transport) }
        sending[id] = send
        defer { sending[id] = nil }

        do {
            // A transcript means the box has it, even if Discard came meanwhile.
            let transcript = try await send.value
            remove(id)
            let words = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            return words.isEmpty ? .noSpeech : .transcript(words)
        } catch {
            // Discarded meanwhile: it must not be saved again.
            guard var recording = recordings.first(where: { $0.id == id }) else {
                remove(id)
                return .busy
            }
            return failed(&recording, error)
        }
    }

    private struct AudioMissing: Error {}

    private func transcript(of recording: VoiceRecording, using transport: VoiceTransport) async throws -> String {
        var recording = recording
        let id = recording.id
        if let noteID = recording.noteID {
            return try await transport.transcribe(noteID)
        }
        if recording.segments.count > 1 {
            let joined = "joined-\(newRecordingID()).m4a"
            let parts = recording.segments
            try await transport.join(parts.map { url(id, $0) }, url(id, joined))
            try Task.checkCancellation()
            recording.segments = [joined]
            try save(recording)
            delete(parts, of: id)
        }
        try Task.checkCancellation()
        guard let name = recording.segments.first,
              FileManager.default.fileExists(atPath: url(id, name).path) else { throw AudioMissing() }
        return try await transport.upload(recording, Data(contentsOf: url(id, name)))
    }

    /// What a failed send leaves behind.
    private func failed(_ recording: inout VoiceRecording, _ error: Error) -> VoiceDelivery {
        switch error {
        case MantaError.storedButUntranscribed(let noteID) where recording.noteID != nil || !noteID.isEmpty:
            // The box has the audio; only the words are still missing.
            recording.noteID = recording.noteID ?? noteID
            delete(recording.segments, of: recording.id)
            recording.segments = []
            recording.error = "transcription failed"
            keep(recording)
            return .failed("Transcription failed")
        case is VoiceRecordingGone:
            remove(recording.id)
            return .failed("The box no longer has this recording")
        case is AudioMissing:
            remove(recording.id)
            return .failed("The recording's audio is missing from this phone")
        default:
            let stored = recording.noteID != nil
            recording.error = stored ? "transcription failed" : "upload failed — saved on this phone"
            keep(recording)
            return .failed(stored ? "Retry failed — check the connection"
                                  : "Couldn't send the recording — it's saved on this phone")
        }
    }

    /// Update a recording already on disk. A failed write leaves the previous
    /// record there, which still restores it.
    private func keep(_ recording: VoiceRecording) {
        try? save(recording)
    }

    private func delete(_ names: [String], of id: String) {
        for name in names { try? FileManager.default.removeItem(at: url(id, name)) }
    }

    private func makeFolder(_ id: String) throws {
        var attributes: [FileAttributeKey: Any] = [:]
        #if os(iOS)
        // Files created inside inherit it; an open recording keeps writing
        // if the phone locks.
        attributes[.protectionKey] = FileProtectionType.completeUnlessOpen
        #endif
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent(id, isDirectory: true),
            withIntermediateDirectories: true, attributes: attributes)
        #if canImport(Darwin)
        var excluded = root
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try excluded.setResourceValues(values)
        #endif
    }

    /// Runs once, before anything can be recording: a folder with no record is
    /// what a kill mid-capture leaves (unplayable), so it goes. A record that
    /// cannot be read is left alone.
    private func load() {
        let manager = FileManager.default
        for id in (try? manager.contentsOfDirectory(atPath: root.path)) ?? [] {
            let meta = url(id, "meta.json")
            guard manager.fileExists(atPath: meta.path) else {
                try? manager.removeItem(at: root.appendingPathComponent(id))
                continue
            }
            guard let data = try? Data(contentsOf: meta),
                  var recording = try? JSONDecoder().decode(VoiceRecording.self, from: data) else { continue }
            if recording.state == .waiting, recording.error == nil {
                recording.error = "not sent yet — saved on this phone"
            }
            recordings.append(recording)
        }
        recordings.sort { $0.createdAt < $1.createdAt }
    }
}

#if canImport(Combine)
extension VoiceOutbox: ObservableObject {}
#endif
