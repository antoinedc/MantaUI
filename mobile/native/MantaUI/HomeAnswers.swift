import Foundation

// ===========================================================================
// Answering a decision on Home: what is sent, what the box's reply means, and
// the answers that wait on the phone while the box can't be reached.
// ===========================================================================

/// The words or choice sent for a decision.
struct DecisionReply: Codable, Equatable, Sendable {
    enum Target: Codable, Equatable, Sendable {
        case question(id: String)
        case wait(waitId: String, holdSeq: Int)
    }

    var target: Target
    /// One list per question (a task's question), or one string (a tracker hold).
    var answers: [[String]]
    /// A tracker hold's option is sent as `choice`, typed words as `answer`.
    var isChoice: Bool
    var spoken = false
    var confirmed = false

    var channel: String {
        switch target {
        case .question: return "agents:question-answer"
        case .wait: return "agents:item-wait-answer"
        }
    }

    var payload: [String: Any] {
        var payload: [String: Any]
        switch target {
        case .question(let id):
            payload = ["id": id, "answers": answers]
        case .wait(let waitId, let holdSeq):
            payload = ["waitId": waitId, "holdSeq": holdSeq, isChoice ? "choice" : "answer": answers.first?.first ?? ""]
        }
        if spoken { payload["via"] = "voice" }
        if confirmed { payload["confirmed"] = true }
        return payload
    }

    static func of(_ d: Decision, value: String, isChoice: Bool) -> DecisionReply? {
        switch d.source {
        case .question(let q):
            return DecisionReply(target: .question(id: q.id), answers: [[value]], isChoice: isChoice)
        case .wait(let w):
            guard let waitId = w.waitId, let holdSeq = w.holdSeq else { return nil }
            return DecisionReply(target: .wait(waitId: waitId, holdSeq: holdSeq), answers: [[value]], isChoice: isChoice)
        }
    }
}

enum ReplyOutcome: Equatable, Sendable {
    case accepted
    /// A spoken answer the box won't act on without a tap; nothing changed.
    case needsConfirm
    /// The question moved on.
    case settled(String)
    case refused(String)

    static func of(_ reply: [String: JSONValue]?, to sent: DecisionReply) -> ReplyOutcome {
        guard let reply else { return .refused("Your box gave no clear reply") }
        if reply["ok"] == .bool(false) {
            var reason = "Your box refused it"
            if case .string(let error)? = reply["error"] { reason = error }
            if reply["code"] == .string("CONFIRM_REQUIRED") { return .needsConfirm }
            if reply["code"] == .string("STALE") { return .settled(reason) }
            return .refused(reason)
        }
        // A question already answered is returned as it is, whatever was sent.
        if case .question = sent.target, reply["state"] == .string("answered"),
           case .array(let stored)? = reply["answer"] {
            let kept = stored.map { list -> [String] in
                guard case .array(let words) = list else { return [] }
                return words.compactMap { if case .string(let s) = $0 { return oneLine(s) } else { return nil } }
            }
            if kept != sent.answers.map({ $0.map(oneLine) }) { return .settled("It was already answered") }
        }
        return .accepted
    }

    /// The box stores an answer on one line.
    private static func oneLine(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

/// "Couldn’t send: <why>. Your choice is kept."
enum AnswerWords {
    static func sentence(_ reason: String) -> String {
        var said = reason
        while let last = said.last, last == "." || last.isWhitespace { said.removeLast() }
        return said
    }

    static func sendFailed(_ reason: String) -> String { "Couldn’t send: \(sentence(reason)). Your choice is kept." }
    static func dismissFailed(_ reason: String) -> String { "Couldn’t dismiss: \(sentence(reason))." }
    static func waits(_ shown: String) -> Settled {
        Settled(lead: "Waits here.", rest: "Sends when your box answers: “\(shown)”")
    }
}

/// An answer given while the box couldn't be reached.
struct QueuedAnswer: Codable, Equatable, Sendable {
    var boxId: String
    var key: String
    /// What the done row quotes.
    var shown: String
    var reply: DecisionReply
}

/// Kept on the phone, per box, until the box takes or refuses each one.
struct AnswerQueue {
    static let storageKey = "queuedHomeAnswers"
    /// Answers the box acknowledged but hasn't delivered yet: kept in case it gives up.
    static let sentKey = "sentHomeAnswers"
    /// Old entries fall off, so one that is never settled can't pile up.
    static let keep = 20
    let defaults: UserDefaults
    let key: String

    init(defaults: UserDefaults = .standard, key: String = AnswerQueue.storageKey) {
        self.defaults = defaults
        self.key = key
    }

    var all: [QueuedAnswer] {
        guard let data = defaults.data(forKey: key) else { return [] }
        // An entry from an older app that no longer decodes can't be sent.
        return (try? JSONDecoder().decode([QueuedAnswer].self, from: data)) ?? []
    }

    func add(_ answer: QueuedAnswer) {
        save((all.filter { !($0.boxId == answer.boxId && $0.key == answer.key) } + [answer]).suffix(Self.keep))
    }

    func remove(boxId: String, key: String) {
        save(all.filter { !($0.boxId == boxId && $0.key == key) })
    }

    private func save(_ answers: some Collection<QueuedAnswer> & Encodable) {
        if answers.isEmpty {
            defaults.removeObject(forKey: key)
        } else if let data = try? JSONEncoder().encode(answers) {
            defaults.set(data, forKey: key)
        }
    }
}
