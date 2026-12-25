import Foundation

// ===========================================================================
// One conversation made of several sessions (handoff spec
// docs/superpowers/specs/2026-12-25-handoff-one-conversation.md §2, §3, §8).
//
// Pure: which sessions form the conversation, which earlier parts are loaded,
// and what one "Load earlier" reads. `ChatSessionStore` does the reads.
// ===========================================================================

/// `thread:get`: the sessions of one conversation, oldest first, live last.
struct ChatThreadInfo: Decodable, Equatable, Sendable {
    struct Part: Decodable, Equatable, Sendable {
        let sessionId: String
    }

    let threadId: String
    let liveSessionId: String
    let parts: [Part]
}

/// One loaded earlier part. Read once; `limit` is its own window.
struct ChatThreadPart: Equatable, Sendable {
    let sessionId: String
    var messages: [OpencodeMessage]
    var limit: Int
    /// Loaded from its first message.
    var complete: Bool
    var deleted: Bool

    static func read(_ sessionId: String, messages: [OpencodeMessage], limit: Int) -> ChatThreadPart {
        ChatThreadPart(sessionId: sessionId, messages: messages, limit: limit,
                       complete: messages.count < limit, deleted: false)
    }

    /// The session no longer exists: a line says so where its messages were.
    static func gone(_ sessionId: String) -> ChatThreadPart {
        ChatThreadPart(sessionId: sessionId, messages: [], limit: 0, complete: true, deleted: true)
    }
}

/// What the next read of earlier history is.
enum ChatThreadStep: Equatable, Sendable {
    /// Widen the live part's own window.
    case widenLive
    /// Read an earlier part (again, with a bigger window, to complete it).
    case read(sessionId: String, limit: Int)
}

struct ChatThread: Equatable, Sendable {
    private(set) var liveSessionId: String
    /// Every session of the conversation the box has named, oldest first.
    private(set) var chain: [String]
    /// The earlier parts on screen, oldest first.
    private(set) var shown: [ChatThreadPart] = []

    init(liveSessionId: String) {
        self.liveSessionId = liveSessionId
        self.chain = [liveSessionId]
    }

    /// Take the box's answer. Returns the live session when it is newer than the one shown: the caller moves to it.
    /// An answer that doesn't know the session on screen is late and changes nothing.
    mutating func adopt(_ info: ChatThreadInfo) -> String? {
        let ids = info.parts.map(\.sessionId)
        guard ids.contains(liveSessionId) else { return nil }
        chain = ids
        shown.removeAll { !ids.contains($0.sessionId) }
        return info.liveSessionId == liveSessionId ? nil : info.liveSessionId
    }

    /// The conversation continues in `successor`; what was loaded of the live part stays as an earlier part.
    mutating func move(to successor: String, leaving part: ChatThreadPart) {
        if !chain.contains(successor) {
            let end = chain.firstIndex(of: liveSessionId).map { chain[...$0] } ?? [liveSessionId]
            chain = Array(end) + [successor]
        }
        liveSessionId = successor
        apply(part)
    }

    /// Add or replace a loaded earlier part, keeping the conversation's order.
    mutating func apply(_ part: ChatThreadPart) {
        shown.removeAll { $0.sessionId == part.sessionId }
        shown.append(part)
        let order = chain
        shown.sort { (order.firstIndex(of: $0.sessionId) ?? order.count) < (order.firstIndex(of: $1.sessionId) ?? order.count) }
    }

    /// A part between the oldest loaded one and the live one that isn't loaded (two handoffs while away).
    var missingSessionId: String? {
        guard let oldest = shown.first else { return nil }
        let loaded = Set(shown.map(\.sessionId))
        let from = position(oldest.sessionId), to = position(liveSessionId)
        guard from < to, to < chain.count else { return nil }
        return chain[from..<to].reversed().first { !loaded.contains($0) }
    }

    /// Opening: one earlier part when the live part is shorter than its window, never more.
    func openStep(liveComplete: Bool, initial: Int) -> ChatThreadStep? {
        guard liveComplete, shown.isEmpty, let previous = session(before: liveSessionId) else { return nil }
        return .read(sessionId: previous, limit: initial)
    }

    /// One press of "Load earlier"; nil when the first part is complete.
    func earlierStep(liveComplete: Bool, initial: Int, step: Int) -> ChatThreadStep? {
        if let missing = missingSessionId { return .read(sessionId: missing, limit: initial) }
        if let oldest = shown.first {
            if !oldest.complete { return .read(sessionId: oldest.sessionId, limit: oldest.limit + step) }
            return session(before: oldest.sessionId).map { .read(sessionId: $0, limit: initial) }
        }
        if !liveComplete { return .widenLive }
        return session(before: liveSessionId).map { .read(sessionId: $0, limit: initial) }
    }

    /// A part that continues the conversation but has no marked handoff message still gets a plain "Handoff" row.
    func needsPlainRow(sessionId: String, messages: [OpencodeMessage], complete: Bool) -> Bool {
        complete && position(sessionId) > 0 && position(sessionId) < chain.count
            && !messages.contains { $0.view?.handoff == true }
    }

    /// The read's error says the session itself is gone (any other failure can be tried again).
    static func isSessionGone(_ error: Error) -> Bool {
        guard case MantaError.server(let message) = error else { return false }
        return message.hasPrefix("opencode listMessages 404")
    }

    private func position(_ sessionId: String) -> Int {
        chain.firstIndex(of: sessionId) ?? chain.count
    }

    private func session(before sessionId: String) -> String? {
        let index = position(sessionId)
        return index > 0 && index < chain.count ? chain[index - 1] : nil
    }
}
