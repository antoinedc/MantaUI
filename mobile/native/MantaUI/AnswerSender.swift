import Foundation

// ===========================================================================
// The one place answers are sent from, retried and checked, one at a time per
// record. Every answer is a record in `VoiceOutbox`, tied to one box, and is
// deleted only once the box says what became of it. Home and a project's page
// draw from those records. Foundation-only, unit-tested on Linux.
// ===========================================================================

/// How an answer ended.
enum AnswerEnd: Equatable, Sendable {
    case delivered
    /// The question takes no answer any more: why.
    case closed(String)
    /// The box no longer knows the question.
    case forgotten
}

/// A screen drawing the answers.
@MainActor
protocol AnswerListener: AnyObject {
    func answersChanged()
    /// True when this screen has the question's card, and so shows how it ended.
    func answerEnded(_ place: AnswerPlace, shown: String, _ end: AnswerEnd) -> Bool
}

@MainActor
final class AnswerSender {
    enum Step: Equatable {
        /// Nothing was done with it: already being worked on, another box, or no clear reply.
        case skipped
        case unreachable
        case done
    }

    /// On a box without `agents:question-get`: how long an acknowledged answer is kept.
    static let forgetAfter: TimeInterval = 8 * 86_400

    let outbox: VoiceOutbox
    let pairedBox: @MainActor () -> String?
    /// The box's calls, bound to it; nil unless `boxId` is the box paired now.
    let connect: @MainActor (_ boxId: String) -> HomeAPI?
    private let press: PressBudget
    private let now: @MainActor () -> Date
    /// Records whose answer is on the wire.
    private(set) var sending: Set<String> = []
    private var busy: Set<String> = []
    /// The round under way.
    private var round: Task<Void, Never>?
    /// The looks a round started after an acknowledgement.
    private(set) var looking: [Task<Void, Never>] = []
    /// Failed answers each screen has said a line about.
    private var toldOn: [String: Set<String>] = [:]

    private struct Listener { weak var screen: (any AnswerListener)? }
    private var listeners: [Listener] = []

    init(outbox: VoiceOutbox, pairedBox: @escaping @MainActor () -> String?,
         connect: @escaping @MainActor (_ boxId: String) -> HomeAPI?,
         press: PressBudget = PressBudget(), now: @escaping @MainActor () -> Date = { Date() }) {
        self.outbox = outbox
        self.pairedBox = pairedBox
        self.connect = connect
        self.press = press
        self.now = now
    }

    func listen(_ screen: any AnswerListener) {
        listeners = listeners.filter { $0.screen != nil } + [Listener(screen: screen)]
    }

    private func changed() {
        for listener in listeners { listener.screen?.answersChanged() }
    }

    // MARK: - What is kept

    /// A box's submitted answers, oldest first.
    func answers(of boxId: String) -> [(recording: VoiceRecording, place: AnswerPlace, answer: OutgoingAnswer)] {
        outbox.recordings.compactMap { recording in
            guard let answer = recording.answer, let place = recording.answerPlace, place.boxId == boxId else { return nil }
            return (recording, place, answer)
        }.sorted { $0.0.createdAt < $1.0.createdAt }
    }

    /// The one submitted answer to a question.
    func answer(boxId: String, key: String) -> VoiceRecording? {
        answers(of: boxId).last { $0.place.key == key }?.recording
    }

    /// Saves an answer before anything is sent, in place of any other to the same question. `take`: the
    /// recording it was spoken in.
    @discardableResult
    func keep(_ place: AnswerPlace, reply: DecisionReply, shown: String, take: String? = nil,
              stage: OutgoingAnswer.Stage = .waiting) -> String {
        let others = answers(of: place.boxId).filter { $0.place.key == place.key }
        let spoken = take.flatMap(outbox.recording)
        var recording = spoken
            ?? others.last { $0.answer.shown == shown }?.recording
            ?? VoiceRecording(id: outbox.newRecordingID(), sessionId: place.id, state: .waiting, createdAt: now())
        recording.state = .waiting
        recording.boxId = recording.answerPlace?.boxId ?? place.boxId
        if spoken != nil { recording.words = shown }
        recording.error = nil
        recording.unheard = nil
        recording.answer = OutgoingAnswer(reply: reply, shown: shown, stage: stage)
        // A full disk: it stays in memory and is still sent, as a recording does.
        try? outbox.save(recording)
        // The new one is saved; now the one it replaces goes.
        for other in others where other.recording.id != recording.id { remove(other.recording.id) }
        changed()
        return recording.id
    }

    /// "Not yet", or nothing left to tap: nothing is submitted; spoken words stay on the talk bar.
    func unconfirm(boxId: String, key: String) {
        for (recording, place, answer) in answers(of: boxId) where place.key == key && answer.stage == .confirm {
            if recording.segments.isEmpty && recording.noteID == nil {
                remove(recording.id)
            } else {
                outbox.update(recording.id) {
                    $0.answer = nil
                    $0.needsTap = true
                }
            }
        }
        changed()
    }

    func remove(_ id: String) {
        // Out of the answers first: a file that can't be deleted must not be sent again.
        outbox.update(id) { $0.answer = nil }
        _ = outbox.discard(id)
    }

    /// The question is over: its answer goes, and any other take for it.
    func finish(boxId: String, key: String) {
        for recording in outbox.recordings
        where recording.answerPlace?.boxId == boxId && recording.answerPlace?.key == key {
            remove(recording.id)
        }
        changed()
    }

    func told(on scope: String?) -> Set<String> {
        toldOn[scope ?? ""] ?? []
    }

    func told(_ id: String, on scope: String?) {
        toldOn[scope ?? "", default: []].insert(id)
    }

    // MARK: - Sending

    /// Send what waits for the paired box and ask after what it has, oldest first; stops when the box can't
    /// be reached. One round at a time.
    func run() async {
        let previous = round
        let next = Task {
            await previous?.value
            await sendRound()
        }
        round = next
        await next.value
    }

    private func sendRound() async {
        looking = []
        guard let box = pairedBox() else { return }
        for (recording, _, answer) in answers(of: box) {
            switch answer.stage {
            case .confirm, .failed: continue
            case .waiting:
                if await process(recording.id) == .unreachable { return }
                if isTaken(recording.id) {
                    let id = recording.id
                    looking.append(Task { await look(id) })
                }
            case .taken:
                if await process(recording.id) == .unreachable { return }
            }
        }
    }

    private func isTaken(_ id: String) -> Bool {
        if case .taken? = outbox.recording(id)?.answer?.stage { return true }
        return false
    }

    /// The looks after an acknowledgement.
    func look(_ id: String) async {
        for wait in press.lookAfter {
            guard isTaken(id) else { return }
            try? await Task.sleep(for: wait)
            if await process(id) == .unreachable { return }
        }
    }

    /// One step for one record: send it, or ask what became of it.
    @discardableResult
    func process(_ id: String) async -> Step {
        guard !busy.contains(id), let recording = outbox.recording(id), let answer = recording.answer,
              let place = recording.answerPlace else { return .skipped }
        let acknowledged: Date?
        switch answer.stage {
        case .waiting: acknowledged = nil
        case .taken(let at): acknowledged = at
        case .confirm, .failed: return .skipped
        }
        guard let api = connect(place.boxId) else { return .skipped }
        busy.insert(id)
        defer { busy.remove(id) }
        if let acknowledged { return await check(id, place, answer, acknowledged, api) }
        return await send(id, place, answer, api)
    }

    private func send(_ id: String, _ place: AnswerPlace, _ answer: OutgoingAnswer, _ api: HomeAPI) async -> Step {
        sending.insert(id)
        changed()
        let result: Result<[String: JSONValue]?, any Error>
        do { result = .success(try await api.send(answer.reply)) } catch { result = .failure(error) }
        sending.remove(id)
        defer { changed() }
        // Dismissed or replaced while it was on the wire.
        guard outbox.recording(id)?.answer?.reply == answer.reply else { return .done }
        switch result {
        case .success(let reply):
            guard let outcome = AnswerOutcome.of(reply: reply, to: answer.reply) else { return .skipped }
            apply(outcome, id, place, answer)
            return .done
        case .failure(let error):
            if HomeErrors.isUnreachable(error) { return .unreachable }
            // Only a refusal the box worded fails it: signed out, another box, upgrading or a garbled
            // reply leave it to be sent again.
            guard case MantaError.server(let why) = error, why != "box upgrading" else { return .skipped }
            apply(.failed(why), id, place, answer)
            return .done
        }
    }

    /// An acknowledged question's answer: did the box deliver it?
    private func check(_ id: String, _ place: AnswerPlace, _ answer: OutgoingAnswer, _ acknowledged: Date,
                       _ api: HomeAPI) async -> Step {
        guard case .question(let question) = answer.reply.target else { return .skipped }
        do {
            let outcome: AnswerOutcome?
            do {
                outcome = AnswerOutcome.of(try await api.question(question), sent: answer.reply)
            } catch where BoxCapabilities.isUnknownChannel(error) {
                // An older box: listed again says it failed. Off the list proves nothing.
                if let listed = try await api.needs().questions.first(where: { $0.id == question }) {
                    outcome = .failed(listed.error ?? AnswerOutcome.undelivered)
                } else {
                    outcome = now().timeIntervalSince(acknowledged) >= Self.forgetAfter ? .forgotten : nil
                }
            }
            guard outbox.recording(id)?.answer == answer else { return .done }
            if let outcome, outcome != .pending {
                apply(outcome, id, place, answer)
                changed()
            }
            return .done
        } catch {
            return HomeErrors.isUnreachable(error) ? .unreachable : .skipped
        }
    }

    private func apply(_ outcome: AnswerOutcome, _ id: String, _ place: AnswerPlace, _ answer: OutgoingAnswer) {
        func stage(_ stage: OutgoingAnswer.Stage) {
            outbox.update(id) { $0.answer?.stage = stage }
        }
        /// Every screen hears; true when one of them has the card.
        func tell(_ end: AnswerEnd) -> Bool {
            listeners.compactMap(\.screen).map { $0.answerEnded(place, shown: answer.shown, end) }.contains(true)
        }
        switch outcome {
        case .pending: stage(.taken(at: now()))
        case .confirm: stage(.confirm)
        case .failed(let why): stage(.failed(why))
        case .delivered:
            _ = tell(.delivered)
            finish(boxId: place.boxId, key: place.key)
        case .forgotten:
            _ = tell(.forgotten)
            finish(boxId: place.boxId, key: place.key)
        case .closed(let why):
            // With no card to say it on, it is kept until its line has been shown.
            if tell(.closed(why)) {
                finish(boxId: place.boxId, key: place.key)
            } else {
                stage(.failed(why))
            }
        }
    }
}
