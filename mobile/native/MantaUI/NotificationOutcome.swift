import Foundation

// ===========================================================================
// What happens after a press or a tap on an alert: whether the box took the
// answer and delivered it, how long that may take, and where a tap goes.
// Foundation-only, unit-tested on Linux.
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
        if error is BoxChanged {
            self = .refused("This phone is no longer paired with your box.")
            return
        }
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

/// Delivered alerts and the icon number belong to one box.
enum BoxAlerts {
    /// The pairing went from `previous` to `current` (nil: removed). True when what is on the phone's lock
    /// screen could now be answered at a box that didn't send it.
    static func belongToAnotherBox(previous: String?, current: String?) -> Bool {
        guard let current else { return true }
        return previous != nil && previous != current
    }

    /// The icon number, read from `box` and set only while it is still the paired one.
    static func setNumber(
        for box: BoxBinding, read: @Sendable () async throws -> Int,
        set: @Sendable (Int) async throws -> Void
    ) async throws {
        try box.check()
        let number = try await read()
        try box.check()
        try await set(number)
    }
}

/// Where a tapped alert goes.
enum AlertDestination: Equatable, Sendable {
    case session(String)
    case home
    /// Home, with this question open; a question that is gone opens the chat the alert came from.
    case decision(String, sessionId: String?)
    case artifact(String)
    /// A failed task: its project's page.
    case failure(String)

    /// The alert's `target` (a Home card, an artifact or a failed run), else the chat it came from, else Home.
    static func of(userInfo: [AnyHashable: Any]) -> AlertDestination {
        let target = userInfo["target"] as? [String: Any]
        func text(_ key: String) -> String? {
            (target?[key] as? String).flatMap { $0.isEmpty ? nil : $0 }
        }
        let sessionId = (userInfo["sessionId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        switch target?["kind"] as? String {
        case "decision":
            if let key = text("key") { return .decision(key, sessionId: sessionId) }
        case "artifact":
            if let id = text("id") { return .artifact(id) }
        case "failure":
            if let item = text("itemId") { return .failure(item) }
        default:
            break
        }
        if let sessionId { return .session(sessionId) }
        return .home
    }
}

/// A question `agents:questions` lists: one waiting for the user, with why the last answer didn't arrive.
struct ListedQuestion: Decodable, Equatable, Sendable {
    var id: String
    var error: String?
}

/// How long one press may take in all: iOS gives a woken app about 30 seconds.
struct PressBudget: Sendable {
    /// The longest the answer call is waited for.
    var send: Duration = .seconds(15)
    /// The waits before each look at whether the box delivered the answer.
    var lookAfter: [Duration] = [.seconds(1), .seconds(2), .seconds(3), .seconds(4)]
    /// No look runs past this, counted from the press.
    var lookUntil: Duration = .seconds(18)
    /// The longest the icon number is waited for.
    var icon: Duration = .seconds(6)
}

enum TimeLimit {
    /// The operation's result, or nil once `limit` has passed. It doesn't wait for an operation that ignores
    /// being cancelled.
    static func run<T: Sendable>(_ limit: Duration, _ operation: @escaping @Sendable () async -> T) async -> T? {
        let (results, continuation) = AsyncStream<T?>.makeStream()
        let work = Task { _ = continuation.yield(await operation()) }
        let timer = Task {
            try? await Task.sleep(for: limit)
            _ = continuation.yield(nil)
        }
        var iterator = results.makeAsyncIterator()
        let first = await iterator.next() ?? nil
        work.cancel()
        timer.cancel()
        return first
    }
}

/// One pressed answer, from sending it to the icon number.
enum AnswerPress {
    static func run(
        ref: AnswerRef,
        answer: String,
        budget: PressBudget = PressBudget(),
        send: @escaping @Sendable () async throws -> [String: JSONValue]?,
        questions: @escaping @Sendable () async throws -> [ListedQuestion],
        report: @Sendable (AnswerFailure) async -> Void,
        refreshIcon: @escaping @Sendable () async -> Void
    ) async {
        let clock = ContinuousClock()
        let pressed = clock.now
        let sent: Result<[String: JSONValue]?, any Error>? = await TimeLimit.run(budget.send) {
            do { return .success(try await send()) } catch { return .failure(error) }
        }
        var failure: AnswerFailure?
        switch sent {
        case .success(let reply):
            failure = AnswerFailure.of(reply: reply, to: ref, sent: answer)
            // The box acknowledges a question's answer before it delivers it, and sends no alert if that fails.
            if failure == nil, ref.kind == .question, case .object? = reply?["delivering"],
               case .failed(let why) = await delivery(
                    ref.id, budget: budget, until: pressed.advanced(by: budget.lookUntil), questions: questions) {
                failure = why
            }
        case .failure(let error):
            failure = AnswerFailure(error: error)
        case nil:
            failure = AnswerFailure(error: MantaError.transport("timed out"))
        }
        if let failure { await report(failure) }
        _ = await TimeLimit.run(budget.icon) { await refreshIcon() }
    }

    enum Delivery: Equatable, Sendable {
        /// The question stayed off the list.
        case delivered
        /// The box gave up: the question is listed again, with the reason.
        case failed(AnswerFailure)
        /// The list couldn't be read: nothing is known.
        case unknown
    }

    /// What became of an answer the box acknowledged but had still to deliver.
    static func delivery(
        _ id: String, budget: PressBudget, until end: ContinuousClock.Instant,
        questions: @escaping @Sendable () async throws -> [ListedQuestion]
    ) async -> Delivery {
        let clock = ContinuousClock()
        var looked = false
        for wait in budget.lookAfter {
            if clock.now.advanced(by: wait) >= end { break }
            try? await Task.sleep(for: wait)
            let read: [ListedQuestion]?? = await TimeLimit.run(clock.now.duration(to: end)) {
                do { return try await questions() } catch {
                    NSLog("[push] couldn't check that the answer was delivered: %@", String(describing: error))
                    return nil
                }
            }
            guard let listed = read ?? nil else { continue }
            looked = true
            if let question = listed.first(where: { $0.id == id }) {
                return .failed(.refused(question.error ?? "Your box didn’t deliver it."))
            }
        }
        return looked ? .delivered : .unknown
    }
}
