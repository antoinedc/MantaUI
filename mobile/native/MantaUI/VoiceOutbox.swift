#if canImport(Combine)
import Combine
#endif
import Foundation

// ===========================================================================
// The voice messages not sent yet, on the phone's disk.
//
// One folder per recording under Application Support (never the temporary
// directory): the audio segments plus `meta.json`. A folder is removed once the
// box has confirmed the message with its words, or the user discards it.
// Protected while the phone is locked and excluded from backup.
//
// `VoiceOutbox` keeps them and does one step at a time (words from the box, then
// the message); `VoiceSender` decides when each step happens.
//
// Answers to questions (tapped, typed or spoken) are records here too, each
// kept until its box says what became of it; `AnswerSender` sends those.
//
// Foundation-only, so it is unit-tested on Linux (Package.swift).
// ===========================================================================

struct VoiceRecording: Codable, Equatable, Identifiable, Sendable {
    enum State: String, Codable, Sendable {
        /// Paused (by the user or an interruption); not yet sent or discarded.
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
    /// The box it was recorded for; it is sent nowhere else. nil: kept by an
    /// earlier version, so only the user's Retry sends it.
    var boxId: String?
    /// What the box heard.
    var words: String?
    /// The box heard no words.
    var unheard: Bool?
    /// Never sends by itself: the user tapped Fix, or VoiceOver is on.
    var needsTap: Bool?
    /// Ended while the composer was paused: its words go to the draft and it is never posted.
    var toDraft: Bool?
    /// The message's id, set when it is released to be sent; every resend reuses it.
    var messageID: String?
    var model: SendPromptInput.Model?
    var agent: String?
    var attachments: [SendPromptInput.Attachment]?

    /// The talk bar's placeholder it had before its conversation was found.
    var talk: String?
    /// nil: a voice message, or a spoken take not submitted yet. A tapped or typed answer is a record
    /// with no audio.
    var answer: OutgoingAnswer?

    var talkPlace: TalkPlace? { TalkPlace(talk ?? sessionId) }
    var answerPlace: AnswerPlace? { AnswerPlace(sessionId) }
    /// The box it belongs to, known from the moment a talk bar started it.
    var box: String? { boxId ?? talkPlace?.boxId ?? answerPlace?.boxId }

    /// Heard, and not yet released to be sent.
    var isHeard: Bool { words != nil && messageID == nil && toDraft != true }

    /// Heard, and waiting for the composer to take its words.
    var draftWords: String? { toDraft == true && messageID == nil ? words : nil }

    /// The message. "steer" or no delivery, never "queue"; no delivery is what
    /// makes the box apply a chosen model or plan agent.
    var prompt: SendPromptInput {
        SendPromptInput(
            sessionId: sessionId, text: words ?? "", model: model,
            attachments: (attachments ?? []).isEmpty ? nil : attachments,
            agent: agent, messageID: messageID,
            delivery: model == nil && agent == nil ? "steer" : nil,
            spoken: SendPromptInput.Spoken(
                noteId: id, recordedAt: Int((createdAt.timeIntervalSince1970 * 1000).rounded())))
    }

    var peaks: [UInt8] {
        Waveform.downsamplePeaks(samples.map { Double($0) / 255 }, max: Waveform.Constants.maxStoredPeaks)
    }
}

/// A talk bar's recording, saved as its "conversation" until that is found: the box and
/// the bar it was spoken to, and for a reply the conversation it replies in.
struct TalkPlace: Equatable, Sendable {
    var boxId: String
    /// "manta", or the project's slug.
    var key: String
    var take: String
    var session: String?

    var slug: String? { key == "manta" ? nil : key }
    var prefix: String { "talk:\(boxId):\(key):" }
    var id: String { prefix + take + (session.map { ":" + $0 } ?? "") }

    init(boxId: String, key: String, take: String = UUID().uuidString, session: String? = nil) {
        self.boxId = boxId
        self.key = key
        self.take = take
        self.session = session
    }

    init?(_ id: String) {
        let parts = id.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 4 || parts.count == 5, parts[0] == "talk" else { return nil }
        self.init(boxId: parts[1], key: parts[2], take: parts[3], session: parts.count == 5 ? parts[4] : nil)
    }
}

/// The question an answer is for, saved as the record's "conversation".
struct AnswerPlace: Equatable, Sendable {
    var boxId: String
    var project: String?
    /// The card's key.
    var key: String

    var id: String { "answer:\(boxId):\(project ?? ""):\(key)" }

    init(boxId: String, project: String?, key: String) {
        self.boxId = boxId
        self.project = project
        self.key = key
    }

    init?(_ id: String) {
        let parts = id.split(separator: ":", maxSplits: 3, omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 4, parts[0] == "answer" else { return nil }
        self.init(boxId: parts[1], project: parts[2].isEmpty ? nil : parts[2], key: parts[3])
    }

    /// Only a bar of that box whose screen holds the question: Home (`scope` nil) or its project's page.
    func shows(boxId: String, scope: String?) -> Bool {
        self.boxId == boxId && (scope == nil || scope == project)
    }
}

/// The conversation a talk bar last reached, kept per box.
@MainActor
enum TalkConversationCache {
    static func kept(boxId: String, key: String, defaults: UserDefaults = .standard) -> String? {
        defaults.string(forKey: "talkSession.\(boxId).\(key)")
    }

    /// `boxId` is the box `find` asks, fixed before the request: a late reply is never filed under another one.
    static func sessionId(boxId: String, key: String, defaults: UserDefaults = .standard,
                          find: @Sendable () async throws -> String) async throws -> String {
        do {
            let found = try await find()
            defaults.set(found, forKey: "talkSession.\(boxId).\(key)")
            return found
        } catch {
            guard HomeErrors.isUnreachable(error), let last = kept(boxId: boxId, key: key, defaults: defaults) else { throw error }
            return last
        }
    }
}

/// What a talk bar shows and may act on.
enum TalkRecordings {
    /// The waiting recordings of a bar: its own messages, and (`answers`: the screen holds questions) the
    /// spoken answers whose question is on this screen and not already being handled by its card.
    static func shown(_ recordings: [VoiceRecording], boxId: String, key: String, scope: String?, answers: Bool,
                      handled: (String) -> Bool) -> [VoiceRecording] {
        recordings.filter { recording in
            // A submitted answer is its card's to show.
            guard recording.state == .waiting, recording.answer == nil else { return false }
            if let place = recording.answerPlace {
                return answers && place.shows(boxId: boxId, scope: scope) && !handled(place.key)
            }
            return recording.talkPlace.map { $0.boxId == boxId && $0.key == key } ?? false
        }
    }

    /// A take still paused that this bar brings back.
    static func draft(_ recordings: [VoiceRecording], boxId: String, key: String, scope: String?, answers: Bool) -> VoiceRecording? {
        recordings.first { recording in
            guard recording.state == .draft else { return false }
            if let place = recording.answerPlace { return answers && place.shows(boxId: boxId, scope: scope) }
            return recording.talkPlace.map { $0.boxId == boxId && $0.key == key } ?? false
        }
    }
}

/// Whether the talk bar's mic works: an already paired box that can't be asked keeps what it said last.
enum TalkMic {
    /// `answer`: the box has a transcription key; nil: it didn't say, because `failure`.
    static func available(paired: Bool, answer: Bool?, failure: Error?, remembered: Bool?) -> Bool {
        guard paired else { return false }
        if let answer { return answer }
        if let failure, !HomeErrors.isUnreachable(failure) { return false }
        return remembered ?? true
    }
}

/// What sending needs from the box and the audio stack.
struct VoiceTransport: Sendable {
    /// Store and transcribe; returns the transcript.
    let upload: @Sendable (_ recording: VoiceRecording, _ audio: Data) async throws -> String
    /// Transcribe audio the box already has.
    let transcribe: @Sendable (_ noteID: String) async throws -> String
    let join: @Sendable (_ parts: [URL], _ output: URL) async throws -> Void
    /// Post the message (`opencode:prompt`).
    let send: @Sendable (_ prompt: SendPromptInput) async throws -> Void
    /// The conversation a talk bar's recording goes to (`slug` nil: Manta's own).
    var conversation: @Sendable (_ slug: String?) async throws -> String = { _ in
        throw MantaError.server("That conversation couldn’t be opened")
    }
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

enum VoiceSendResult: Equatable {
    case sent
    case failed(String)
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
    private let deleteFolder: (URL) throws -> Void
    /// Requests under way, so a Discard can stop one.
    private var sending: [String: () -> Void] = [:]
    /// Refused, rather than unreachable: not tried again until the box comes
    /// back or the user asks.
    private(set) var stuck: Set<String> = []
    /// Conversations replaced by another one (clear, handoff), old → new.
    private var moved: [String: String] = [:]

    init(root: URL,
         deleteFolder: @escaping (URL) throws -> Void = { try FileManager.default.removeItem(at: $0) }) {
        self.root = root
        self.deleteFolder = deleteFolder
        load()
    }

    func draft(sessionId: String) -> VoiceRecording? {
        recordings.first { $0.sessionId == sessionId && $0.state == .draft }
    }

    func waiting(sessionId: String) -> [VoiceRecording] {
        recordings.filter { $0.sessionId == sessionId && $0.state == .waiting }
    }

    func recording(_ id: String) -> VoiceRecording? {
        recordings.first { $0.id == id }
    }

    /// Change a recording already kept. A failed write leaves the previous
    /// record on disk, which still restores it.
    func update(_ id: String, _ change: (inout VoiceRecording) -> Void) {
        guard var recording = self.recording(id) else { return }
        change(&recording)
        keep(recording)
    }

    func unstick(_ id: String? = nil) {
        if let id { stuck.remove(id) } else { stuck.removeAll() }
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
    /// record. False when the files couldn't be deleted: the row stays, and
    /// nothing sends it without a tap. A take submitted as an answer is no longer
    /// the user's to discard here: it stays until the box says what became of it.
    func discard(_ id: String) -> Bool {
        guard recording(id)?.answer == nil else { return true }
        sending[id]?()
        // Before deleting: the delete may fail, and the pause may be running out.
        update(id) { $0.needsTap = true }
        do {
            try deleteFolder(root.appendingPathComponent(id, isDirectory: true))
        } catch CocoaError.fileNoSuchFile {
            // Never reached the disk.
        } catch {
            return false
        }
        recordings.removeAll { $0.id == id }
        return true
    }

    /// Get a waiting recording's words from the box. It stays here, words and
    /// all, until `send` has delivered the message.
    func deliver(_ id: String, using transport: VoiceTransport) async -> VoiceDelivery {
        guard sending[id] == nil,
              var recording = self.recording(id),
              recording.state == .waiting, recording.words == nil else { return .busy }
        let previous = recording
        recording.error = nil
        recording.unheard = nil
        keep(recording)
        let request = Task { [recording] in try await self.transcript(of: recording, using: transport) }
        sending[id] = { request.cancel() }
        defer { sending[id] = nil }

        do {
            let transcript = try await request.value
            // Discarded meanwhile: nothing was sent, so nothing goes.
            guard var recording = self.recording(id) else {
                remove(id)
                return .busy
            }
            let words = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            if words.isEmpty {
                recording.unheard = true
            } else {
                recording.words = words
            }
            stuck.remove(id)
            keep(recording)
            return words.isEmpty ? .noSpeech : .transcript(words)
        } catch is BoxChanged {
            putBack(previous)
            return .busy
        } catch {
            // Discarded meanwhile: it must not be saved again.
            guard var recording = self.recording(id) else {
                remove(id)
                return .busy
            }
            if Self.isRefusal(error) { stuck.insert(id) }
            return failed(&recording, error)
        }
    }

    /// The request was never made (the box changed): the record says what it said before. What the request
    /// had already done to it (joined audio) stays.
    private func putBack(_ previous: VoiceRecording) {
        update(previous.id) {
            $0.error = previous.error
            $0.unheard = previous.unheard
        }
    }

    /// Its conversation couldn't be found.
    func unresolved(_ id: String, _ error: Error) {
        if Self.isRefusal(error) { stuck.insert(id) }
        update(id) {
            $0.error = Self.isRefusal(error) ? HomeErrors.words(error) : "not sent yet — saved on this phone"
        }
    }

    /// Post a released recording's message. It leaves the phone only once the
    /// box has confirmed it.
    func send(_ id: String, using transport: VoiceTransport) async -> VoiceSendResult {
        guard sending[id] == nil,
              var recording = self.recording(id),
              recording.state == .waiting, recording.words != nil, recording.messageID != nil
        else { return .busy }
        let previous = recording
        recording.error = nil
        keep(recording)
        let request = Task { [prompt = recording.prompt] in try await transport.send(prompt) }
        sending[id] = { request.cancel() }
        defer { sending[id] = nil }

        do {
            try await request.value
        } catch is BoxChanged {
            putBack(previous)
            return .busy
        } catch {
            guard var recording = self.recording(id) else {
                remove(id)
                return .busy
            }
            let outcome = BusySendClassifier.classify(error)
            if case .delivered = outcome {
                // The box already has this message.
            } else {
                if Self.isSendRefusal(error) {
                    stuck.insert(id)
                    var reason: String?
                    if case MantaError.server(let message) = error { reason = message }
                    if case .refused(let refusal) = outcome { reason = refusal }
                    recording.error = PendingPromptNotice.failed(reason: reason)
                } else {
                    recording.error = "not sent yet — saved on this phone"
                }
                keep(recording)
                return .failed("Couldn't send the message — it's saved on this phone")
            }
        }
        stuck.remove(id)
        remove(id)
        return .sent
    }

    /// Only a definite no to the message stops its retries: signed out, or a 4xx
    /// from OpenCode on the message or on its spoken note.
    private static func isSendRefusal(_ error: Error) -> Bool {
        switch error as? MantaError {
        case .authRequired: return true
        case .server(let message):
            return ["opencode sendPrompt 4", "opencode postSynthetic 4"].contains { message.hasPrefix($0) }
        default: return false
        }
    }

    /// For an upload: the box answered and said no. Anything else (no connection, a gateway
    /// page, opencode down) is tried again by itself.
    private static func isRefusal(_ error: Error) -> Bool {
        guard let error = error as? MantaError else { return false }
        switch error {
        case .authRequired, .storedButUntranscribed: return true
        case .server(let message):
            return !(500..<600).contains(BusySendClassifier.opencodeStatus(in: message) ?? 0)
        case .transport: return false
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
            if recording.state == .waiting, recording.error == nil, recording.unheard != true {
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

/// The takes whose words are in one text box. The draft lives in memory only, so each take stays in the outbox until
/// that draft is sent or emptied: a chat opened again gets the words back. Nothing here posts them.
struct DraftTakes {
    private var held: Set<String> = []

    /// The words this text box doesn't have yet, each handed over once.
    @MainActor
    mutating func take(sessionId: String, from outbox: VoiceOutbox) -> [String] {
        outbox.waiting(sessionId: sessionId).compactMap { recording in
            guard let words = recording.draftWords, held.insert(recording.id).inserted else { return nil }
            return words
        }
    }

    /// The draft was sent or emptied: its takes are done with.
    @MainActor
    mutating func release(from outbox: VoiceOutbox) {
        for id in held { outbox.remove(id) }
        held = []
    }
}

// MARK: - When each step happens

/// Sends voice messages: by itself once the box can be reached (also after the
/// app was killed), never to a box it wasn't recorded for, and never a typed
/// message. A chat that shows the heard words gets 4 seconds to stop them.
@MainActor
final class VoiceSender {
    let outbox: VoiceOutbox
    private let pairedBox: @MainActor () -> String?
    /// The box's transport, nil unless `boxId` is the box paired now.
    private let connect: @MainActor (_ boxId: String) -> VoiceTransport?
    private let voiceOver: @MainActor () -> Bool
    private let hold: @MainActor () async -> Void
    /// Asks for time to go on if the phone is locked; returns what gives it back.
    private let background: @MainActor () -> @MainActor () -> Void
    /// The send round under way.
    private var round: Task<Void, Never>?
    /// Chats on screen, which show the heard words.
    private var watching: [String: Int] = [:]
    /// Recordings being worked on.
    private var busy: Set<String> = []

    /// Counts delivered messages, so the chat re-reads its voice notes.
    #if canImport(Combine)
    @Published
    #endif
    private(set) var sentCount = 0

    init(outbox: VoiceOutbox,
         pairedBox: @escaping @MainActor () -> String?,
         connect: @escaping @MainActor (_ boxId: String) -> VoiceTransport?,
         voiceOver: @escaping @MainActor () -> Bool,
         background: @escaping @MainActor () -> @MainActor () -> Void,
         hold: @escaping @MainActor () async -> Void = { try? await Task.sleep(nanoseconds: 4_000_000_000) }) {
        self.outbox = outbox
        self.pairedBox = pairedBox
        self.connect = connect
        self.voiceOver = voiceOver
        self.background = background
        self.hold = hold
    }

    func watch(_ sessionId: String) {
        watching[sessionId, default: 0] += 1
    }

    func unwatch(_ sessionId: String) {
        watching[sessionId] = watching[sessionId].flatMap { $0 > 1 ? $0 - 1 : nil }
    }

    /// The user sent a take: keep what its message goes with.
    func take(_ id: String, model: SendPromptInput.Model?, agent: String?,
              attachments: [SendPromptInput.Attachment]) {
        outbox.update(id) {
            $0.boxId = $0.box ?? pairedBox()
            $0.model = model
            $0.agent = agent
            $0.attachments = attachments
        }
    }

    /// A take that ended while the composer was paused: transcribed, never posted.
    func takeForDraft(_ id: String) {
        outbox.update(id) {
            $0.boxId = $0.box ?? pairedBox()
            $0.toDraft = true
        }
    }

    /// Take one recording as far as it can go by itself. Returns what to tell
    /// the user when a step failed.
    @discardableResult
    func process(_ id: String) async -> String? {
        guard !busy.contains(id), let recording = outbox.recording(id),
              recording.state == .waiting, recording.unheard != true, recording.answerPlace == nil,
              let box = recording.box, let transport = connect(box) else { return nil }
        busy.insert(id)
        defer { busy.remove(id) }
        let endBackground = background()
        defer { endBackground() }

        if let place = TalkPlace(recording.sessionId) {
            let session: String
            do {
                if let replied = place.session {
                    session = replied
                } else {
                    session = try await transport.conversation(place.slug)
                }
            } catch is BoxChanged {
                return nil
            } catch {
                outbox.unresolved(id, error)
                return outbox.recording(id)?.error
            }
            outbox.update(id) {
                $0.talk = $0.sessionId
                $0.sessionId = session
                $0.boxId = box
                $0.error = nil
            }
        }

        if recording.words == nil {
            switch await outbox.deliver(id, using: transport) {
            case .transcript: break
            case .failed(let message): return message
            case .noSpeech, .busy: return nil
            }
        }
        guard let heard = outbox.recording(id), heard.needsTap != true, heard.toDraft != true else { return nil }
        if heard.messageID == nil {
            if watching[heard.sessionId] != nil || heard.talkPlace.map({ watching[$0.prefix] != nil }) == true {
                if voiceOver() {
                    waitForTap(id)
                    return nil
                }
                await hold()
                // Fix, Don't send or Send now came first.
                guard let now = outbox.recording(id), now.needsTap != true, now.messageID == nil else { return nil }
            }
            release(id)
        }
        return await post(id, box: box)
    }

    /// Fix: from now on only a tap sends it.
    func waitForTap(_ id: String) {
        outbox.update(id) { $0.needsTap = true }
    }

    /// The user's Send on the heard words, corrected or not.
    @discardableResult
    func sendNow(_ id: String, words: String? = nil) async -> String? {
        guard let recording = outbox.recording(id), recording.isHeard, let box = recording.boxId else { return nil }
        if let words { outbox.update(id) { $0.words = words } }
        let endBackground = background()
        defer { endBackground() }
        release(id)
        return await post(id, box: box)
    }

    /// The user's Retry or Try again. `paused`: the composer is paused, so one that would post is refused; a take
    /// for the draft only gets its words.
    @discardableResult
    func retry(_ id: String, paused: Bool = false) async -> String? {
        if paused, outbox.recording(id)?.toDraft != true { return HandoffWords.blocked }
        outbox.unstick(id)
        outbox.update(id) {
            $0.boxId = $0.box ?? pairedBox()
            $0.unheard = nil
            // Retry on a message already released is the tap it waits for.
            if $0.messageID != nil { $0.needsTap = nil }
        }
        return await process(id)
    }

    /// The box is back: refusals get another try too.
    func reconnected() async {
        outbox.unstick()
        await flush()
    }

    /// Send what waits. One round at a time, so two never overlap and pass each
    /// other: a second one starts when the first is done.
    func flush() async {
        let previous = round
        let next = Task {
            await previous?.value
            await sendRound()
        }
        round = next
        await next.value
    }

    /// Oldest first; stops at the first one that can't get through, so a newer
    /// message doesn't overtake it.
    private func sendRound() async {
        guard let box = pairedBox() else { return }
        let ids = outbox.recordings
            .filter { $0.state == .waiting && $0.box == box && $0.answerPlace == nil }
            .sorted { $0.createdAt < $1.createdAt }
            .map(\.id)
        for id in ids where !outbox.stuck.contains(id) && !busy.contains(id) {
            if await process(id) != nil, !outbox.stuck.contains(id), outbox.recording(id) != nil { return }
        }
    }

    private func release(_ id: String) {
        outbox.update(id) {
            $0.messageID = $0.messageID ?? PendingPrompt.mintMessageID()
            $0.needsTap = nil
        }
    }

    private func post(_ id: String, box: String) async -> String? {
        guard let transport = connect(box) else { return nil }
        switch await outbox.send(id, using: transport) {
        case .sent:
            sentCount += 1
            return nil
        case .failed(let message): return message
        case .busy: return nil
        }
    }
}

#if canImport(Combine)
extension VoiceSender: ObservableObject {}
#endif
