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
    /// The row at the end of the thread and the composer's pause (`handoff-run-1`); nil when there is nothing to show.
    var handoff: HandoffThreadState? = nil
}

extension ChatThreadInfo {
    private enum CodingKeys: String, CodingKey { case threadId, liveSessionId, parts, handoff }

    /// A row this build can't read is no row: it never costs the conversation.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threadId = try c.decode(String.self, forKey: .threadId)
        liveSessionId = try c.decode(String.self, forKey: .liveSessionId)
        parts = try c.decode([Part].self, forKey: .parts)
        handoff = (try? c.decodeIfPresent(HandoffThreadState.self, forKey: .handoff)) ?? nil
    }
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
    /// Ask the box again which sessions form the conversation: it couldn't say.
    case lookUp
}

/// Where a jump to a message stands, as far as the earlier parts go.
enum ChatThreadJump: Equatable, Sendable {
    case present
    case tooFarBack
    case notFound
    case read(sessionId: String, limit: Int)
}

/// Links into a conversation, which may name a session it has since left.
struct ThreadRoutes: Sendable {
    enum Landing: Equatable, Sendable {
        /// The conversation is on screen: it takes the link itself.
        case stay
        case open
    }

    private var latest = 0
    /// The session being looked up for a message link. Only while it is: a chat left behind has to open again,
    /// whatever is still on the stack. A chat on screen is the caller's `onScreen`.
    private var lookingUp: String?

    mutating func begin() -> Int {
        latest += 1
        lookingUp = nil
        return latest
    }

    /// false: something else was opened since that ticket was taken.
    func isCurrent(_ ticket: Int) -> Bool { ticket == latest }

    /// nil: that session is being looked up already, and the first lookup opens it.
    mutating func lookUp(_ sessionID: String) -> Int? {
        guard lookingUp != sessionID else { return nil }
        let ticket = begin()
        lookingUp = sessionID
        return ticket
    }

    /// nil = a newer link or navigation came in while this one was being looked up.
    mutating func landing(_ ticket: Int, asked: String, live: String, onScreen: Set<String>) -> Landing? {
        guard ticket == latest else { return nil }
        lookingUp = nil
        return onScreen.contains(asked) || onScreen.contains(live) ? .stay : .open
    }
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
    /// A read that lacks something already loaded (older or narrower) only counts as the window asked for.
    mutating func apply(_ read: ChatThreadPart) {
        var part = read
        if let old = shown.first(where: { $0.sessionId == read.sessionId }), !read.deleted {
            if !Set(old.messages.map(\.info.id)).isSubset(of: read.messages.map(\.info.id)) { part = old }
            part.complete = part.complete || old.complete
            part.limit = max(old.limit, read.limit)
        }
        shown.removeAll { $0.sessionId == part.sessionId }
        shown.append(part)
        let order = chain
        shown.sort { (order.firstIndex(of: $0.sessionId) ?? order.count) < (order.firstIndex(of: $1.sessionId) ?? order.count) }
    }

    /// The earlier parts with nothing missing between them and the live one, oldest first. Nothing above a part
    /// whose start isn't read yet: its own older messages belong in between.
    var visible: [ChatThreadPart] {
        var index = position(liveSessionId)
        var out: [ChatThreadPart] = []
        while index > 0, index < chain.count, let part = shown.first(where: { $0.sessionId == chain[index - 1] }) {
            out.append(part)
            guard part.complete else { break }
            index -= 1
        }
        return out.reversed()
    }

    /// Whether the screen on `current` may follow a switch announced for `source`: only from the session it shows,
    /// and only forwards.
    static func allowsMove(_ thread: ChatThread?, current: String, from source: String, to successor: String) -> Bool {
        guard source == current, successor != current, !successor.isEmpty else { return false }
        guard let thread, thread.chain.contains(successor) else { return true }
        return thread.position(successor) > thread.position(current)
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
        if let oldest = visible.first {
            if !oldest.complete { return .read(sessionId: oldest.sessionId, limit: oldest.limit + step) }
            return session(before: oldest.sessionId).map { .read(sessionId: $0, limit: initial) }
        }
        if !liveComplete, shown.isEmpty { return .widenLive }
        return session(before: liveSessionId).map { .read(sessionId: $0, limit: initial) }
    }

    /// `earlierStep`, also while the box hasn't been able to say which sessions form the conversation: earlier
    /// history is then unknown, not absent.
    static func loadStep(_ thread: ChatThread?, lookupFailed: Bool, liveComplete: Bool,
                         initial: Int, step: Int) -> ChatThreadStep? {
        if let thread, !lookupFailed {
            return thread.earlierStep(liveComplete: liveComplete, initial: initial, step: step)
        }
        if !liveComplete { return .widenLive }
        return lookupFailed ? .lookUp : nil
    }

    /// The next move of a jump to `target`, held by `part` when the link said which. `cap` bounds only the reading
    /// of that part (and older ones); a newer part in between is read whole, or nothing below it could be shown.
    func jump(to target: String, in part: String?, cap: Int) -> ChatThreadJump {
        let parts = visible
        if parts.contains(where: { $0.messages.contains { $0.info.id == target } }) { return .present }
        if let oldest = parts.first, !oldest.complete, oldest.limit >= cap,
           part.map({ $0 == liveSessionId || position(oldest.sessionId) <= position($0) }) ?? true {
            return .tooFarBack
        }
        guard case .read(let id, let limit)? = earlierStep(liveComplete: true, initial: cap, step: cap) else {
            return .notFound
        }
        return .read(sessionId: id, limit: limit)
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
