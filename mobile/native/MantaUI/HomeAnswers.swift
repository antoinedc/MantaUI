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
        /// The question takes no answer any more: why. Kept until that has been on screen.
        case closed(String)
    }

    var reply: DecisionReply
    /// What the card quotes.
    var shown: String
    var stage: Stage
    /// The card as it was answered, to draw its row when the box's list no longer has it.
    var card: Decision?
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

    /// The reply to the answer. nil: no clear reply, which says nothing.
    static func of(reply: [String: JSONValue]?, to sent: DecisionReply) -> AnswerOutcome? {
        guard let reply else { return nil }
        return of(wire: reply, sent: sent)
    }

    /// The reply to `agents:question-get`.
    static func of(_ read: TaskQuestionRead, sent: DecisionReply) -> AnswerOutcome? {
        guard let question = read.question else { return .forgotten }
        if let why = read.closed { return .closed(why) }
        return of(wire: question, sent: sent)
    }

    /// What either reply says, in this order: a refusal, still being delivered, answered.
    private static func of(wire: [String: JSONValue], sent: DecisionReply) -> AnswerOutcome? {
        if wire["ok"] == .bool(false) {
            var reason = "Your box refused it"
            if case .string(let error)? = wire["error"] { reason = error }
            if wire["code"] == .string("CONFIRM_REQUIRED") { return .confirm }
            if wire["code"] == .string("STALE") { return .closed(reason) }
            return .failed(reason)
        }
        // A tracker hold's answer is stored in the call.
        if case .wait = sent.target { return wire["ok"] == .bool(true) ? .delivered : nil }
        if case .object? = wire["delivering"] { return .pending }
        // Marked answered while the task still finishes: the box can reopen it.
        if wire["delivery"] == .string("continue-pending") { return .pending }
        switch wire["state"] {
        case .string("answered"):
            // A question already answered is returned as it is, whatever was sent. Without its answer,
            // nothing says it was this one.
            guard case .array(let stored)? = wire["answer"] else { return .pending }
            let kept = stored.map { list -> [String] in
                guard case .array(let words) = list else { return [] }
                return words.compactMap { if case .string(let s) = $0 { return oneLine(s) } else { return nil } }
            }
            let ours = sent.answers.map { $0.map(oneLine).filter { !$0.isEmpty } }
            return kept == ours ? .delivered : .closed("It was already answered")
        case .string("open"):
            if case .string(let why)? = wire["error"] { return .failed(why) }
            return .failed(undelivered)
        default:
            return .pending
        }
    }

    /// The box stores an answer on one line: JavaScript's `\s+` becomes one space, and the ends are trimmed. Swift's
    /// own whitespace is another set.
    private static func oneLine(_ text: String) -> String {
        text.unicodeScalars.split(whereSeparator: isBoxSpace).map { String(String.UnicodeScalarView($0)) }
            .joined(separator: " ")
    }

    private static func isBoxSpace(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
        default: return false
        }
    }
}

/// What a dismissal's reply says. nil: nothing clear, so nothing that is kept may go.
enum DismissOutcome: Equatable, Sendable {
    case dismissed
    case closed(String)
    case refused(String)

    static func of(_ reply: [String: JSONValue]?, _ decision: Decision) -> DismissOutcome? {
        guard let reply else { return nil }
        if reply["ok"] == .bool(false) {
            var reason = "Your box refused it"
            if case .string(let text)? = reply["error"] { reason = text }
            return reply["code"] == .string("STALE") ? .closed(reason) : .refused(reason)
        }
        switch decision.source {
        // A tracker hold replies `ok`; a task's question replies with the question itself.
        case .wait: return reply["ok"] == .bool(true) ? .dismissed : nil
        case .question:
            if reply["state"] == .string("dismissed") { return .dismissed }
            if reply["state"] == .string("answered"), reply["delivery"] != .string("continue-pending") {
                return .closed("It was already answered")
            }
            return nil
        }
    }
}

/// The box failed the request (HTTP 5xx) without deciding anything about it.
struct BoxFailed: Error, Equatable {
    var message: String

    /// Throws for a 5xx reply. An older box's "unknown rpc channel" is a decision, and left to be read.
    static func check(status: Int, body: Data) throws {
        guard status >= 500 else { return }
        let said = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["error"] as? String
        if said?.hasPrefix("unknown rpc channel") == true { return }
        throw BoxFailed(message: said ?? "HTTP \(status)")
    }
}
