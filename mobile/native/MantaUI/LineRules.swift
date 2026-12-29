import Foundation

// ===========================================================================
// The rules of one side chat's screen ("line"), apart from the screen itself.
// ===========================================================================

/// What the screen keeps from the first read that has the line. The conversation is read ONCE: the chat follows a
/// handoff by itself, and a changed id would rebuild it and lose the draft. The title follows the list.
struct LineHold: Equatable, Sendable {
    private(set) var target: AskTarget?
    private(set) var title = ""

    mutating func follow(_ line: AskLine) {
        if target == nil { target = line.open }
        title = line.title
    }
}

enum LineOpening: Equatable, Sendable {
    case loading
    case offline
    case failed(String)
    /// The box answered and has no such line.
    case missing
    case chat(AskTarget)
    /// Done on the spot: the main conversation, at this message.
    case mainChat(sessionId: String, messageId: String)
}

enum LineRules {
    /// `read`: a list read has finished since the screen opened (a cached list alone never says "missing").
    static func opening(held: AskTarget?, read: Bool, offline: Bool, error: String?) -> LineOpening {
        if let held {
            guard let message = held.messageId else { return .chat(held) }
            return .mainChat(sessionId: held.sessionId, messageId: message)
        }
        if !read { return .loading }
        if offline { return .offline }
        if let error { return .failed(error) }
        return .missing
    }

    /// The line on screen: the one asked for, else the one it was merged into.
    static func shown(_ lines: [AskLine], ask: String, survivor: String?) -> AskLine? {
        lines.first { $0.id == ask } ?? lines.first { $0.id == survivor }
    }
}

/// One answer asked for once, however many ask at the same time. A failure is asked again.
@MainActor
final class AskedOnce {
    private var task: Task<String, Error>?

    func value(_ ask: @escaping @MainActor @Sendable () async throws -> String) async throws -> String {
        if let task { return try await task.value }
        let asking = Task { try await ask() }
        task = asking
        do {
            return try await asking.value
        } catch {
            task = nil
            throw error
        }
    }
}

/// One value per box and ask, kept while the app runs.
@MainActor
final class PerAsk<Value> {
    private var kept: [String: Value] = [:]

    func value(box: String, ask: String, make: () -> Value) -> Value {
        let key = "\(box)\n\(ask)"
        if let value = kept[key] { return value }
        let value = make()
        kept[key] = value
        return value
    }
}
