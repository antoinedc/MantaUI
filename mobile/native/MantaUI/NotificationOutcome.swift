import Foundation

// ===========================================================================
// What happens after a press or a tap on an alert: whether the box took the
// answer, and where a tap goes. Foundation-only, unit-tested on Linux.
// ===========================================================================

/// Why an answer didn't arrive, in words for the notification that says so.
struct AnswerFailure: Equatable, Sendable {
    var title: String
    var reason: String

    static func refused(_ reason: String) -> AnswerFailure {
        AnswerFailure(title: "Your answer wasn’t sent", reason: reason)
    }

    init(title: String, reason: String) {
        self.title = title
        self.reason = reason
    }

    /// The call itself threw.
    init(error: Error) {
        switch error as? MantaError {
        case .server(let message):
            self = .refused(message)
        case .authRequired:
            self = .refused("This phone is no longer paired with your box.")
        default:
            // The box may have had the request before the connection broke.
            self.init(title: "Your answer may not have been sent", reason: "Couldn’t reach your box.")
        }
    }

    /// The box's reply to `agents:question-answer` / `agents:item-wait-answer`; nil when it took the answer.
    static func of(reply: [String: JSONValue]?, to ref: AnswerRef, sent: String) -> AnswerFailure? {
        let unreadable = AnswerFailure(title: "Your answer may not have been sent", reason: "Your box gave no clear reply.")
        guard let reply else { return unreadable }
        if reply["ok"] == .bool(false) {
            guard case .string(let error)? = reply["error"] else { return .refused("Your box refused it.") }
            return .refused(error)
        }
        switch ref.kind {
        case .wait:
            return reply["ok"] == .bool(true) ? nil : unreadable
        case .question:
            guard case .string(let state)? = reply["state"] else { return unreadable }
            // A question already answered is returned as it is, whatever was sent: another answer means this one was late.
            if state == "answered", reply["answer"] != .array([.array([.string(oneLine(sent))])]) {
                return .refused("The question was already answered.")
            }
            return nil
        }
    }

    /// The box stores an answer on one line.
    private static func oneLine(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

/// Where a tapped alert goes.
enum AlertDestination: Equatable, Sendable {
    case session(String)
    case home

    /// The chat the alert came from, else Home. The alert's `target` names a Home card, an artifact or a failed
    /// run; the app has no screen of its own for any of them yet, so each falls through to this.
    static func of(userInfo: [AnyHashable: Any]) -> AlertDestination {
        if let sessionId = userInfo["sessionId"] as? String, !sessionId.isEmpty { return .session(sessionId) }
        return .home
    }
}
