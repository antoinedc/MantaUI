import Foundation

// ===========================================================================
// Auto-handoff — pure models + decisions (spec 2026-10-26-auto-handoff §3, §6.4,
// §7, §8, §9, §11, §15).
//
// Foundation-only on purpose so it compiles in the Linux `swift test` view of
// the app (Package.swift). Everything that draws or does I/O lives in
// `HandoffStore.swift` / `HandoffViews.swift`; the decisions they make — what
// the thread's row says, what VoiceOver says, whether the chat on screen should
// switch to a successor — live here so they are unit-tested without a view or a
// box.
//
// Decoding is deliberately tolerant: the server half is built against the same
// contract by someone else, so an absent optional field or an unknown state
// string must degrade to "not shown", never throw the whole reply away.
// ===========================================================================

// MARK: - Record

/// A handoff record's lifecycle state (§11). An unknown wire string is kept
/// verbatim so a newer box never breaks an older app.
enum HandoffState: Equatable, Sendable {
    case requested, generating, ready, starting, committed, failed, cancelled
    case other(String)

    init(wire: String) {
        switch wire {
        case "requested": self = .requested
        case "generating": self = .generating
        case "ready": self = .ready
        case "starting": self = .starting
        case "committed": self = .committed
        case "failed": self = .failed
        case "cancelled": self = .cancelled
        default: self = .other(wire)
        }
    }
}

/// How a start lands: `clear` replaces the predecessor in its window, `newSession`
/// branches into a new window (§1).
enum HandoffHow: String, Sendable {
    case clear = "clear"
    case newSession = "new-session"
}

/// What the successor is given (§1): `send` = the handoff text is its first turn,
/// `draft` = it is placed in the composer unsent.
enum HandoffDisposition: String, Sendable {
    case send
    case draft
    case armed
}

struct HandoffRecord: Decodable, Equatable, Sendable, Identifiable {
    var id: String
    var fromSessionId: String
    var successorId: String?
    var messageId: String?
    var kind: String?
    var trigger: String
    var state: HandoffState
    var step: String?
    var how: String?
    var disposition: String?
    var text: String
    var reason: String?
    /// Not part of the §11 contract; shown in the continuation notice only when
    /// the box happens to report it.
    var contextTokens: Double?
    var createdAt: Double?
    var updatedAt: Double?

    init(
        id: String,
        fromSessionId: String,
        successorId: String? = nil,
        messageId: String? = nil,
        kind: String? = nil,
        trigger: String = "user",
        state: HandoffState,
        step: String? = nil,
        how: String? = nil,
        disposition: String? = nil,
        text: String = "",
        reason: String? = nil,
        contextTokens: Double? = nil,
        createdAt: Double? = nil,
        updatedAt: Double? = nil
    ) {
        self.id = id
        self.fromSessionId = fromSessionId
        self.successorId = successorId
        self.messageId = messageId
        self.kind = kind
        self.trigger = trigger
        self.state = state
        self.step = step
        self.how = how
        self.disposition = disposition
        self.text = text
        self.reason = reason
        self.contextTokens = contextTokens
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, fromSessionId, successorId, messageId, kind, trigger, state, step
        case how, disposition, text, reason, contextTokens, createdAt, updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        fromSessionId = (try? c.decodeIfPresent(String.self, forKey: .fromSessionId)) ?? ""
        successorId = Self.nonEmpty(try? c.decodeIfPresent(String.self, forKey: .successorId))
        messageId = Self.nonEmpty(try? c.decodeIfPresent(String.self, forKey: .messageId))
        kind = try? c.decodeIfPresent(String.self, forKey: .kind)
        trigger = (try? c.decodeIfPresent(String.self, forKey: .trigger)) ?? ""
        state = HandoffState(wire: (try? c.decodeIfPresent(String.self, forKey: .state)) ?? "")
        step = try? c.decodeIfPresent(String.self, forKey: .step)
        how = try? c.decodeIfPresent(String.self, forKey: .how)
        disposition = try? c.decodeIfPresent(String.self, forKey: .disposition)
        text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        reason = Self.nonEmpty(try? c.decodeIfPresent(String.self, forKey: .reason))
        contextTokens = try? c.decodeIfPresent(Double.self, forKey: .contextTokens)
        createdAt = try? c.decodeIfPresent(Double.self, forKey: .createdAt)
        updatedAt = try? c.decodeIfPresent(Double.self, forKey: .updatedAt)
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let value = s, !value.isEmpty else { return nil }
        return value
    }
}

/// `{handoff}` on create/get/start/retry; a bare record is accepted too, so a
/// box that unwraps the envelope still decodes.
struct HandoffEnvelope: Decodable, Sendable {
    let handoff: HandoffRecord

    private enum Keys: String, CodingKey { case handoff }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if c.contains(.handoff) {
            handoff = try c.decode(HandoffRecord.self, forKey: .handoff)
        } else {
            handoff = try HandoffRecord(from: decoder)
        }
    }
}

struct HandoffLinks: Decodable, Equatable, Sendable {
    var replacedBy: String?
    var replaces: String?
    var branchedFrom: String?
    var branches: [String]

    init(replacedBy: String? = nil, replaces: String? = nil, branchedFrom: String? = nil, branches: [String] = []) {
        self.replacedBy = replacedBy
        self.replaces = replaces
        self.branchedFrom = branchedFrom
        self.branches = branches
    }

    private enum CodingKeys: String, CodingKey { case replacedBy, replaces, branchedFrom, branches }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func id(_ key: CodingKeys) -> String? {
            guard let s = (try? c.decodeIfPresent(String.self, forKey: key)) ?? nil, !s.isEmpty else { return nil }
            return s
        }
        replacedBy = id(.replacedBy)
        replaces = id(.replaces)
        branchedFrom = id(.branchedFrom)
        branches = (try? c.decodeIfPresent([String].self, forKey: .branches)) ?? []
    }
}

/// One row of `chain.predecessors` in `handoff:list` (spec §"Seam pins"): the
/// sessions before the one asked about, nearest first, then — last — the session
/// the chain was branched from (`branchedFrom: true`). The box looks the title up
/// itself; a title it could not read is absent and a session opencode no longer
/// has says `deleted`.
struct HandoffChainEntry: Decodable, Equatable, Sendable {
    var id: String
    var title: String?
    var deleted: Bool
    var branchedFrom: Bool

    init(id: String, title: String? = nil, deleted: Bool = false, branchedFrom: Bool = false) {
        self.id = id
        self.title = title
        self.deleted = deleted
        self.branchedFrom = branchedFrom
    }

    private enum CodingKeys: String, CodingKey { case id, title, deleted, branchedFrom }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        let name = ((try? c.decodeIfPresent(String.self, forKey: .title)) ?? nil)?.trimmingCharacters(in: .whitespacesAndNewlines)
        title = (name?.isEmpty ?? true) ? nil : name
        deleted = ((try? c.decodeIfPresent(Bool.self, forKey: .deleted)) ?? nil) ?? false
        branchedFrom = ((try? c.decodeIfPresent(Bool.self, forKey: .branchedFrom)) ?? nil) ?? false
    }
}

/// A successor's pending delivery state (§7): the armed `preamble`, on an older box.
struct HandoffContinuation: Decodable, Equatable, Sendable {
    var preamble: String?

    init(preamble: String? = nil) {
        self.preamble = preamble
    }

    private enum CodingKeys: String, CodingKey { case preamble }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let text = (try? c.decodeIfPresent(String.self, forKey: .preamble)) ?? nil
        preamble = (text?.isEmpty ?? true) ? nil : text
    }

    /// The armed preamble is shown only while it is unconsumed (the box clears it
    /// once the first admitted message is accepted).
    var hasPreamble: Bool { !(preamble ?? "").isEmpty }
}

/// `handoff:list` → `{records, links, continuation?}`. A malformed record is
/// dropped rather than failing the whole list.
struct HandoffListResult: Decodable, Equatable, Sendable {
    var records: [HandoffRecord]
    var links: HandoffLinks?
    var continuation: HandoffContinuation?
    /// `chain.predecessors`, or nil on a box that predates it (the client then
    /// walks `links` one hop at a time instead).
    var chain: [HandoffChainEntry]?

    init(records: [HandoffRecord] = [], links: HandoffLinks? = nil, continuation: HandoffContinuation? = nil, chain: [HandoffChainEntry]? = nil) {
        self.records = records
        self.links = links
        self.continuation = continuation
        self.chain = chain
    }

    private enum CodingKeys: String, CodingKey { case records, links, continuation, chain }
    private struct Chain: Decodable {
        let predecessors: [HandoffChainEntry]
        private enum Keys: String, CodingKey { case predecessors }
        private struct Lossy: Decodable {
            let entry: HandoffChainEntry?
            init(from decoder: Decoder) throws { entry = try? HandoffChainEntry(from: decoder) }
        }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            let lossy = (try? c.decodeIfPresent([Lossy].self, forKey: .predecessors)) ?? []
            predecessors = lossy.compactMap(\.entry)
        }
    }
    private struct Lossy: Decodable {
        let record: HandoffRecord?
        init(from decoder: Decoder) throws { record = try? HandoffRecord(from: decoder) }
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let lossy = (try? c.decodeIfPresent([Lossy].self, forKey: .records)) ?? []
        records = lossy.compactMap(\.record)
        links = (try? c.decodeIfPresent(HandoffLinks.self, forKey: .links)) ?? nil
        continuation = (try? c.decodeIfPresent(HandoffContinuation.self, forKey: .continuation)) ?? nil
        chain = ((try? c.decodeIfPresent(Chain.self, forKey: .chain)) ?? nil)?.predecessors
    }
}

// MARK: - Bus event + the shape reconciliation reads

/// The facts reconciliation needs, shared by a full record and a bus event.
struct HandoffCommit: Equatable, Sendable {
    var id: String
    var fromSessionId: String
    var successorId: String?
    var state: HandoffState
    var how: String?
    var disposition: String?
}

extension HandoffRecord {
    var commit: HandoffCommit {
        HandoffCommit(id: id, fromSessionId: fromSessionId, successorId: successorId,
                      state: state, how: how, disposition: disposition)
    }
}

/// `{kind:"handoff", payload:{id, fromSessionId, successorId?, state, how?, disposition?}}`
/// published on every change (§11).
struct HandoffBusEvent: Decodable, Equatable, Sendable {
    var id: String
    var fromSessionId: String
    var successorId: String?
    var state: HandoffState
    var how: String?
    var disposition: String?

    private enum CodingKeys: String, CodingKey { case id, fromSessionId, successorId, state, how, disposition }

    init(id: String, fromSessionId: String, successorId: String? = nil, state: HandoffState,
         how: String? = nil, disposition: String? = nil) {
        self.id = id
        self.fromSessionId = fromSessionId
        self.successorId = successorId
        self.state = state
        self.how = how
        self.disposition = disposition
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        fromSessionId = (try? c.decodeIfPresent(String.self, forKey: .fromSessionId)) ?? ""
        let succ = (try? c.decodeIfPresent(String.self, forKey: .successorId)) ?? nil
        successorId = (succ?.isEmpty ?? true) ? nil : succ
        state = HandoffState(wire: (try? c.decodeIfPresent(String.self, forKey: .state)) ?? "")
        how = (try? c.decodeIfPresent(String.self, forKey: .how)) ?? nil
        disposition = (try? c.decodeIfPresent(String.self, forKey: .disposition)) ?? nil
    }

    var commit: HandoffCommit {
        HandoffCommit(id: id, fromSessionId: fromSessionId, successorId: successorId,
                      state: state, how: how, disposition: disposition)
    }

    /// nil for any other frame kind or a payload that is not a handoff event.
    static func from(frame: MantaStreamFrame) -> HandoffBusEvent? {
        guard frame.kind == "handoff" else { return nil }
        return (try? frame.decodedPayload(HandoffBusEvent.self)) ?? nil
    }
}

// MARK: - Tool part

/// An agent's `handoff` call draws nothing of its own (the thread's row speaks for it); an errored one stays an
/// ordinary failed tool line.
enum HandoffTool {
    static func isHandoffTool(_ part: OpencodePart) -> Bool {
        guard part.type == "tool" else { return false }
        return (ChatJSON.string(part.extra["tool"]) ?? "").lowercased() == "handoff"
    }

    static func drawsNothing(_ part: OpencodePart) -> Bool {
        guard isHandoffTool(part) else { return false }
        let state = ChatJSON.object(part.extra["state"]) ?? [:]
        return (ChatJSON.string(state["status"]) ?? "").lowercased() != "error"
    }
}

// MARK: - The row and the pause (one-conversation spec §4)

/// What the box says stands at the end of the thread (`thread:get` → `handoff`). The app never works out the state or
/// the pause itself, and never times either.
struct HandoffThreadState: Decodable, Equatable, Sendable {
    enum State: String, Sendable { case suggested, waiting, running, failed }

    var id: String
    var state: State
    var paused: Bool
    var reason: String?

    init(id: String, state: State, paused: Bool = false, reason: String? = nil) {
        self.id = id
        self.state = state
        self.paused = paused
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey { case id, state, paused, reason }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        let wire = try c.decode(String.self, forKey: .state)
        guard let known = State(rawValue: wire) else {
            throw DecodingError.dataCorruptedError(forKey: .state, in: c, debugDescription: "unknown handoff state \(wire)")
        }
        state = known
        paused = (try? c.decodeIfPresent(Bool.self, forKey: .paused)) ?? false
        let why = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? nil
        reason = (why?.isEmpty ?? true) ? nil : why
    }

    /// A box that queues (`handoff-queue-1`) never pauses the composer; it still says `paused` for older apps.
    func pausing(boxQueues: Bool) -> HandoffThreadState {
        guard boxQueues else { return self }
        var row = self
        row.paused = false
        return row
    }

    /// The row of a box without `handoff-run-1`, from its records: it offers a suggestion (or says a handoff failed /
    /// is starting) and never pauses. Same choice as the box's own `handoffRow` (src/server/handoff/thread.mjs).
    static func fromRecords(_ records: [HandoffRecord], sessionId: String) -> HandoffThreadState? {
        let mine = records.filter { $0.fromSessionId == sessionId }
        if let starting = mine.first(where: { $0.state == .starting && $0.how == HandoffHow.clear.rawValue }) {
            return HandoffThreadState(id: starting.id, state: .running)
        }
        let settled = mine
            .filter { $0.state == .ready || $0.state == .failed }
            .max { ($0.createdAt ?? 0) < ($1.createdAt ?? 0) }
        guard let settled else { return nil }
        if settled.state == .ready { return HandoffThreadState(id: settled.id, state: .suggested) }
        return HandoffThreadState(id: settled.id, state: .failed, reason: settled.reason)
    }
}

/// The words of the row, the paused composer and VoiceOver (mockup `docs/screens/handoff/proposal.html`).
enum HandoffWords {
    static let suggestion = "This conversation is getting long"
    static let handOff = "Hand off"
    static let waiting = "Handing off when this turn ends…"
    static let running = "Handing off…"
    static let failedLead = "Couldn’t hand off"
    /// What a blocked command or retry says while the composer is paused.
    static let blocked = "You can write again in a moment."
    /// What Compact says during a handoff on a box that queues (the box's own words for a slash command).
    static let starting = "A handoff is starting — try again in a moment."

    /// What follows `failedLead`.
    static func failedRest(_ reason: String?) -> String {
        var why = (reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        while why.hasSuffix(".") { why.removeLast() }
        return why.isEmpty ? ". You can keep writing." : ": \(why). You can keep writing."
    }

    static func failed(_ reason: String?) -> String { failedLead + failedRest(reason) }

    /// Why the composer takes no input.
    static func pausedWhy(draft: String) -> String {
        draft.isEmpty ? blocked : "Your draft is kept. You can write again in a moment."
    }
}

/// VoiceOver says the start, the end and the failure of a handoff once each, however often the box is read.
/// Fed with every answer of the box, never with a rebuild of the screen.
struct HandoffAnnouncer: Equatable, Sendable {
    private var read = false
    private var said: Set<String> = []
    /// The handoff seen running, the session it ran in, and whether it paused the composer.
    private var running: (id: String, sessionId: String, paused: Bool)?

    static func == (a: HandoffAnnouncer, b: HandoffAnnouncer) -> Bool {
        a.read == b.read && a.said == b.said && a.running?.id == b.running?.id
            && a.running?.sessionId == b.running?.sessionId && a.running?.paused == b.running?.paused
    }

    mutating func announce(_ row: HandoffThreadState?, sessionId: String, draft: String) -> String? {
        let first = !read
        read = true
        if let row, row.state == .running {
            let paused = row.paused || (running?.id == row.id && running?.paused == true)
            running = (row.id, sessionId, paused)
            guard said.insert("start:" + row.id).inserted else { return nil }
            return row.paused ? "Handing off. " + HandoffWords.pausedWhy(draft: draft) : "Handing off."
        }
        if let row, row.state == .failed {
            running = nil
            // A failure already there when the chat was opened is old news.
            guard said.insert("failed:" + row.id).inserted, !first else { return nil }
            return HandoffWords.failed(row.reason)
        }
        guard let was = running else { return nil }
        running = nil
        // Done is the conversation having moved on; a row that only left (or went back to waiting) is not.
        guard was.sessionId != sessionId, said.insert("done:" + was.id).inserted else { return nil }
        return was.paused ? "Handoff done. You can write again." : "Handoff done."
    }
}

/// The paused text box is read-only, not disabled (the keyboard stays up): an edit is undone, the caret going back to
/// where it was before the edit.
enum HandoffPausedEdit {
    static func caret(kept: String, typed: String) -> Int {
        let prefix = sharedUTF16(kept, typed)
        // A deletion ends where the untouched tail begins: the caret was there, after what went.
        guard typed.count < kept.count else { return prefix }
        let tail = sharedUTF16(String(kept.reversed()), String(typed.reversed()))
        return kept.utf16.count - min(tail, typed.utf16.count - prefix)
    }

    /// The length of the characters both start with.
    private static func sharedUTF16(_ a: String, _ b: String) -> Int {
        zip(a, b).prefix { $0 == $1 }.reduce(0) { $0 + $1.0.utf16.count }
    }
}

// MARK: - Carried-over context (older box)

/// The held handoff text's block collapses past ~12 lines.
enum HandoffCardLogic {
    static let collapsedLineLimit = 12

    static func isCollapsible(_ text: String) -> Bool {
        text.components(separatedBy: "\n").count > collapsedLineLimit
    }

    /// The first ~12 lines when collapsed, the whole text when expanded.
    static func visibleText(_ text: String, expanded: Bool) -> String {
        guard !expanded, isCollapsible(text) else { return text }
        return text.components(separatedBy: "\n").prefix(collapsedLineLimit).joined(separator: "\n")
    }
}

// MARK: - Reconciliation (§6.4)

enum HandoffReconcile {
    enum Action: Equatable, Sendable {
        case none
        /// A committed REPLACEMENT while viewing the predecessor: show the successor.
        case switchTo(String)
    }

    /// Decide what the chat on screen (`viewing`) should do about a commit. A replacement switches whatever device
    /// is showing the predecessor; a branch moves no phone.
    static func action(viewing: String, commit: HandoffCommit) -> Action {
        guard commit.state == .committed,
              let successor = commit.successorId, !successor.isEmpty,
              successor != viewing,
              commit.fromSessionId == viewing,
              commit.how == HandoffHow.clear.rawValue else { return .none }
        return .switchTo(successor)
    }

    /// Reconnect/load path: the box's replacement link says this session has
    /// been replaced even though no frame was seen.
    static func action(viewing: String, links: HandoffLinks?) -> Action {
        guard let next = links?.replacedBy, !next.isEmpty, next != viewing else { return .none }
        return .switchTo(next)
    }

    /// Cached records of this chat that a fresh `handoff:list` no longer has: the
    /// box deletes an automatic handoff that finds the chat busy, so merging the
    /// list alone would leave its row up. `known` is the ids held when the
    /// request was SENT — one learned while it was in flight may not be in the
    /// answer yet.
    static func vanished(
        viewing: String,
        cached: [String: HandoffRecord],
        known: Set<String>,
        listed: [HandoffRecord]
    ) -> Set<String> {
        let gone = known.subtracting(listed.map(\.id))
        return gone.filter { cached[$0]?.fromSessionId == viewing }
    }
}

// MARK: - Composer carry-over (§8)

enum HandoffComposerCarry {
    /// Text moved from the predecessor's composer onto the successor's. A
    /// successor that already holds a draft (Edit first) keeps it on top and the
    /// carried text is appended below it — never overwritten.
    static func appendBelow(_ base: String, _ added: String) -> String {
        let a = added.trimmingCharacters(in: .whitespacesAndNewlines)
        if a.isEmpty { return base }
        let b = base.trimmingCharacters(in: .whitespacesAndNewlines)
        if b.isEmpty { return added }
        return base.trimmingCharacters(in: .newlines) + "\n\n" + added
    }

    /// Attachments move without duplicates; an id already present is kept once.
    static func appendAttachments<A: Identifiable & Equatable>(_ base: [A], _ added: [A]) -> [A] where A.ID: Hashable {
        var seen = Set(base.map(\.id))
        var result = base
        for item in added where !seen.contains(item.id) {
            seen.insert(item.id)
            result.append(item)
        }
        return result
    }
}

// MARK: - Handoff mode (§9)

enum HandoffMode: String, CaseIterable, Identifiable, Sendable {
    case auto, suggest, off

    var id: String { rawValue }

    var label: String {
        switch self {
        case .auto: return "Auto"
        case .suggest: return "Suggest"
        case .off: return "Off"
        }
    }

    var caption: String {
        switch self {
        case .auto: return "Hand off long chats automatically"
        case .suggest: return "Offer a handoff, never start one"
        case .off: return "Only when you or the agent ask"
        }
    }

    /// The server default is `auto`; an absent or unrecognised value reads as it.
    static func from(config: [String: JSONValue]?) -> HandoffMode {
        guard let raw = ChatJSON.string(config?["handoffMode"]), let mode = HandoffMode(rawValue: raw) else { return .auto }
        return mode
    }
}

// MARK: - Previous sessions + notice (§9)

struct HandoffPreviousEntry: Equatable, Identifiable, Sendable {
    enum Kind: Equatable, Sendable { case predecessor, branchedFrom }
    let sessionId: String
    let kind: Kind
    /// The box's title for it, when it could read one.
    var title: String? = nil
    /// The session no longer exists on the box; opening it says so.
    var deleted = false
    var id: String { "\(kind == .predecessor ? "p" : "b"):\(sessionId)" }
}

enum HandoffPrevious {
    /// What the desktop shows for a session with no title.
    static let untitled = "Untitled session"

    /// The row's text: the session's name, or "Branched from <name>" for the
    /// session a chain was branched from. `fallbackTitle` is a name learned some
    /// other way (the session list) for an entry the box sent without one.
    static func label(_ entry: HandoffPreviousEntry, fallbackTitle: String? = nil) -> String {
        let name = displayTitle(entry, fallbackTitle: fallbackTitle)
        return entry.kind == .branchedFrom ? "Branched from \(name)" : name
    }

    static func displayTitle(_ entry: HandoffPreviousEntry, fallbackTitle: String? = nil) -> String {
        for candidate in [entry.title, fallbackTitle] {
            if let name = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty { return name }
        }
        return untitled
    }

    /// The list from the box's own `chain.predecessors` — already newest first,
    /// with the branch origin last. One entry per session.
    static func entries(chain: [HandoffChainEntry]) -> [HandoffPreviousEntry] {
        var seen = Set<String>()
        var out: [HandoffPreviousEntry] = []
        for item in chain where !item.id.isEmpty && seen.insert(item.id).inserted {
            out.append(HandoffPreviousEntry(
                sessionId: item.id,
                kind: item.branchedFrom ? .branchedFrom : .predecessor,
                title: item.title,
                deleted: item.deleted
            ))
        }
        return out
    }

    /// The lineage walk: `lineage[0]` is the session on screen, then its
    /// predecessor, and so on. Each predecessor is listed nearest-first (newest
    /// first); a branch origin follows the lineage member it belongs to.
    static func entries(lineage: [(sessionId: String, links: HandoffLinks?)]) -> [HandoffPreviousEntry] {
        var out: [HandoffPreviousEntry] = []
        var seen = Set<String>()
        for (index, member) in lineage.enumerated() {
            if index > 0, seen.insert("p:" + member.sessionId).inserted {
                out.append(HandoffPreviousEntry(sessionId: member.sessionId, kind: .predecessor))
            }
            if let origin = member.links?.branchedFrom, !origin.isEmpty, seen.insert("b:" + origin).inserted {
                out.append(HandoffPreviousEntry(sessionId: origin, kind: .branchedFrom))
            }
        }
        return out
    }

    /// The notice at the top of a successor: "Continued from <title> — handed off
    /// at 182k tokens". `tokens` is shown only when the box reported it.
    struct Notice: Equatable, Sendable {
        let text: String
        /// The session "View previous" opens.
        let previousSessionId: String
    }

    /// The "Previous sessions" rows. None when `threaded`: the box keeps the conversation as one.
    static func listed(_ entries: [HandoffPreviousEntry], threaded: Bool) -> [HandoffPreviousEntry] {
        threaded ? [] : entries
    }

    static func notice(links: HandoffLinks?, title: (String) -> String?, handedOffTokens: Double?,
                       threaded: Bool = false) -> Notice? {
        // A continued conversation reads as one: nothing to say about it.
        if threaded, links?.replaces?.isEmpty == false { return nil }
        if let from = links?.replaces, !from.isEmpty {
            var text = "Continued from \(title(from) ?? "previous session")"
            if let tokens = handedOffTokens, tokens > 0 { text += " — handed off at \(UsageMeters.formatTokens(tokens)) tokens" }
            return Notice(text: text, previousSessionId: from)
        }
        if let origin = links?.branchedFrom, !origin.isEmpty {
            return Notice(text: "Branched from \(title(origin) ?? "previous session")", previousSessionId: origin)
        }
        return nil
    }
}

// MARK: - Errors

enum HandoffFailure {
    /// A user-facing line for a failed handoff call. The box's error string is a
    /// short code; only the ones a person can act on get their own wording.
    static func message(_ error: Error, doing action: String) -> String {
        let raw: String
        switch error {
        case MantaError.server(let s): raw = s.lowercased()
        case MantaError.transport(let s): raw = s.lowercased()
        case MantaError.authRequired: return "\(action) — sign in again"
        default: raw = ""
        }
        if raw.contains("already_started") { return "That handoff was already started" }
        if raw.contains("busy") { return "\(action) — the session is busy, try again in a moment" }
        if raw.contains("not_ready") { return "\(action) — the handoff isn't ready yet" }
        if raw.contains("expired") || raw.contains("not found") { return "This handoff has expired" }
        return "\(action) — check the connection"
    }

    static func isAlreadyStarted(_ error: Error) -> Bool {
        if case MantaError.server(let s) = error { return s.lowercased().contains("already_started") }
        return false
    }
}

/// One answer of the box about the row, with the session it was read on. nil until the box has answered.
struct HandoffReading: Equatable, Sendable {
    var sessionId: String
    var row: HandoffThreadState?
}
