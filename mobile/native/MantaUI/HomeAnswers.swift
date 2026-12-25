import Foundation

// ===========================================================================
// Answering a decision on Home: what is sent, what is kept with it, and what the
// box's replies say became of it. `AnswerSender` does the sending.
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

/// A submitted answer, saved in its recording (`VoiceOutbox`) until the box says what became of it.
struct OutgoingAnswer: Codable, Equatable, Sendable {
    enum Stage: Codable, Equatable, Sendable {
        /// Saved; the box hasn't acknowledged it.
        case waiting
        /// The box has it; outcome unknown. `at`: when it acknowledged it.
        case taken(at: Date)
        /// Spoken, and the box wants a tap.
        case confirm
        /// The box said no, or gave up: why. Never sent again by itself.
        case failed(String)
    }

    var reply: DecisionReply
    /// What the card quotes.
    var shown: String
    var stage: Stage
}

/// `agents:question-get`.
struct TaskQuestionRead: Decodable, Equatable, Sendable {
    /// The question as the box stores it, any state; nil: the box has no such question.
    var question: [String: JSONValue]?
    /// Why it takes no answer any more.
    var closed: String?

    init(question: [String: JSONValue]?, closed: String? = nil) {
        self.question = question
        self.closed = closed
    }

    private enum Keys: String, CodingKey { case question, closed }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        // "No such question" deletes the answer, so the box has to have said it.
        guard c.contains(.question) else {
            throw DecodingError.dataCorruptedError(forKey: .question, in: c, debugDescription: "no question in the reply")
        }
        question = try c.decodeIfPresent([String: JSONValue].self, forKey: .question)
        closed = try c.decodeIfPresent(String.self, forKey: .closed)
    }
}

/// What the box's reply to an answer, or its read of the question, says became of it.
enum AnswerOutcome: Equatable, Sendable {
    case delivered
    /// The box no longer knows the question: it only drops closed ones, so no failure waits there.
    case forgotten
    /// The box has the answer and is still delivering it.
    case pending
    case confirm
    /// The question takes no answer any more.
    case closed(String)
    case failed(String)

    static let undelivered = "Your box didn’t deliver it."

    /// nil: no clear reply, which says nothing.
    static func of(reply: [String: JSONValue]?, to sent: DecisionReply) -> AnswerOutcome? {
        guard let reply else { return nil }
        switch ReplyOutcome.of(reply, to: sent) {
        case .needsConfirm: return .confirm
        case .settled(let reason): return .closed(reason)
        case .refused(let reason): return .failed(reason)
        case .accepted:
            switch sent.target {
            // A tracker hold's answer is stored in the call.
            case .wait: return reply["ok"] == .bool(true) ? .delivered : nil
            case .question: return of(question: reply, sent: sent)
            }
        }
    }

    static func of(_ read: TaskQuestionRead, sent: DecisionReply) -> AnswerOutcome {
        guard let question = read.question else { return .forgotten }
        if let why = read.closed { return .closed(why) }
        return of(question: question, sent: sent)
    }

    private static func of(question: [String: JSONValue], sent: DecisionReply) -> AnswerOutcome {
        if case .object? = question["delivering"] { return .pending }
        // Marked answered while the task still finishes: the box can reopen it.
        if question["delivery"] == .string("continue-pending") { return .pending }
        switch question["state"] {
        case .string("answered"):
            // The same answer as sent, however the box stores it.
            if case .settled = ReplyOutcome.of(question, to: sent) { return .closed("It was already answered") }
            return .delivered
        case .string("open"):
            if case .string(let why)? = question["error"] { return .failed(why) }
            return .failed(undelivered)
        default:
            return .pending
        }
    }
}
