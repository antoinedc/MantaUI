import Foundation

// ===========================================================================
// Background messages — what the box RECORDED about every delivery it made on a
// conversation's behalf (a scheduled check, a webhook, a peer message, a plugin
// result, a tracker question, a finished job).
//
// Spec: docs/specs/consolidated-work/2026-12-13-fix-design-background.md §4.
//
// FOUNDATION ONLY, so the Linux package (`verify.sh`) compiles and tests it.
// Server-first: the box decides what a receipt's state IS; this file decodes it,
// keeps one scope's list consistent (pages, stale replies, errors) and words it
// for the screen. It never decides whether a delivery happened.
//
// Three rules the rest of the app depends on:
//   1. A receipt is NEVER dropped for being unfamiliar. An unknown origin, state
//      or reason decodes to `.unknown(raw)` and still draws a row (a newer box
//      than this app must not hide a failure it learned a new word for).
//   2. A reply that cannot be read is an ERROR, not "no receipts": the rows
//      already on screen stay, and the screen says it is unavailable.
//   3. A reply for a scope or page the screen has moved on from is discarded.
// ===========================================================================

// MARK: - Wire vocabulary

enum BackgroundOrigin: Equatable, Hashable, Sendable {
    case schedule, routine, peer, webhook, plugin, tracker, job
    case unknown(String)

    init(wire: String) {
        switch wire {
        case "schedule": self = .schedule
        case "routine": self = .routine
        case "peer": self = .peer
        case "webhook": self = .webhook
        case "plugin": self = .plugin
        case "tracker": self = .tracker
        case "job": self = .job
        default: self = .unknown(wire)
        }
    }
}

enum BackgroundState: Equatable, Hashable, Sendable {
    case waiting, sending, posted, folded, cancelled, failed
    case unknown(String)

    init(wire: String) {
        switch wire {
        case "waiting": self = .waiting
        case "sending": self = .sending
        case "posted": self = .posted
        case "folded": self = .folded
        case "cancelled": self = .cancelled
        case "failed": self = .failed
        default: self = .unknown(wire)
        }
    }
}

enum BackgroundReason: Equatable, Hashable, Sendable {
    case busy, retry, sameCheck, scheduleCancelled, targetGone, notSent, unconfirmed
    case unknown(String)

    init(wire: String) {
        switch wire {
        case "busy": self = .busy
        case "retry": self = .retry
        case "same-check": self = .sameCheck
        case "schedule-cancelled": self = .scheduleCancelled
        case "target-gone": self = .targetGone
        case "not-sent": self = .notSent
        case "unconfirmed": self = .unconfirmed
        default: self = .unknown(wire)
        }
    }
}

/// `{ok:false, code}` — the box's refusal, with the code it sent.
enum BackgroundCode: Equatable, Hashable, Sendable {
    case invalid, notFound, unavailable
    case unknown(String)

    init(wire: String) {
        switch wire {
        case "INVALID": self = .invalid
        case "NOT_FOUND": self = .notFound
        case "UNAVAILABLE": self = .unavailable
        default: self = .unknown(wire)
        }
    }
}

// MARK: - Receipt

/// One delivery the box recorded. `at` is UTC epoch ms. `messageId` is set only
/// once the prompt is confirmed in the transcript (and is shared by the members
/// folded into it).
struct BackgroundReceipt: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let at: Double
    let origin: BackgroundOrigin
    let topicId: String?
    let project: String?
    let messageId: String?
    let state: BackgroundState
    let reason: BackgroundReason?
    let leaderId: String?

    init(id: String, at: Double, origin: BackgroundOrigin, topicId: String? = nil, project: String? = nil,
         messageId: String? = nil, state: BackgroundState, reason: BackgroundReason? = nil, leaderId: String? = nil) {
        self.id = id
        self.at = at
        self.origin = origin
        self.topicId = topicId
        self.project = project
        self.messageId = messageId
        self.state = state
        self.reason = reason
        self.leaderId = leaderId
    }

    private enum CodingKeys: String, CodingKey {
        case id, at, origin, topicId, project, messageId, state, reason, leaderId
    }

    /// Strict on what identifies and orders a row (`id`, `at`, `origin`, `state`) and on the TYPE of
    /// every field it carries; an absent nullable field is nil. Anything else throws, and the whole
    /// reply then reads as unavailable — a receipt skipped silently could be the failed one.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let id = try c.decode(String.self, forKey: .id)
        guard !id.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "empty receipt id")
        }
        let at = try c.decode(Double.self, forKey: .at)
        guard at.isFinite, at >= 0 else {
            throw DecodingError.dataCorruptedError(forKey: .at, in: c, debugDescription: "receipt time is not a UTC ms value")
        }
        self.id = id
        self.at = at
        origin = BackgroundOrigin(wire: try c.decode(String.self, forKey: .origin))
        state = BackgroundState(wire: try c.decode(String.self, forKey: .state))
        topicId = try c.decodeIfPresent(String.self, forKey: .topicId)
        project = try c.decodeIfPresent(String.self, forKey: .project)
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId)
        reason = try c.decodeIfPresent(String.self, forKey: .reason).map(BackgroundReason.init(wire:))
        leaderId = try c.decodeIfPresent(String.self, forKey: .leaderId)
    }

    var date: Date { Date(timeIntervalSince1970: at / 1000) }
    var isFailure: Bool { state == .failed }
}

// MARK: - Replies

struct BackgroundPage: Equatable, Sendable {
    var items: [BackgroundReceipt]
    var next: String?
    var failed: Int
}

/// `background:list` → `{ok:true, items, next, failed}` or `{ok:false, code}`.
enum BackgroundListReply: Decodable, Equatable, Sendable {
    case page(BackgroundPage)
    case refused(BackgroundCode)

    private enum CodingKeys: String, CodingKey { case ok, items, next, failed, code }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if try c.decode(Bool.self, forKey: .ok) {
            let items = try c.decode([BackgroundReceipt].self, forKey: .items)
            let failed = try c.decode(Int.self, forKey: .failed)
            guard failed >= 0 else {
                throw DecodingError.dataCorruptedError(forKey: .failed, in: c, debugDescription: "negative failed count")
            }
            let next = try c.decodeIfPresent(String.self, forKey: .next)
            // An empty cursor is not a cursor: reading it as one would page forever.
            self = .page(BackgroundPage(items: items, next: (next?.isEmpty ?? true) ? nil : next, failed: failed))
        } else {
            self = .refused(BackgroundCode(wire: try c.decode(String.self, forKey: .code)))
        }
    }
}

/// `background:detail` → `{ok:true, text}` or `{ok:false, code}`. The text is plain, inert display text.
enum BackgroundDetailReply: Decodable, Equatable, Sendable {
    case text(String)
    case refused(BackgroundCode)

    private enum CodingKeys: String, CodingKey { case ok, text, code }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if try c.decode(Bool.self, forKey: .ok) {
            self = .text(try c.decode(String.self, forKey: .text))
        } else {
            self = .refused(BackgroundCode(wire: try c.decode(String.self, forKey: .code)))
        }
    }
}

// MARK: - Requests

/// `background:list` input. A nil `sessionId` is the paired box's ORPHAN failures (no reachable chain);
/// a session id is that conversation's validated chain. `before` is the opaque cursor the box returned.
struct BackgroundListInput: Equatable, Sendable {
    var sessionId: String?
    var before: String?

    /// The RPC `args` array: exactly one object; `sessionId` is always present (JSON null for the orphan scope).
    var args: [Any] {
        var object: [String: Any] = ["sessionId": sessionId.map { $0 as Any } ?? NSNull()]
        if let before { object["before"] = before }
        return [object]
    }
}

struct BackgroundDetailInput: Equatable, Sendable {
    var sessionId: String?
    var id: String

    var args: [Any] {
        [["sessionId": sessionId.map { $0 as Any } ?? NSNull(), "id": id] as [String: Any]]
    }
}

// MARK: - The `background.changed` hint

/// `{kind:"background.changed", payload:{sessionId:string|null}}` — sent after a receipt commit in that scope.
/// No body: the client re-reads. A hint whose payload cannot be read is `.unknown` and counts for every scope
/// (a spare re-read is cheap; a missed one hides a failure).
struct BackgroundChangedHint: Equatable, Sendable {
    enum Scope: Equatable, Sendable {
        case session(String)
        case orphans
        case unknown
    }

    let scope: Scope

    private struct Payload: Decodable {
        let sessionId: String?
        private enum CodingKeys: String, CodingKey { case sessionId }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            guard c.contains(.sessionId) else {
                throw DecodingError.keyNotFound(CodingKeys.sessionId, .init(codingPath: [], debugDescription: "no sessionId"))
            }
            sessionId = try c.decode(String?.self, forKey: .sessionId)
        }
    }

    static let kind = "background.changed"

    static func from(frame: MantaStreamFrame) -> BackgroundChangedHint? {
        guard frame.kind == kind else { return nil }
        guard let payload = try? frame.decodedPayload(Payload.self) else { return BackgroundChangedHint(scope: .unknown) }
        guard let sessionId = payload.sessionId else { return BackgroundChangedHint(scope: .orphans) }
        return BackgroundChangedHint(scope: sessionId.isEmpty ? .unknown : .session(sessionId))
    }

    func affects(_ scope: BackgroundScope) -> Bool {
        switch self.scope {
        case .unknown: return true
        case .orphans: return scope.sessionId == nil
        case .session(let id): return scope.sessionId == id
        }
    }
}

/// What a list is about: one conversation, or the orphan failures of the whole box (`nil`).
struct BackgroundScope: Equatable, Hashable, Sendable {
    let sessionId: String?
}

// MARK: - Failures of the CALL (not a box refusal)

enum BackgroundOutcome<Reply: Equatable & Sendable>: Equatable, Sendable {
    case reply(Reply)
    /// An older box that predates the channel: nothing to show and nothing is wrong.
    case unsupported
    /// The call failed or its answer could not be read; the sentence goes on the retry line.
    case failure(String)

    /// Classify a thrown error. Only the box's own "unknown rpc channel" is an older box; a transport,
    /// auth or decoding failure never is.
    static func from(error: Error) -> BackgroundOutcome<Reply> {
        if BoxCapabilities.isUnknownChannel(error) { return .unsupported }
        return .failure(BackgroundWords.failureReason(error))
    }
}

// MARK: - Detail cache entry

enum BackgroundDetailState: Equatable, Sendable {
    case loading
    case text(String)
    case failed(String)
    /// The box no longer has it (`NOT_FOUND`).
    case gone
}

// MARK: - One scope's list

/// Everything one list needs to stay consistent, as pure value logic: the loaded pages (newest first, the
/// box's own order), the paging cursor, the failed count, the read error that keeps the rows, and the
/// per-receipt original-text cache. The screen's store drives it and publishes it.
struct BackgroundHistoryState: Equatable, Sendable {

    enum Availability: Equatable, Sendable {
        case unknown
        case available
        /// An older box: no channel, no section.
        case unsupported
        /// `NOT_FOUND`: this scope is not reachable (the conversation is gone, or not this device's).
        case noAccess
    }

    /// Identifies one request so its reply can be judged when it arrives.
    struct Ticket: Equatable, Sendable {
        let epoch: Int
        let seq: Int
        /// The refresh generation the request belongs to: the number of page-one replies applied when it was made.
        /// A paging reply from an older generation read a list that has since been replaced.
        let generation: Int
        /// The cursor a paging request used (nil for a refresh).
        let cursor: String?
    }

    /// Pages loaded automatically (to cover older transcript messages, or to find a failure) before the
    /// list waits for the user. Bounds the work a long history can cause.
    static let autoPageLimit = 20
    static let detailCacheLimit = 40

    private(set) var scope: BackgroundScope
    private(set) var epoch = 0
    /// Counts the page-one replies applied (one per refresh generation). Everything the list holds is read under
    /// one generation; rows kept from an earlier one are `staleCount` rows at the END of `items` that stay
    /// visible until the pages below the head are read again (never longer than that).
    private(set) var generation = 0
    private var seq = 0
    private var appliedRefreshSeq = 0
    private(set) var items: [BackgroundReceipt] = []
    private(set) var next: String?
    private(set) var failed = 0
    private(set) var availability: Availability = .unknown
    private(set) var loadedOnce = false
    private(set) var refreshesInFlight = 0
    private(set) var loadingMore = false
    /// The last refresh failed; the rows stay.
    private(set) var readError: String?
    /// The last older-page request failed.
    private(set) var moreError: String?
    private(set) var autoPagesUsed = 0
    /// How many rows at the end of `items` were read under an earlier generation and have not been read again
    /// in this one. They stay visible (a failure is never hidden by a refresh) until the pages below the new
    /// head have been re-read, which replaces or removes each of them.
    private(set) var staleCount = 0
    /// Rows this generation must have read again before the older generation's leftovers are let go: how many
    /// rows were loaded when it began. Not tied to the auto-page budget, so a list the user paged deeply is
    /// re-read to its full depth.
    private var revalidationTarget = 0
    /// Cursors already read successfully in this generation. A reply whose cursor is one of these (or the one
    /// just read) did not advance: the list ends there instead of re-requesting it.
    private var readCursors: Set<String> = []
    private(set) var details = ChatCardBoundedLog<BackgroundDetailState>(limit: BackgroundHistoryState.detailCacheLimit)

    init(scope: BackgroundScope) {
        self.scope = scope
    }

    // MARK: Derived

    var failedLoaded: Int { items.filter(\.isFailure).count }

    /// Older pages are being read again after a refresh; the last `staleCount` rows are not confirmed yet.
    var isRevalidating: Bool { staleCount > 0 }

    /// "Only with receipts": a failure count alone also counts, so a failure the box knows about is never
    /// hidden because its row is on a page not loaded yet.
    var hasContent: Bool { availability == .available && (!items.isEmpty || failed > 0) }

    /// No rows to show, the read failed: the one case that gets its own retry line.
    var showsStandaloneError: Bool {
        readError != nil && !hasContent && availability != .unsupported && availability != .noAccess
    }

    var isLoadingFirst: Bool { !loadedOnce && refreshesInFlight > 0 }

    /// Whether the screen draws anything for this scope at all.
    var isVisible: Bool { hasContent || showsStandaloneError }

    // MARK: Scope

    /// A different scope: every page, cursor, count, error and cached text of the old one goes, and every
    /// reply still in flight for it is discarded on arrival.
    mutating func reset(scope newScope: BackgroundScope) {
        let nextEpoch = epoch &+ 1
        self = BackgroundHistoryState(scope: newScope)
        epoch = nextEpoch
    }

    // MARK: Refresh (page one)

    mutating func beginRefresh() -> Ticket {
        seq += 1
        refreshesInFlight += 1
        return Ticket(epoch: epoch, seq: seq, generation: generation, cursor: nil)
    }

    /// Returns false when the reply was discarded (another scope, or a newer refresh already applied).
    @discardableResult
    mutating func finishRefresh(_ ticket: Ticket, _ outcome: BackgroundOutcome<BackgroundListReply>) -> Bool {
        guard ticket.epoch == epoch else { return false }
        refreshesInFlight = max(0, refreshesInFlight - 1)
        guard ticket.seq > appliedRefreshSeq else { return false }
        appliedRefreshSeq = ticket.seq
        switch outcome {
        case .reply(.page(let page)):
            availability = .available
            readError = nil
            failed = page.failed
            loadedOnce = true
            mergeFirstPage(page)
        case .reply(.refused(let code)):
            switch code {
            case .notFound:
                availability = .noAccess
                generation += 1
                items = []
                staleCount = 0
                next = nil
                failed = 0
                readError = nil
                loadedOnce = true
            case .invalid, .unavailable, .unknown:
                readError = BackgroundWords.unavailable
            }
        case .unsupported:
            availability = .unsupported
            generation += 1
            items = []
            staleCount = 0
            next = nil
            failed = 0
            readError = nil
            loadedOnce = true
        case .failure(let reason):
            readError = reason
        }
        return true
    }

    /// Page one starts a new generation and replaces the head. The older pages already loaded stay visible only
    /// while page one still joins them (it shares a receipt with what was loaded) and the box says there is
    /// more below it; they are then re-read from page one's cursor, page by page, and each is replaced by what
    /// the box says now (a failure that was confirmed while offline, a receipt that no longer exists). When
    /// more than a page arrived in between, the join is lost and the list restarts from page one rather than
    /// show a hole.
    private mutating func mergeFirstPage(_ page: BackgroundPage) {
        generation += 1
        readCursors = []
        let head = Self.deduplicated(page.items)
        let previous = items
        items = head
        staleCount = 0
        next = page.next
        guard !previous.isEmpty, page.next != nil else { return }
        let headIDs = Set(head.map(\.id))
        guard previous.contains(where: { headIDs.contains($0.id) }) else { return }
        let tail = Self.staleRemainder(of: previous, joinedBy: headIDs, excluding: headIDs)
        guard !tail.isEmpty else { return }
        items = head + tail
        staleCount = tail.count
        revalidationTarget = max(previous.count, head.count)
    }

    /// The old rows below the last one a fresh read covered (`joinedBy`: the ids that read returned), minus any
    /// row the fresh reads already hold. Old rows above that point were inside the fresh range and are gone.
    /// A read that shares no row with the old rows says nothing about them, so all of them are kept.
    private static func staleRemainder(of old: [BackgroundReceipt], joinedBy covered: Set<String>, excluding fresh: Set<String>) -> [BackgroundReceipt] {
        let below = old.lastIndex(where: { covered.contains($0.id) }).map { old[($0 + 1)...] } ?? old[...]
        return below.filter { !fresh.contains($0.id) }
    }

    /// One older page read while the list still holds rows from an earlier generation. Returns whether the page
    /// brought a receipt this generation did not already have (a reply that brings none made no progress).
    private mutating func mergeRevalidationPage(_ incoming: [BackgroundReceipt]) -> Bool {
        let freshCount = items.count - staleCount
        let stale = Array(items[freshCount...])
        let freshIDs = Set(items[..<freshCount].map(\.id))
        let added = incoming.filter { !freshIDs.contains($0.id) }
        let allFresh = freshIDs.union(added.map(\.id))
        let remainder = Self.staleRemainder(of: stale, joinedBy: Set(incoming.map(\.id)), excluding: allFresh)
        items = Array(items[..<freshCount]) + added + remainder
        staleCount = remainder.count
        return !added.isEmpty
    }

    // MARK: Older pages

    /// A ticket when an older page is wanted and possible; nil otherwise. `automatic` counts against the
    /// auto-page budget.
    mutating func beginLoadMore(automatic: Bool = false) -> Ticket? {
        guard availability == .available, let cursor = next, !loadingMore else { return nil }
        // Re-reading the pages a refresh left stale is not "more history": it never spends the budget.
        if automatic && staleCount == 0 {
            guard autoPagesUsed < Self.autoPageLimit else { return nil }
            autoPagesUsed += 1
        }
        seq += 1
        loadingMore = true
        moreError = nil
        return Ticket(epoch: epoch, seq: seq, generation: generation, cursor: cursor)
    }

    @discardableResult
    mutating func finishLoadMore(_ ticket: Ticket, _ outcome: BackgroundOutcome<BackgroundListReply>) -> Bool {
        guard ticket.epoch == epoch else { return false }
        loadingMore = false
        // The list moved under this request (a refresh began a new generation, or restarted the list): the page no
        // longer follows the rows.
        guard ticket.generation == generation, ticket.cursor == next else { return false }
        switch outcome {
        case .reply(.page(let page)):
            if let cursor = ticket.cursor { readCursors.insert(cursor) }
            var progressed = true
            if staleCount > 0 {
                progressed = mergeRevalidationPage(Self.deduplicated(page.items))
            } else {
                let known = Set(items.map(\.id))
                items += Self.deduplicated(page.items).filter { !known.contains($0.id) }
            }
            // A cursor this generation already read cannot lead to anything older: stop here rather than ask for it
            // again. A re-read that brought nothing new ends the list as well.
            if !progressed {
                next = nil
            } else if let following = page.next, readCursors.contains(following) {
                next = nil
            } else {
                next = page.next
            }
            // The generation is complete when the pages below the head are read again as deep as they were loaded, or
            // the list ended: what is left of the older generation is no longer confirmed by anything. It is dropped
            // (the cursor still leads to those rows if the user asks, and a failure the box still counts is paged in).
            if staleCount > 0, next == nil || items.count - staleCount >= revalidationTarget {
                items.removeLast(staleCount)
                staleCount = 0
            }
            failed = page.failed
            moreError = nil
        case .reply(.refused):
            moreError = BackgroundWords.unavailable
        case .unsupported:
            moreError = BackgroundWords.unavailable
        case .failure(let reason):
            moreError = reason
        }
        return true
    }

    /// Should another older page be fetched on its own? Yes while the oldest loaded receipt is newer than
    /// the oldest transcript message on screen (an older prompt might be one of them), or while the box
    /// counts failures that are not loaded yet. Never after a failed page request (that waits for a retry).
    func wantsAutoPage(transcriptFloorMs: Double?) -> Bool {
        guard availability == .available, next != nil, !loadingMore, moreError == nil else { return false }
        // Rows kept from before a refresh are read again before anything else, whatever the budget.
        if staleCount > 0 { return true }
        guard autoPagesUsed < Self.autoPageLimit else { return false }
        if failed > failedLoaded { return true }
        if let floor = transcriptFloorMs, let oldest = items.last, oldest.at > floor { return true }
        return false
    }

    // MARK: Original text

    /// Whether the original text of `id` should be requested now (not loading, not already read).
    mutating func beginDetail(_ id: String) -> Int? {
        if let existing = details.values[id] {
            switch existing {
            case .loading, .text, .gone: return nil
            case .failed: break
            }
        }
        details.set(id, .loading)
        return epoch
    }

    mutating func finishDetail(_ id: String, epoch ticketEpoch: Int, _ outcome: BackgroundOutcome<BackgroundDetailReply>) {
        guard ticketEpoch == epoch else { return }
        switch outcome {
        case .reply(.text(let text)): details.set(id, .text(text))
        case .reply(.refused(.notFound)): details.set(id, .gone)
        case .reply(.refused): details.set(id, .failed(BackgroundWords.unavailable))
        case .unsupported: details.set(id, .failed(BackgroundWords.unavailable))
        case .failure(let reason): details.set(id, .failed(reason))
        }
    }

    // MARK: Helpers

    private static func deduplicated(_ receipts: [BackgroundReceipt]) -> [BackgroundReceipt] {
        var seen = Set<String>()
        return receipts.filter { seen.insert($0.id).inserted }
    }
}

// MARK: - Words

enum BackgroundWords {
    static let unavailable = "Background activity is unavailable right now"

    static func source(_ origin: BackgroundOrigin) -> String {
        switch origin {
        case .schedule: return "Scheduled check"
        case .routine: return "Routine"
        case .peer: return "Message from another session"
        case .webhook: return "Webhook"
        case .plugin: return "Plugin"
        case .tracker: return "Tracker question"
        case .job: return "Background task"
        case .unknown: return "Background message"
        }
    }

    static func outcome(_ state: BackgroundState, _ reason: BackgroundReason?) -> String {
        switch state {
        case .waiting:
            switch reason {
            case .busy?: return "Waiting for the chat to finish"
            case .retry?: return "Waiting to retry"
            default: return "Waiting to be delivered"
            }
        case .sending: return "Being delivered"
        case .posted: return "Delivered"
        case .folded: return "Folded into an identical earlier check"
        case .cancelled:
            return reason == .scheduleCancelled ? "Cancelled before it ran" : "Cancelled"
        case .failed:
            switch reason {
            case .targetGone?: return "Not delivered — the conversation is gone"
            case .busy?: return "Not delivered — the chat stayed busy"
            case .unconfirmed?: return "Couldn't confirm it was delivered"
            default: return "Not delivered"
            }
        case .unknown: return "Status unknown"
        }
    }

    /// "Scheduled check · Cancelled before it ran"
    static func summary(_ receipt: BackgroundReceipt) -> String {
        "\(source(receipt.origin)) · \(outcome(receipt.state, receipt.reason))"
    }

    /// The reason a read failed, for the retry line. A box refusal is never worded here (it has no text).
    static func failureReason(_ error: Error) -> String {
        switch error {
        case MantaError.authRequired:
            return "this device isn't signed in to the box"
        case MantaError.server(let text) where !text.isEmpty:
            return text
        case MantaError.transport(_), is DecodingError:
            // An internal string means nothing to a person; the box answered, but not in a way this app can read.
            return "the box sent an answer this app can't read"
        default:
            return "check the connection"
        }
    }
}

// MARK: - The collapsed header

/// What the collapsed disclosure says: the newest receipt, and — even collapsed — how many failed.
struct BackgroundHeader: Equatable, Sendable {
    let newest: BackgroundReceipt?
    let failed: Int
    let newestFailure: BackgroundReceipt?

    init(items: [BackgroundReceipt], failed: Int) {
        newest = items.first
        self.failed = failed
        newestFailure = items.first(where: \.isFailure)
    }

    var summaryLine: String? { newest.map(BackgroundWords.summary) }

    /// The failure line to draw under the summary: not when the summary IS the one failure (it would say it twice).
    var shownFailureLine: String? {
        if failed == 1, newest?.isFailure == true { return nil }
        return failureLine
    }

    /// "1 failed · Scheduled check · Not delivered" — the newest LOADED failure when there is one.
    var failureLine: String? {
        guard failed > 0 else { return nil }
        guard let newestFailure else { return "\(failed) failed" }
        return "\(failed) failed · \(BackgroundWords.summary(newestFailure))"
    }
}

// MARK: - Orphan grouping (the session list)

struct BackgroundOrphanGroup: Equatable, Identifiable, Sendable {
    /// nil = not in a project.
    let project: String?
    let items: [BackgroundReceipt]
    var id: String { project.map { "project:\($0)" } ?? "unassigned" }
    var title: String { project ?? "Not in a project" }
}

enum BackgroundOrphans {
    /// Groups under their project (first seen first, so the newest group leads), unassigned last.
    static func group(_ items: [BackgroundReceipt]) -> [BackgroundOrphanGroup] {
        var order: [String] = []
        var byProject: [String: [BackgroundReceipt]] = [:]
        var unassigned: [BackgroundReceipt] = []
        for item in items {
            if let project = item.project, !project.isEmpty {
                if byProject[project] == nil { order.append(project) }
                byProject[project, default: []].append(item)
            } else {
                unassigned.append(item)
            }
        }
        var groups = order.map { BackgroundOrphanGroup(project: $0, items: byProject[$0] ?? []) }
        if !unassigned.isEmpty { groups.append(BackgroundOrphanGroup(project: nil, items: unassigned)) }
        return groups
    }
}

// MARK: - The transcript's compact source rows

/// What a confirmed prompt is drawn as instead of a speech bubble: "Scheduled check · Delivered".
struct BackgroundSourceRow: Equatable, Sendable {
    let receiptId: String
    let source: String
    let outcome: String
    /// Identical recurring checks folded into this one (0 when none).
    let foldedCount: Int

    var summary: String {
        foldedCount > 0 ? "\(source) · \(outcome) · +\(foldedCount) identical" : "\(source) · \(outcome)"
    }
}

/// A user prompt the box confirms came from a background source, as the transcript draws it. Keyed by the
/// MESSAGE id (reproduced by every refetch); the full text opens on a tap.
struct TranscriptBackgroundTurn: Equatable, Sendable {
    let messageID: String
    let source: BackgroundSourceRow
    let expandedText: String
    let at: Date?

    /// The transcript row's identity, also where "expanded" is remembered. Deterministic from the message id, so a
    /// refetch reproduces it.
    static func rowID(messageID: String) -> String { "bg-" + messageID }
    var rowID: String { Self.rowID(messageID: messageID) }
}

enum BackgroundTranscriptSources {
    /// Only these origins arrive as a prompt a person did not write AND nobody has to act on as a person:
    /// a tracker question may hold a decision and a job's result is the outcome, so neither is ever
    /// collapsed — they stay as they are.
    static let collapsibleOrigins: Set<BackgroundOrigin> = [.schedule, .routine, .peer, .webhook, .plugin]

    /// message id → the compact row for a prompt the box CONFIRMED reached the transcript (`posted`, or a
    /// `folded` member that shares its leader's message). Receipts with no confirmed message, failed ones
    /// and unknown states never match, so a human message, a reply and anything unknown keep drawing as
    /// they are.
    static func rows(from receipts: [BackgroundReceipt]) -> [String: BackgroundSourceRow] {
        var leaders: [String: BackgroundReceipt] = [:]
        var folded: [String: Int] = [:]
        for receipt in receipts {
            guard let messageId = receipt.messageId, !messageId.isEmpty,
                  collapsibleOrigins.contains(receipt.origin) else { continue }
            switch receipt.state {
            case .posted:
                leaders[messageId] = receipt
            case .folded:
                folded[messageId, default: 0] += 1
                if leaders[messageId] == nil { leaders[messageId] = receipt }
            default:
                continue
            }
        }
        var rows: [String: BackgroundSourceRow] = [:]
        for (messageId, leader) in leaders {
            // The message in the transcript IS the delivered prompt, whichever receipt of the group is loaded
            // (when only folded members are on the loaded pages the count is what is loaded so far).
            rows[messageId] = BackgroundSourceRow(
                receiptId: leader.id,
                source: BackgroundWords.source(leader.origin),
                outcome: BackgroundWords.outcome(.posted, nil),
                foldedCount: folded[messageId] ?? 0
            )
        }
        return rows
    }
}
