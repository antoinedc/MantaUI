import Foundation

// ===========================================================================
// The routine card under a reply and its read-only sheet: which tool call is a
// routine card, the box's `routines:get` answer, and the desktop's words
// (`routinesView.ts`, `work/schedulesView.ts`), pinned by the shared
// `src/shared/routineCard.fixture.json`. Foundation only.
// ===========================================================================

/// A completed `routine_create` / `routine_update` tool call.
struct RoutineToolRef: Equatable, Sendable {
    let partId: String
    let isUpdate: Bool
    /// nil when the result names none: the card then has no buttons.
    let routineId: String?
    var name: String?
    var cron: String?
    var access: String?
    var notify: String?
    var memory: String?

    /// nil unless the part is a finished routine create / update; any other routine call stays an ordinary tool line.
    static func from(part: OpencodePart) -> RoutineToolRef? {
        guard part.type == "tool" else { return nil }
        var tool = (ChatJSON.string(part.extra["tool"]) ?? "").lowercased()
        for prefix in ["manta_", "manta-"] where tool.hasPrefix(prefix) { tool.removeFirst(prefix.count) }
        let isUpdate: Bool
        switch tool {
        case "routine_create", "routine-create": isUpdate = false
        case "routine_update", "routine-update": isUpdate = true
        default: return nil
        }
        let state = ChatJSON.object(part.extra["state"]) ?? [:]
        guard ChatJSON.string(state["status"]) == "completed" else { return nil }
        let input = ChatJSON.object(state["input"]) ?? [:]
        func text(_ key: String) -> String? { ChatJSON.string(input[key]).flatMap { $0.isEmpty ? nil : $0 } }
        return RoutineToolRef(partId: part.id, isUpdate: isUpdate, routineId: routineId(state: state, input: input),
                              name: text("name"), cron: text("cron"), access: text("access"), notify: text("notify"),
                              memory: text("memory"))
    }

    private static func routineId(state: [String: JSONValue], input: [String: JSONValue]) -> String? {
        let meta = ChatJSON.object(state["metadata"]) ?? [:]
        if let id = ["routineId", "routine_id", "id"].compactMap({ ChatJSON.string(meta[$0]) }).first, isID(id) { return id }
        let out = ChatJSON.string(state["output"]) ?? ""
        for pattern in [#"manta-routine:([0-9a-f]{8})"#, #"\b(?:routine\s+)?id[:=\s]+`?([0-9a-f]{8})\b"#, #"\b([0-9a-f]{8})\b"#] {
            guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive),
                  let match = regex.firstMatch(in: out, range: NSRange(out.startIndex..., in: out)),
                  let range = Range(match.range(at: 1), in: out) else { continue }
            return String(out[range])
        }
        return ChatJSON.string(input["id"]).flatMap { isID($0) ? $0 : nil }
    }

    private static func isID(_ s: String) -> Bool {
        s.count == 8 && s.allSatisfy(\.isHexDigit)
    }
}

// MARK: - `routines:get` / `routines:run-now`

struct RoutineInfo: Decodable, Equatable, Sendable {
    struct Model: Decodable, Equatable, Sendable {
        var providerID: String
        var modelID: String
        var variant: String?
    }

    var id: String
    var name: String
    var prompt: String?
    var directory: String?
    var cron: String
    var access: String?
    var notify: String?
    var model: Model?
    var nextRunAt: Double?
    /// The slug of the agent its runs use; nil for none.
    var agent: String?
}

struct RoutineRunInfo: Decodable, Equatable, Sendable, Identifiable {
    struct Report: Decodable, Equatable, Sendable {
        var outcome: String?
        var title: String?
        var summary: String?
    }

    var id: String
    var status: String
    var trigger: String?
    var queuedAt: Double
    var startedAt: Double?
    var report: Report?
    var error: String?
    var question: String?
    var notes: [String]?
}

struct RoutineDetailInfo: Decodable, Equatable, Sendable {
    var routine: RoutineInfo
    var runs: [RoutineRunInfo]
}

struct RoutineRunNowResult: Decodable, Equatable, Sendable {
    var alreadyQueued: Bool?
}

enum RoutineWords {
    /// The box's sentence for a routine that was deleted (`routines:get`, `routines:run-now`).
    static let goneMessage = "That routine no longer exists."

    static func isGone(_ error: Error) -> Bool {
        if case .server(let message)? = error as? MantaError { return message == goneMessage }
        return false
    }

    static func queued(name: String, alreadyQueued: Bool) -> String {
        alreadyQueued ? "\(name) is already waiting in line" : "\(name) is queued"
    }

    static func runNowFailed(_ reason: String) -> String { "Couldn't start the run — \(reason)" }

    /// The routine sheet's model row. With an agent and no model of its own the routine runs on the
    /// agent's model; the phone doesn't have that agent's name, so there is no row.
    static func modelText(_ routine: RoutineInfo, catalogue: [String: String]) -> String? {
        guard let model = routine.model else { return routine.agent == nil ? WorkWords.modelLabel(nil) : nil }
        let name = WorkWords.modelLabel("\(model.providerID)/\(model.modelID)", catalogue: catalogue)
        return model.variant.map { "\(name) · \($0)" } ?? name
    }

    static func tellMe(_ notify: String?) -> String {
        switch notify {
        case "always": return "Every run"
        case "failures": return "Only if it fails"
        case "never": return "Never"
        default: return "When it finds something"
        }
    }

    static func memoryLines(_ text: String?) -> Int {
        (text ?? "").split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.count
    }

    static func startsKnowing(lines: Int) -> String {
        "The baselines from this chat (\(lines) \(lines == 1 ? "line" : "lines"))"
    }

    static func tildePath(_ path: String) -> String {
        guard let range = path.range(of: #"^/(?:home|Users)/[^/]+(?=/|$)"#, options: .regularExpression) else { return path }
        return "~" + path[range.upperBound...]
    }

    static func folder(_ directory: String, access: String?) -> String {
        tildePath(directory) + (access == "edit" ? "" : " · read-only")
    }

    // MARK: Cadence

    private static let dowShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    private static let dowPlural = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"]
    private static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

    private static func pad(_ n: Int) -> String { n < 10 ? "0\(n)" : "\(n)" }

    private static func ordinal(_ n: Int) -> String {
        let v = n % 100
        if (11...13).contains(v) { return "th" }
        switch v % 10 {
        case 1: return "st"
        case 2: return "nd"
        case 3: return "rd"
        default: return "th"
        }
    }

    private static func number(_ s: String, _ range: ClosedRange<Int>) -> Int? {
        guard let n = Int(s), String(n) == s, range.contains(n) else { return nil }
        return n
    }

    /// "Weekdays at 9:00", as `cadenceText(cron, "at")`: presets first, anything else in `describeCron`'s words.
    static func cadence(_ cron: String) -> String {
        let f = cron.split(whereSeparator: \.isWhitespace).map(String.init)
        guard f.count == 5, let minute = number(f[0], 0...59), f[3] == "*" else { return describe(cron) }
        let (hourField, dom, dow) = (f[1], f[2], f[4])
        if hourField == "*", dom == "*", dow == "*" { return minute == 0 ? "Hourly" : "Hourly at :\(pad(minute))" }
        guard let hour = number(hourField, 0...23) else { return describe(cron) }
        let time = "\(hour):\(pad(minute))"
        if dom == "*", dow == "*" { return "Daily at \(time)" }
        if dom == "*", dow == "1-5" { return "Weekdays at \(time)" }
        if dom == "*", dow.range(of: #"^[0-6](,[0-6])*$"#, options: .regularExpression) != nil {
            let days = dow.split(separator: ",").compactMap { Int($0) }
            if zip(days, days.dropFirst()).allSatisfy({ $0 < $1 }) {
                let names = days.count == 1
                    ? dowPlural[days[0]]
                    : days.sorted { ($0 == 0 ? 7 : $0) < ($1 == 0 ? 7 : $1) }.map { dowShort[$0] }.joined(separator: ", ")
                return "\(names) at \(time)"
            }
        }
        if dow == "*", let day = number(dom, 1...31) { return "Monthly on the \(day)\(ordinal(day)) at \(time)" }
        return describe(cron)
    }

    private static func describe(_ cron: String) -> String {
        let raw = cron.trimmingCharacters(in: .whitespacesAndNewlines)
        let f = raw.split(whereSeparator: \.isWhitespace).map(String.init)
        guard f.count == 5 else { return raw.isEmpty ? "(invalid)" : raw }
        let (min, hour, dom, month, dow) = (f[0], f[1], f[2], f[3], f[4])
        func digits(_ s: String) -> Bool { !s.isEmpty && s.allSatisfy { $0.isASCII && $0.isNumber } }
        func padded(_ s: String) -> String { s.count == 1 ? "0" + s : s }
        func step(_ s: String) -> Int? { s.hasPrefix("*/") && digits(String(s.dropFirst(2))) ? Int(s.dropFirst(2)) : nil }
        let rest = dom == "*" && month == "*" && dow == "*"
        if let n = step(min), hour == "*", rest { return "every \(n) min" }
        if digits(min), hour == "*", rest { return min == "0" ? "hourly" : "hourly at :\(padded(min))" }
        if digits(min), let n = step(hour), rest { return "every \(n)h" }
        let time = digits(min) && digits(hour) ? "\(hour):\(padded(min))" : nil
        if let time, dom == "*", month == "*", dow != "*" {
            if dow == "1-5" { return "weekdays \(time)" }
            if ["0,6", "6,0", "0,7"].contains(dow) { return "weekends \(time)" }
            if digits(dow), let n = Int(dow) { return "\(dowShort[n % 7]) \(time)" }
        }
        if let time, rest { return "daily \(time)" }
        if let time, digits(dom), let n = Int(dom), month == "*", dow == "*" { return "monthly on the \(n)\(ordinal(n)) at \(time)" }
        return raw
    }

    // MARK: Next run

    /// nil for a field that does not parse; `.some(nil)` is "any".
    private static func field(_ text: String, _ range: ClosedRange<Int>) -> Set<Int>?? {
        if text == "*" { return .some(nil) }
        var allowed = Set<Int>()
        for part in text.split(separator: ",", omittingEmptySubsequences: false) {
            var body = String(part)
            var step = 1
            if let slash = body.firstIndex(of: "/") {
                guard let n = Int(body[body.index(after: slash)...]), n >= 1 else { return nil }
                step = n
                body = String(body[..<slash])
            }
            var low = range.lowerBound, high = range.upperBound
            if body != "*" {
                let ends = body.split(separator: "-", omittingEmptySubsequences: false).map { Int($0) }
                guard let first = ends.first ?? nil, let last = ends.count > 1 ? ends[1] : first else { return nil }
                (low, high) = (first, last)
            }
            guard low >= range.lowerBound, high <= range.upperBound, low <= high else { return nil }
            for v in stride(from: low, through: high, by: step) { allowed.insert(v) }
        }
        return .some(allowed)
    }

    /// The next time `cron` fires after `from` (epoch ms), in `calendar`'s time zone.
    static func nextRun(_ cron: String, from: Double, calendar: Calendar = .current) -> Double? {
        let f = cron.split(whereSeparator: \.isWhitespace).map(String.init)
        guard f.count == 5,
              let minutes = field(f[0], 0...59), let hours = field(f[1], 0...23), let doms = field(f[2], 1...31),
              let monthsAllowed = field(f[3], 1...12), var dows = field(f[4], 0...7) else { return nil }
        if let set = dows { dows = Set(set.map { $0 % 7 }) }
        let after = Date(timeIntervalSince1970: from / 1000)
        let today = calendar.startOfDay(for: after)
        for offset in 0...366 {
            guard let day = calendar.date(byAdding: .day, value: offset, to: today) else { return nil }
            let c = calendar.dateComponents([.month, .day, .weekday], from: day)
            guard let month = c.month, let date = c.day, let weekday = c.weekday else { return nil }
            if let monthsAllowed, !monthsAllowed.contains(month) { continue }
            let domHit = doms?.contains(date), dowHit = dows?.contains(weekday - 1)
            // Both restricted: either one matches (cron's rule).
            if let domHit, let dowHit { if !domHit && !dowHit { continue } }
            else if domHit == false || dowHit == false { continue }
            for hour in (hours.map { $0.sorted() } ?? Array(0...23)) {
                for minute in (minutes.map { $0.sorted() } ?? Array(0...59)) {
                    guard let at = calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day), at > after else { continue }
                    return at.timeIntervalSince1970 * 1000
                }
            }
        }
        return nil
    }

    private static func daysFrom(_ now: Double, _ ms: Double, _ calendar: Calendar) -> Int {
        let a = calendar.startOfDay(for: Date(timeIntervalSince1970: now / 1000))
        let b = calendar.startOfDay(for: Date(timeIntervalSince1970: ms / 1000))
        return calendar.dateComponents([.day], from: a, to: b).day ?? 0
    }

    private static func dateWords(_ ms: Double, _ calendar: Calendar) -> String {
        let c = calendar.dateComponents([.weekday, .day, .month], from: Date(timeIntervalSince1970: ms / 1000))
        return "\(dowShort[(c.weekday ?? 1) - 1]) \(c.day ?? 0) \(months[(c.month ?? 1) - 1])"
    }

    static func nextDay(_ ms: Double?, now: Double, calendar: Calendar = .current) -> String {
        guard let ms else { return "not scheduled" }
        let days = daysFrom(now, ms, calendar)
        if days <= 0 { return "today" }
        if days == 1 { return "tomorrow" }
        return dateWords(ms, calendar)
    }

    /// "Weekdays at 9:00 · first run tomorrow"; "—" with no schedule known.
    static func when(cron: String?, nextRunAt: Double?, isUpdate: Bool, now: Double, calendar: Calendar = .current) -> String {
        guard let cron else { return "—" }
        let next = nextRunAt ?? nextRun(cron, from: now, calendar: calendar)
        guard let next else { return cadence(cron) }
        return "\(cadence(cron)) · \(isUpdate ? "next run" : "first run") \(nextDay(next, now: now, calendar: calendar))"
    }

    // MARK: Runs

    static func runLabel(status: String, outcome: String?) -> String {
        switch status {
        case "done": return outcome == "findings" ? "Report ready" : "Nothing to report"
        case "failed": return "Failed"
        case "timed_out": return "Timed out"
        case "running": return "Running"
        case "queued": return "Waiting in line"
        case "needs_input": return "Needs you"
        case "cancelled": return "Stopped"
        default: return "Skipped"
        }
    }

    static func runDetail(_ run: RoutineRunInfo) -> String {
        switch run.status {
        case "done":
            let summary = (run.report?.summary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !summary.isEmpty { return summary }
            guard run.report?.outcome == "findings" else { return "" }
            return (run.report?.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        case "failed", "timed_out": return run.error ?? "The run didn’t finish."
        case "needs_input": return run.question ?? ""
        case "skipped": return run.notes?.first ?? ""
        default: return ""
        }
    }

    /// "Today at 9:00 · Report ready · you pressed Run now".
    static func runLine(_ run: RoutineRunInfo, now: Double, calendar: Calendar = .current) -> String {
        let ms = run.startedAt ?? run.queuedAt
        let day: String
        switch daysFrom(now, ms, calendar) {
        case 0: day = "Today"
        case -1: day = "Yesterday"
        case 1: day = "Tomorrow"
        default: day = dateWords(ms, calendar)
        }
        let c = calendar.dateComponents([.hour, .minute], from: Date(timeIntervalSince1970: ms / 1000))
        let line = "\(day) at \(c.hour ?? 0):\(pad(c.minute ?? 0)) · \(runLabel(status: run.status, outcome: run.report?.outcome))"
        return run.trigger == "manual" ? "\(line) · you pressed Run now" : line
    }
}

/// What the card shows: the routine as the box has it now, else what the tool call said.
struct RoutineCardContent: Equatable, Sendable {
    var title: String
    var kicker: String
    var when: String
    /// nil until the box has answered with the routine.
    var folder: String?
    var tellYou: String
    var startsKnowing: String?

    init(ref: RoutineToolRef, routine: RoutineInfo?, now: Double, calendar: Calendar = .current) {
        title = routine?.name ?? ref.name ?? "Routine"
        kicker = ref.isUpdate ? "Routine updated" : "Routine created"
        when = RoutineWords.when(cron: routine?.cron ?? ref.cron, nextRunAt: routine?.nextRunAt, isUpdate: ref.isUpdate,
                                 now: now, calendar: calendar)
        folder = routine?.directory.map { RoutineWords.folder($0, access: routine?.access ?? ref.access) }
        tellYou = RoutineWords.tellMe(routine?.notify ?? ref.notify)
        let lines = RoutineWords.memoryLines(ref.memory)
        startsKnowing = lines > 0 ? RoutineWords.startsKnowing(lines: lines) : nil
    }
}
