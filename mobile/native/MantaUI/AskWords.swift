import Foundation

// ===========================================================================
// The list of asks' groups and words: the Swift port of
// `src/renderer/asks/model.ts`, pinned by `src/shared/askWords.fixture.json`
// (AskWordsTests, askWords.fixture.test.ts). Change both together.
// ===========================================================================

/// The status logo of a state.
enum AskMark: String, Equatable, Sendable {
    case you, bad, run, idle, ok
}

struct AskGroup: Equatable, Sendable {
    var state: AskState
    var heading: String
    /// The word after a number of lines in the group.
    var count: String
    /// Closed until pressed.
    var folded: Bool
    var lines: [AskLine]

    /// What the group's heading reads: a folded one says how many lines it holds.
    var title: String { folded ? "\(heading) · \(lines.count)" : heading }
}

struct AskGroups: Equatable, Sendable {
    var groups: [AskGroup]
    /// The "Done earlier" lines.
    var earlier: [AskLine]

    var earlierTitle: String { "Done earlier · \(earlier.count)" }
}

enum AskWords {
    static func stateWords(_ state: AskState, dropped: Bool) -> String {
        if dropped { return "Dropped" }
        switch state {
        case .needs: return "Needs you"
        case .stopped: return "Didn’t finish"
        case .running: return "Running"
        case .waiting: return "Waiting"
        case .done, .earlier: return "Done"
        }
    }

    static func mark(_ state: AskState) -> AskMark {
        switch state {
        case .needs: return .you
        case .stopped: return .bad
        case .running: return .run
        case .done: return .ok
        case .waiting, .earlier: return .idle
        }
    }

    /// "Following" or "Added to" for a filed message; nil for a way this build doesn't know.
    static func filedWord(_ how: String) -> String? {
        switch how {
        case "opened": return "Following"
        case "added": return "Added to"
        default: return nil
        }
    }

    private static let shownGroups: [(state: AskState, heading: String, count: String, folded: Bool)] = [
        (.done, "Done since you last looked", "done", false),
        (.needs, "Needs you", "needs you", false),
        (.stopped, "Didn’t finish", "didn’t finish", false),
        (.running, "Running", "running", false),
        (.waiting, "Waiting", "waiting", true),
    ]

    /// A line shown as done during this visit stays where it was, although the box now says it has been seen.
    static func holdDone(_ asks: [AskLine], shownDone: Set<String>) -> [AskLine] {
        asks.map { line in
            guard line.state == .earlier, shownDone.contains(line.id) else { return line }
            var held = line
            held.state = .done
            return held
        }
    }

    /// Lines keep the box's order inside a group; a group with no line is not listed.
    static func group(_ asks: [AskLine]) -> AskGroups {
        AskGroups(
            groups: shownGroups.compactMap { g in
                let lines = asks.filter { $0.state == g.state }
                return lines.isEmpty ? nil
                    : AskGroup(state: g.state, heading: g.heading, count: g.count, folded: g.folded, lines: lines)
            },
            earlier: asks.filter { $0.state == .earlier })
    }

    /// Word edges and digits are ASCII, as in the desktop's JavaScript; ICU's `\b` and `\d` are Unicode.
    private static let namesADate: NSRegularExpression? = {
        let word = "[A-Za-z0-9_]"
        let short = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)"
        let alternatives = [
            "today", "tonight", "tomorrow", "(mon|tues|wednes|thurs|fri|satur|sun)day",
            "january", "february", "march", "april", "june", "july", "august", "september", "october", "november",
            "december",
            "[0-9]{1,2}(st|nd|rd|th)", "[0-9]{1,2} \(short)", "\(short) [0-9]{1,2}", "[0-9]{4}-[0-9]{2}-[0-9]{2}",
        ].joined(separator: "|")
        return try? NSRegularExpression(pattern: "(?<!\(word))(\(alternatives))(?!\(word))", options: [.caseInsensitive])
    }()

    private static func names(aDate line: String) -> Bool {
        namesADate?.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) != nil
    }

    private static func date(_ ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }

    private static func text(_ ms: Double, locale: Locale, timeZone: TimeZone,
                             configure: (DateFormatter) -> Void) -> String {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = timeZone
        configure(formatter)
        return formatter.string(from: date(ms))
    }

    private enum Day { case today, yesterday, other(String) }

    private static func day(_ at: Double, now: Double, locale: Locale, timeZone: TimeZone) -> Day {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let day = date(at), today = date(now)
        if calendar.isDate(day, inSameDayAs: today) { return .today }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: today),
           calendar.isDate(day, inSameDayAs: yesterday) { return .yesterday }
        return .other(text(at, locale: locale, timeZone: timeZone) {
            $0.dateStyle = .medium
            $0.timeStyle = .none
        })
    }

    /// "21:40": always 24-hour.
    private static func clock(_ ms: Double, timeZone: TimeZone) -> String {
        text(ms, locale: Locale(identifier: "en_US_POSIX"), timeZone: timeZone) { $0.dateFormat = "HH:mm" }
    }

    /// A line's second line, with the date it waits for when the sentence doesn't name one itself.
    static func lineText(_ a: AskLine, now: Double, locale: Locale = .current,
                         timeZone: TimeZone = .current) -> String {
        guard let until = a.until, until != 0, !names(aDate: a.line) else { return a.line }
        var sentence = a.line
        if let last = sentence.last, ".!?…".contains(last) { sentence.removeLast() }
        let when: String
        switch day(until, now: now, locale: locale, timeZone: timeZone) {
        case .today: when = "today"
        case .yesterday: when = "yesterday"
        case .other(let written): when = written
        }
        return "\(sentence) · \(when)"
    }

    /// The words that close a line's conversation. A stopped line has its card instead, as has a question.
    static func closingWords(_ a: AskLine, now: Double, locale: Locale = .current,
                             timeZone: TimeZone = .current) -> String? {
        if a.state == .waiting || (a.state == .needs && a.question == nil) {
            return lineText(a, now: now, locale: locale, timeZone: timeZone)
        }
        guard a.state == .done || a.state == .earlier else { return nil }
        let word = a.dropped ? "Dropped" : "Done"
        switch day(a.movedAt, now: now, locale: locale, timeZone: timeZone) {
        case .today: return "\(word) today \(clock(a.movedAt, timeZone: timeZone))"
        case .yesterday: return "\(word) yesterday"
        case .other(let written): return "\(word) \(written)"
        }
    }

    /// The text box's words for a line's conversation.
    static func placeholder(_ state: AskState, hasQuestion: Bool) -> String {
        if hasQuestion { return "Answer in your own words…" }
        if state == .done || state == .earlier { return "Write here to pick this up again…" }
        return "Reply, or say what to change…"
    }

    // MARK: - Inside the main conversation and a line

    private static func visibleText(_ m: OpencodeMessage) -> String {
        m.parts.filter { $0.type == "text" && $0.synthetic != true && $0.ignored != true }
            .map { $0.text ?? "" }.joined(separator: "\n")
    }

    /// Does the message draw anything (the desktop's `isRenderableMessage`).
    private static func draws(_ m: OpencodeMessage) -> Bool {
        if m.info.role.rawValue == "user" {
            let text = visibleText(m)
            // A finished job's note is the box's, not a message.
            if text.drop(while: \.isWhitespace).hasPrefix("[background job \"") { return false }
            return !text.allSatisfy(\.isWhitespace) || m.parts.contains { $0.type == "file" }
        }
        return m.parts.contains { p in
            switch p.type {
            case "text": return p.synthetic != true && p.ignored != true && !(p.text ?? "").isEmpty
            case "step-start", "step-finish": return false
            case "tool":
                let tool = ChatJSON.string(p.extra["tool"])
                return tool != "todowrite" && tool != "todo_write"
            default: return true
            }
        }
    }

    /// "Following" / "Added to" go under the last row of Manta's reply to a user message: the last drawn assistant
    /// row before your next message. Keyed by that row's id. `drawn` is the ids of the rows on screen.
    static func filedByRow(_ messages: [OpencodeMessage], drawn: Set<String>,
                           filed: [AskFiled]) -> [String: [AskFiled]] {
        let byMessage = Dictionary(grouping: filed, by: \.messageId)
        var out: [String: [AskFiled]] = [:]
        var waiting: [AskFiled]?
        var row: String?
        func put() {
            if let waiting, let row { out[row, default: []] += waiting }
        }
        for m in messages {
            if m.info.role.rawValue == "user" {
                guard draws(m) else { continue }
                put()
                waiting = byMessage[m.info.id]
                row = nil
            } else if m.info.background != true, drawn.contains(m.info.id) {
                row = m.info.id
            }
        }
        put()
        return out
    }

    /// Where each of a line's runs goes: under the row of the reply that started its task, the last row before it
    /// when that reply draws none, and at the end when the start isn't in what is loaded.
    static func runsByRow(_ messages: [OpencodeMessage], drawn: Set<String>,
                          runs: [AskRun]) -> (byRow: [String: [AskRun]], atEnd: [AskRun]) {
        var startedAt: [String: Int] = [:]
        for (i, m) in messages.enumerated() {
            let calls = OpencodeMessage(info: m.info, parts: m.parts.filter { $0.type == "tool" })
            for id in ArtifactMatch.jobIds([calls], stored: []) where startedAt[id] == nil { startedAt[id] = i }
        }
        func row(for start: Int) -> String? {
            let reply = messages[start...].prefix { $0.info.role.rawValue == "assistant" }
            return (reply.first { drawn.contains($0.info.id) }
                ?? messages[..<start].last { drawn.contains($0.info.id) })?.info.id
        }
        var byRow: [String: [AskRun]] = [:]
        var atEnd: [AskRun] = []
        for run in runs {
            if let start = startedAt[run.id], let id = row(for: start) {
                byRow[id, default: []].append(run)
            } else {
                atEnd.append(run)
            }
        }
        return (byRow, atEnd)
    }
}
