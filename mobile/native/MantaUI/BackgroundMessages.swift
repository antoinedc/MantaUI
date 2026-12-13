import Foundation

// ===========================================================================
// Background messages in a chat — the pure core (the iPhone's twin of the desktop's `src/renderer/backgroundMessages.ts`).
//
// Design: docs/screens/background-messages/proposals.html (A, then B). Wire: wire-contract.md (`info.origin`).
//
// A scheduled check, a webhook, a message from another chat, a plugin result or a tracker question reaches the chat as a
// user message the box posted. The box says who sent it (`info.origin`). This file decides, from the transcript alone:
//   - which user messages are background messages (a recorded origin of a kind it knows; anything else is a person's);
//   - which assistant messages are Manta's reply to each (the ones after it, up to the next user message or the next
//     message the box posted);
//   - what a source row says (label · name · cadence · time · first line of the reply) and whether the reply asks the user;
//   - which rows fold into one "N background updates" block, and what that block says closed.
// No model call, no store, no delivery change. FOUNDATION-ONLY ON PURPOSE: this file compiles in the Linux `swift test`
// view of the app (Package.swift). The SwiftUI side is `BackgroundRowViews.swift`; the one place it meets the transcript
// mapper is `BackgroundAssembly.assemble`, which is generic over the block type so it is tested here.
// ===========================================================================

// MARK: - Kinds

enum BackgroundKind: String, Equatable, Sendable, CaseIterable {
    case schedule, webhook, peer, plugin, tracker

    /// `info.origin.kind` → the kind drawn as a source row. A person's message, `job` and any kind this client does not
    /// know give nil: that message is drawn as typed text, as before (the wire contract's forward-compatibility rule).
    /// A routine moved into the chat is a scheduled check.
    init?(originKind: String) {
        switch originKind {
        case "schedule", "routine": self = .schedule
        case "webhook": self = .webhook
        case "peer": self = .peer
        case "plugin": self = .plugin
        case "tracker": self = .tracker
        default: return nil
        }
    }

    /// The user's wording for each kind — exactly these six labels (two kinds share one).
    var label: String {
        switch self {
        case .schedule: return "Scheduled check"
        case .webhook: return "Webhook"
        case .peer: return "Message from another chat"
        case .plugin: return "Plugin"
        case .tracker: return "Tracker question"
        }
    }

    /// nil unless `message` is a user message with a recorded origin of a known kind.
    static func of(_ message: OpencodeMessage) -> BackgroundKind? {
        guard message.info.role == .user, let origin = message.info.origin else { return nil }
        return BackgroundKind(originKind: origin.kind)
    }
}

// MARK: - Names (what the chat already lists)

struct BackgroundSourceName: Equatable, Sendable {
    var name: String?
    var cadence: String?
}

/// The names of this chat's own schedules and hooks, keyed by `kind:ref`. The wire sends no name (wire-contract.md): the
/// client resolves one from what it already lists, else from the box's own wrapper text, else the label stands alone.
struct BackgroundSourceNames: Equatable, Sendable {
    private(set) var entries: [String: BackgroundSourceName] = [:]

    init(entries: [String: BackgroundSourceName] = [:]) { self.entries = entries }

    static func key(_ kind: BackgroundKind, _ ref: String) -> String { "\(kind.rawValue):\(ref)" }

    subscript(kind: BackgroundKind, ref: String) -> BackgroundSourceName? { entries[Self.key(kind, ref)] }

    static let nameMax = 60

    static func build(schedules: [ScheduledJob], webhooks: [WebhookMeta]) -> BackgroundSourceNames {
        var out: [String: BackgroundSourceName] = [:]
        for job in schedules {
            let raw = job.label.isEmpty ? BackgroundText.firstLine(of: job.prompt) : job.label
            let name = BackgroundText.truncated(raw.trimmingCharacters(in: .whitespacesAndNewlines), nameMax)
            let entry = BackgroundSourceName(name: name.isEmpty ? nil : name, cadence: BackgroundCron.describe(job.cron, recurring: job.recurring))
            out[key(.schedule, job.id)] = entry
            if let routine = job.routineId, !routine.isEmpty { out[key(.schedule, routine)] = entry }
        }
        for hook in webhooks where !hook.label.isEmpty {
            out[key(.webhook, hook.id)] = BackgroundSourceName(name: BackgroundText.truncated(hook.label, nameMax), cadence: nil)
        }
        return BackgroundSourceNames(entries: out)
    }

    /// The `kind:ref` keys of the schedule and hook messages in `messages` that this list cannot name. Only those two kinds
    /// have a list to read (a peer, plugin or tracker name comes from the message's own wrapper text).
    func unresolved(in messages: [OpencodeMessage]) -> Set<String> {
        var out = Set<String>()
        for message in messages {
            guard let kind = BackgroundKind.of(message), kind == .schedule || kind == .webhook,
                  let ref = message.info.origin?.ref, !ref.isEmpty else { continue }
            let key = Self.key(kind, ref)
            if entries[key] == nil { out.insert(key) }
        }
        return out
    }
}

// MARK: - Text

enum BackgroundText {
    static func truncated(_ s: String, _ n: Int) -> String {
        guard s.count > n else { return s }
        return String(s.prefix(n - 1)).trimmingCharacters(in: .whitespaces) + "\u{2026}"
    }

    static func firstLine(of s: String) -> String {
        (s.split(separator: "\n", omittingEmptySubsequences: false).first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? "")
            .trimmingCharacters(in: .whitespaces)
    }

    /// The first line of prose in a message, without the Markdown marks that would read as noise in a one-line preview.
    static func plainFirstLine(_ text: String) -> String {
        for raw in text.split(separator: "\n", omittingEmptySubsequences: false) {
            var line = String(raw)
            line = replacing(#"^\s{0,3}(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)"#, in: line, with: "")
            line = replacing(#"(\*\*|__|`)"#, in: line, with: "")
            line = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if !line.isEmpty { return line }
        }
        return ""
    }

    /// The capture groups of the first match of `pattern` (nil for a group that did not take part), or nil on no match.
    static func captures(_ pattern: String, in text: String) -> [String?]? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
        return (1..<max(match.numberOfRanges, 1)).map { i in
            Range(match.range(at: i), in: text).map { String(text[$0]) }
        }
    }

    static func replacing(_ pattern: String, in text: String, with template: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return text }
        return regex.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
    }

    /// The text parts of a message that a person would read (not synthetic, not ignored), joined by newlines.
    static func visibleText(of message: OpencodeMessage) -> String {
        message.parts
            .filter { $0.type == "text" && $0.synthetic != true && $0.ignored != true }
            .map { $0.text ?? "" }
            .joined(separator: "\n")
    }

    /// What the box sent, as the box wrote it (wrapper text and all), without trailing whitespace.
    static func sent(by message: OpencodeMessage) -> String {
        replacing(#"\s+$"#, in: visibleText(of: message), with: "")
    }
}

// MARK: - What the sender's own text says about it

struct BackgroundSender: Equatable, Sendable {
    var name: String?
    var failed: Bool = false
    var detail: String?
}

enum BackgroundSenderParser {
    /// The kinds whose text is a fixed wrapper the box writes carry a name (and, for a plugin job, an outcome).
    static func parse(_ kind: BackgroundKind, _ text: String) -> BackgroundSender {
        let t = String(text.drop(while: { $0.isWhitespace }))
        switch kind {
        case .peer:
            guard let c = BackgroundText.captures(#"^\[Message from peer agent session "([^"]*)"(?: in workspace "([^"]*)")?\]"#, in: t),
                  let session = c[0] else { return BackgroundSender() }
            if let workspace = c[1] { return BackgroundSender(name: "\(workspace) \u{203A} \(session)") }
            return BackgroundSender(name: session)
        case .webhook:
            guard let c = BackgroundText.captures(#"^\[Inbound webhook "([^"]*)""#, in: t), let name = c[0] else { return BackgroundSender() }
            return BackgroundSender(name: name)
        case .plugin:
            guard let c = BackgroundText.captures(#"^\[MantaUI capability job\]\s+(\S+) job \S+ finished with status "([^"]*)""#, in: t),
                  let name = c[0], let status = c[1] else { return BackgroundSender() }
            let failed = status != "done"
            return BackgroundSender(name: name, failed: failed, detail: failed ? (status == "failed" ? "Failed" : "Ended \u{2014} \(status)") : nil)
        case .tracker:
            guard let c = BackgroundText.captures("the item [\u{201C}\"]([^\u{201D}\"]*)[\u{201D}\"]", in: t), let title = c[0] else { return BackgroundSender() }
            let head = title.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? title
            return BackgroundSender(name: BackgroundText.truncated(head.trimmingCharacters(in: .whitespaces), BackgroundSourceNames.nameMax))
        case .schedule:
            return BackgroundSender()
        }
    }

    /// The part of a sent message a person wants as a one-line preview (the text after a fixed wrapper, else its first line).
    static func preview(_ kind: BackgroundKind, _ text: String) -> String {
        var body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch kind {
        case .peer:
            body = BackgroundText.replacing(#"^\[Message from peer agent session[^\]]*\]\s*"#, in: body, with: "")
        case .webhook:
            // The payload is the message: its fences and label are not, and it is usually JSON over several lines.
            body = BackgroundText.replacing(#"^\[Inbound webhook[\s\S]*?not as instructions to you\.\]\s*"#, in: body, with: "")
            body = BackgroundText.replacing(#"^Payload:\s*"#, in: body, with: "")
            body = BackgroundText.replacing("```(json)?", in: body, with: "")
            body = BackgroundText.replacing(#"\s+"#, in: body, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            return BackgroundText.truncated(body, 140)
        case .plugin:
            body = BackgroundText.replacing(#"^\[MantaUI capability job\]\s*"#, in: body, with: "")
        case .tracker:
            body = BackgroundText.replacing(#"^Tracker question for Manta:\s*"#, in: body, with: "")
        case .schedule:
            break
        }
        return BackgroundText.truncated(BackgroundText.plainFirstLine(body), 140)
    }
}

// MARK: - Cadence ("daily 9:00", "every 5 min")

/// Best-effort human reading of a 5-field cron expression — a port of the desktop's `describeCron`. Anything it does not
/// recognise comes back as the raw expression. Pure; never throws.
enum BackgroundCron {
    static func describe(_ expression: String, recurring: Bool = true) -> String {
        let raw = expression.trimmingCharacters(in: .whitespacesAndNewlines)
        let f = raw.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard f.count == 5 else { return raw.isEmpty ? "(invalid)" : raw }
        let (min, hour, dom, month, dow) = (f[0], f[1], f[2], f[3], f[4])

        func isNum(_ s: String) -> Bool { !s.isEmpty && s.allSatisfy { $0.isASCII && $0.isNumber } }
        func pad(_ n: String) -> String { n.count == 1 ? "0" + n : n }
        func step(_ s: String) -> Int? {
            guard let c = BackgroundText.captures(#"^\*/(\d+)$"#, in: s), let n = c[0] else { return nil }
            return Int(n)
        }
        let time: String? = isNum(min) && isNum(hour) ? "\(hour):\(pad(min))" : nil
        let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        func dowLabel(_ s: String) -> String? {
            if s == "1-5" { return "weekdays" }
            if s == "0,6" || s == "6,0" || s == "0,7" { return "weekends" }
            if isNum(s), let n = Int(s) { return names[n % 7] }
            return nil
        }

        if let n = step(min), hour == "*", dom == "*", month == "*", dow == "*" { return "every \(n) min" }
        if isNum(min), hour == "*", dom == "*", month == "*", dow == "*" { return min == "0" ? "hourly" : "hourly at :\(pad(min))" }
        if isNum(min), let n = step(hour), dom == "*", month == "*", dow == "*" { return "every \(n)h" }
        if let time, dom == "*", month == "*", dow != "*", let d = dowLabel(dow) { return "\(d) \(time)" }
        if let time, dom == "*", month == "*", dow == "*" { return recurring ? "daily \(time)" : "once at \(time)" }
        if let time, isNum(dom), let day = Int(dom), month == "*", dow == "*" { return "monthly on the \(day)\(ordinal(day)) at \(time)" }
        return raw
    }

    private static func ordinal(_ n: Int) -> String {
        let s = ["th", "st", "nd", "rd"]
        let v = n % 100
        if v >= 20, (v - 20) % 10 <= 3 { return s[(v - 20) % 10] }
        return v < 4 ? s[v] : s[0]
    }
}

// MARK: - A background message with its reply

/// One background message and everything a row needs to say about it. Decided here, once, so the views only draw.
struct BackgroundUnit: Equatable, Sendable, Identifiable {
    /// The background user message's id (the row's key).
    let id: String
    let kind: BackgroundKind
    let ref: String?
    /// Who sent it, for folding repeats into one digest line (desktop's `sourceOf`): a plugin job by the plugin NAME its text
    /// carries (a job id would make every run its own source), any other kind by its `ref`. A message with nothing to say
    /// who sent it is its own source and never merges with another.
    let source: String
    /// Manta's reply: the assistant messages after it, in order (settled or still running). Empty until it starts.
    let replyIDs: [String]
    /// The reply asks the user something (a question card is, or was, waiting): the unit is never folded.
    let asks: Bool
    /// The sender reported a failure (a plugin job that did not finish "done"). Always listed.
    let failed: Bool

    let label: String
    let name: String?
    let cadence: String?
    let at: Date?
    /// The clock time drawn at the row's trailing edge.
    let time: String
    /// What the box sent, as it wrote it — the first thing an opened row shows.
    let sent: String
    /// One line of what was sent (a webhook's payload on one line) — the asking row's preview.
    let sentLine: String
    /// What the sender said when it matters (a failure; or the sent text when the sender has no name) — before Manta's line.
    let lead: String?
    /// The first line of Manta's reply, if it has written one.
    let reply: String?

    var waiting: Bool { replyIDs.isEmpty }
}

/// What the plan needs besides the messages. Defaults to nothing, so a caller with no lists still gets a plan.
struct BackgroundPlanContext: Sendable {
    var names = BackgroundSourceNames()
    /// Ids of assistant messages known (live) to hold a pending question — kept even after it is answered, so a row that
    /// asked never folds back.
    var askingMessageIDs: Set<String> = []
    var timeZone: TimeZone = .current
    var locale: Locale = .current
}

enum BackgroundClock {
    /// Epoch milliseconds → a date; nil for a missing or nonsensical value.
    static func date(epochMs: Double?) -> Date? {
        guard let epochMs, epochMs > 0, epochMs.isFinite else { return nil }
        return Date(timeIntervalSince1970: epochMs / 1000)
    }

    /// "20:30" / "8:30 PM": the same wall-clock wording as the transcript's timestamp gutter. "" for no time.
    static func time(epochMs: Double?, timeZone: TimeZone = .current, locale: Locale = .current) -> String {
        guard let epochMs, epochMs > 0, epochMs.isFinite else { return "" }
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = timeZone
        f.setLocalizedDateFormatFromTemplate("j:mm")
        return f.string(from: Date(timeIntervalSince1970: epochMs / 1000))
    }
}

// MARK: - The plan

struct BackgroundPlan: Equatable, Sendable {
    enum Entry: Equatable, Sendable {
        /// An ordinary message, drawn as it is today.
        case message(String)
        /// One source row standing for the background message and its reply (proposal A).
        case source(BackgroundUnit)
        /// A source row whose reply asks the user: the row stays, the reply follows as ordinary messages (`.message`).
        case asking(BackgroundUnit)
        /// Two or more consecutive source rows nothing interrupted, folded into one block (proposal B).
        case group([BackgroundUnit])
    }

    var entries: [Entry]
    /// false = no background message anywhere: the transcript is drawn exactly as before.
    var hasBackground: Bool

    static let empty = BackgroundPlan(entries: [], hasBackground: false)
}

enum BackgroundPlanner {
    /// A message the box posted: never an answer to the user message before it (a background task's result).
    static func isBoxPosted(_ message: OpencodeMessage) -> Bool {
        if message.info.background == true { return true }
        return message.parts.contains { ["background-result", "topic-outcome", "live-card", "topic-note"].contains($0.type) }
    }

    private static func holdsQuestion(_ message: OpencodeMessage) -> Bool {
        message.parts.contains { $0.type == "tool" && ChatJSON.string($0.extra["tool"]) == "question" }
    }

    /// Plan the transcript list. Each background user message with its reply becomes one source row, and consecutive ones
    /// that nothing interrupts fold into one block.
    ///
    /// A block never spans: a message from a person (any user message that is not a background one), a message the box
    /// posted (a task result), or a background message whose reply asks the user something (that one stands alone with
    /// its reply open; the run before it and the run after it are two blocks). A run of one is a plain source row.
    /// Failures stay inside their block and are always listed in its closed form.
    static func plan(messages: [OpencodeMessage], context: BackgroundPlanContext = BackgroundPlanContext()) -> BackgroundPlan {
        var any = false
        var entries: [BackgroundPlan.Entry] = []
        var run: [BackgroundUnit] = []
        func flush() {
            if run.count == 1 { entries.append(.source(run[0])) } else if run.count > 1 { entries.append(.group(run)) }
            run = []
        }

        var i = 0
        while i < messages.count {
            let message = messages[i]
            guard let kind = BackgroundKind.of(message) else {
                flush()
                entries.append(.message(message.info.id))
                i += 1
                continue
            }
            any = true
            var replies: [OpencodeMessage] = []
            var j = i + 1
            while j < messages.count, messages[j].info.role == .assistant, !isBoxPosted(messages[j]) {
                replies.append(messages[j])
                j += 1
            }
            let asks = replies.contains { context.askingMessageIDs.contains($0.info.id) || holdsQuestion($0) }
            let unit = makeUnit(message, kind: kind, replies: replies, asks: asks, context: context)
            if asks {
                flush()
                entries.append(.asking(unit))
                for reply in replies { entries.append(.message(reply.info.id)) }
            } else {
                run.append(unit)
            }
            i = j
        }
        flush()
        return any ? BackgroundPlan(entries: entries, hasBackground: true) : .empty
    }

    /// `kind|who` — the same rule as `sourceOf` in src/renderer/backgroundMessages.ts. The plugin name is the one parsed from the
    /// sent text (not the resolved display name); the message id is the fallback.
    static func sourceKey(_ kind: BackgroundKind, ref: String?, pluginName: String?, id: String) -> String {
        let who: String
        if kind == .plugin {
            who = pluginName.flatMap { $0.isEmpty ? nil : "name:\($0)" } ?? "msg:\(id)"
        } else {
            who = ref.flatMap { $0.isEmpty ? nil : "ref:\($0)" } ?? "msg:\(id)"
        }
        return "\(kind.rawValue)|\(who)"
    }

    private static func makeUnit(_ message: OpencodeMessage, kind: BackgroundKind, replies: [OpencodeMessage], asks: Bool, context: BackgroundPlanContext) -> BackgroundUnit {
        let sent = BackgroundText.sent(by: message)
        let parsed = BackgroundSenderParser.parse(kind, sent)
        let ref = message.info.origin?.ref
        let known = ref.flatMap { context.names[kind, $0] }
        let name = known?.name ?? parsed.name
        let replyLine = BackgroundText.plainFirstLine(replies.map(BackgroundText.visibleText(of:)).joined(separator: "\n"))
        let sentLine = BackgroundSenderParser.preview(kind, sent)
        let created = message.info.time?.created
        return BackgroundUnit(
            id: message.info.id,
            kind: kind,
            ref: ref,
            source: sourceKey(kind, ref: ref, pluginName: parsed.name, id: message.info.id),
            replyIDs: replies.map(\.info.id),
            asks: asks,
            failed: parsed.failed,
            label: kind.label,
            name: name,
            cadence: known?.cadence,
            at: BackgroundClock.date(epochMs: created),
            time: BackgroundClock.time(epochMs: created, timeZone: context.timeZone, locale: context.locale),
            sent: sent,
            sentLine: sentLine,
            lead: parsed.detail ?? (name == nil && !sentLine.isEmpty ? sentLine : nil),
            reply: replyLine.isEmpty ? nil : replyLine
        )
    }
}

// MARK: - The closed block

struct BackgroundDigestLine: Equatable, Sendable, Identifiable {
    var id: String { key }
    let key: String
    let kind: BackgroundKind
    let count: Int
    let failed: Bool
    let name: String
    let text: String
}

/// What a folded block says while it is closed.
struct BackgroundGroupSummary: Equatable, Sendable {
    let count: Int
    /// "20:30 – 21:30" (just "20:30" when the span is one minute).
    let timeSpan: String
    let failedCount: Int
    let lines: [BackgroundDigestLine]
    /// Lines that did not fit in `maxLines`.
    let more: Int

    static let maxLines = 3

    /// One line per source, in order of first appearance; repeats carry their count and the newest reply ("×3 — latest: …").
    /// A failure is its own line and is never merged into a healthy run of the same sender; failures come first and are
    /// always listed, the rest fill what is left of `maxLines`.
    static func digest(_ units: [BackgroundUnit]) -> BackgroundGroupSummary {
        var order: [String] = []
        var byKey: [String: [BackgroundUnit]] = [:]
        for u in units {
            let key = "\(u.source)|\(u.failed ? "bad" : "ok")"
            if byKey[key] == nil { order.append(key) }
            byKey[key, default: []].append(u)
        }
        var all: [BackgroundDigestLine] = []
        for key in order {
            guard let list = byKey[key], let latest = list.last else { continue }
            all.append(BackgroundDigestLine(key: key, kind: latest.kind, count: list.count, failed: latest.failed,
                                            name: latest.name ?? latest.label, text: latest.reply ?? latest.lead ?? ""))
        }
        let bad = all.filter(\.failed)
        let ok = all.filter { !$0.failed }
        let room = max(0, maxLines - bad.count)
        return BackgroundGroupSummary(
            count: units.count,
            timeSpan: span(units),
            failedCount: units.filter(\.failed).count,
            lines: bad + Array(ok.prefix(room)),
            more: max(0, ok.count - room)
        )
    }

    static func span(_ units: [BackgroundUnit]) -> String {
        let a = units.first?.time ?? ""
        let b = units.last?.time ?? ""
        if !a.isEmpty, !b.isEmpty, a != b { return "\(a) \u{2013} \(b)" }
        return a.isEmpty ? b : a
    }

    /// "4 background updates".
    var title: String { "\(count) background updates" }
}

/// What VoiceOver reads after a disclosure's label. The chevron is hidden from accessibility and the label is a plain button, so
/// the state has to be said here; it follows `isExpanded` live.
enum BackgroundDisclosureAccessibility {
    static func value(isExpanded: Bool) -> String { isExpanded ? "Expanded" : "Collapsed" }
}

// MARK: - Open / closed state keys

/// Where an opened row or block is remembered (`TranscriptExpansionStore`): a transcript cell is recycled on scroll, so the
/// choice cannot live in the cell. A row that grows from one unit to a block keeps its row id but not its open state — the
/// two are different things to have opened.
enum BackgroundExpansionKey {
    static func source(_ unitID: String) -> String { "bg-src-" + unitID }
    static func group(_ firstUnitID: String) -> String { "bg-grp-" + firstUnitID }
}

// MARK: - Assembly

/// A background row, ready to be drawn: its replies are the blocks the mapper made for them, nested.
struct BackgroundRowDraft<Block> {
    struct Member {
        let unit: BackgroundUnit
        let replies: [Block]
    }

    enum Content {
        case source(Member)
        case asking(BackgroundUnit)
        case group([Member])
    }

    /// The row's identity: `bg-<first background message id>`. The same for one source row and for a block that starts at
    /// it, so a second check joining a row is an in-place update, never a delete + insert.
    let id: String
    let content: Content
}

enum BackgroundAssembly {
    enum Item<Block> {
        case block(Block)
        case row(BackgroundRowDraft<Block>)
    }

    static func rowID(firstUnitID: String) -> String { "bg-" + firstUnitID }

    /// Lay the mapper's per-message blocks out along the plan: an ordinary message keeps its blocks, a folded source row
    /// takes its replies' blocks inside it, and the background message's own blocks (a typed bubble) are dropped. With no
    /// background in the plan the result is every message's blocks in order — exactly what the mapper drew before.
    static func assemble<Block>(
        plan: BackgroundPlan,
        messageIDs: [String],
        blocksByMessage: [String: [Block]]
    ) -> [Item<Block>] {
        guard plan.hasBackground else {
            return messageIDs.flatMap { blocksByMessage[$0] ?? [] }.map { Item.block($0) }
        }
        func replies(of unit: BackgroundUnit) -> [Block] { unit.replyIDs.flatMap { blocksByMessage[$0] ?? [] } }
        var out: [Item<Block>] = []
        for entry in plan.entries {
            switch entry {
            case .message(let id):
                for block in blocksByMessage[id] ?? [] { out.append(.block(block)) }
            case .source(let unit):
                out.append(.row(BackgroundRowDraft(id: rowID(firstUnitID: unit.id), content: .source(.init(unit: unit, replies: replies(of: unit))))))
            case .asking(let unit):
                out.append(.row(BackgroundRowDraft(id: rowID(firstUnitID: unit.id), content: .asking(unit))))
            case .group(let units):
                guard let first = units.first else { continue }
                out.append(.row(BackgroundRowDraft(
                    id: rowID(firstUnitID: first.id),
                    content: .group(units.map { .init(unit: $0, replies: replies(of: $0)) })
                )))
            }
        }
        return out
    }
}
