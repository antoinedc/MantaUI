import Foundation

// ===========================================================================
// A project's Waiting, Next and Earlier rows and the task sheet as words: the
// Swift port of the desktop's `work/projectView.ts` and `work/taskPanelView.ts`,
// pinned by `src/shared/phoneWork.fixture.json`. Change both together.
// ===========================================================================

struct WorkNextRow: Decodable, Equatable, Sendable {
    var kind: String
    var queuedFor: String?
    var itemId: String?
    var number: Int?
    var title: String?
    var agent: String?
    var model: String?
    var at: Double?
    var waitKind: String?
    var provider: String?
    var count: Int?
}

struct WorkActivityRow: Decodable, Equatable, Sendable {
    var at: Double
    var kind: String
    var itemId: String?
    var number: Int?
    var title: String
    var agent: String?
    var agentName: String?
    var model: String?
    var auto: Bool?
    var status: String?
    var artifactId: String?
    var requestId: String?
    var text: String?
    var durationMs: Double?
}

struct WorkActivity: Decodable, Equatable, Sendable {
    var rows: [WorkActivityRow]
    var nextCursor: String?
}

struct WorkItem: Decodable, Equatable, Sendable {
    struct Held: Decodable, Equatable, Sendable { var text: String? }
    struct Item: Decodable, Equatable, Sendable {
        var id: String
        var number: Int
        var title: String
        var held: Held?
    }
    struct StartedFrom: Decodable, Equatable, Sendable {
        var sessionId: String
        var messageId: String
    }
    struct Header: Decodable, Equatable, Sendable {
        var pill: String
        var startedFrom: StartedFrom?
    }
    struct Now: Decodable, Equatable, Sendable {
        var agent: String?
        var agentName: String?
        var model: String?
        var auto: Bool?
        var startedAt: Double
        var line: String?
    }
    struct Result: Decodable, Equatable, Sendable {
        var status: String
        var at: Double
        var text: String?
        var endReason: String?
        var durationMs: Double?
    }
    struct Failure: Decodable, Equatable, Sendable {
        var actions: [String]
        var endReason: String?
        var durationMs: Double?
        var model: String?
    }
    struct History: Decodable, Equatable, Sendable {
        var at: Double
        var kind: String
        var agent: String?
        var agentName: String?
        var model: String?
        var auto: Bool?
        var text: String?
        var status: String?
        var durationMs: Double?
    }
    struct Run: Decodable, Equatable, Sendable {
        var jobId: String
        var sessionId: String?
        var live: Bool
    }

    var item: Item
    var header: Header
    var now: Now?
    var recovery: WorkRecovery?
    var failure: Failure?
    var result: Result?
    var history: [History]
    var runs: [Run]
}

/// A row's state, and what is said for it (the desktop's `StatusLogo`).
enum WorkLogo: String, Sendable {
    case run, ok, you, wait, bad, queued

    var words: String {
        switch self {
        case .run: return "Running"
        case .ok: return "Done"
        case .you: return "Needs you"
        case .wait: return "Waiting"
        case .bad: return "Failed"
        case .queued: return "Queued"
        }
    }
}

struct WorkRowView: Equatable, Sendable, Identifiable {
    var id: String
    var logo: WorkLogo
    /// nil: nothing to open (a wait, a schedule).
    var item: String?
    var number: Int?
    var title: String
    var sub: String?
    var time: String = ""

    var heading: String { TaskWords.heading(number, title) }
    /// One element for VoiceOver: title, state word, detail, time.
    var spoken: String { [heading, logo.words, sub ?? "", time].filter { !$0.isEmpty }.joined(separator: ", ") }
}

enum ActivityRange: String, CaseIterable, Identifiable, Sendable {
    case look, today, week
    var id: String { rawValue }
}

enum TaskWords {
    static func heading(_ number: Int?, _ title: String) -> String {
        number.map { "#\($0) \(title)" } ?? title
    }

    static func elapsed(_ ms: Double) -> String {
        let min = max(1, Int((ms / 60_000).rounded()))
        return min < 60 ? "\(min) min" : "\(min / 60) h \(min % 60) min"
    }

    static func modelText(_ model: String?, auto: Bool?, _ catalogue: [String: String]) -> String? {
        guard let model, !model.isEmpty else { return nil }
        let name = WorkWords.modelLabel(model, catalogue: catalogue)
        return auto == true ? "\(name) (auto)" : name
    }

    static func whoLine(_ agent: String?, _ model: String?, _ catalogue: [String: String], auto: Bool? = nil) -> String? {
        guard let agent, !agent.isEmpty else { return nil }
        return [agent, modelText(model, auto: auto, catalogue)].compactMap { $0 }.joined(separator: " · ")
    }

    // MARK: Waiting and Next

    private static func waitsForSlot(_ r: WorkNextRow) -> Bool { r.kind == "queued" && r.queuedFor != "start" }

    /// The tasks waiting for a free slot, by name, and how many there are in all. The box lists at most
    /// 12 upcoming rows, so its uncapped facts can count more than `next` holds.
    static func waiting(_ next: [WorkNextRow]?, facts: SentenceFacts,
                        catalogue: [String: String]) -> (rows: [WorkRowView], count: Int) {
        guard let next else { return ([], 0) }
        let listed = next.enumerated().filter { waitsForSlot($0.element) }.map { i, r in
            WorkRowView(id: "waiting:\(i):\(r.itemId ?? "")", logo: .wait, item: r.itemId, number: r.number,
                        title: r.title ?? "", sub: whoLine(r.agent, r.model, catalogue))
        }
        let sent = next.filter { $0.kind == "wait" && $0.waitKind == "slots" }.reduce(listed.count) { $0 + ($1.count ?? 0) }
        let known = facts.waits.filter { $0.kind == "slots" }.reduce(facts.queued) { $0 + $1.count }
        return (listed, max(sent, known))
    }

    private static func tasks(_ n: Int) -> String { "\(n) \(n == 1 ? "task" : "tasks")" }

    static func waitingLine(_ count: Int) -> String { "\(tasks(count)), the box is busy" }

    static func waitingNote(_ count: Int) -> String {
        "\(tasks(count)). \(count == 1 ? "It starts by itself" : "They start by themselves") when the box has room."
    }

    static func waitTitle(_ r: WorkNextRow) -> String {
        let n = r.count ?? 0
        let s = n == 1 ? "s" : ""
        if r.waitKind == "plan" {
            let provider = r.provider.flatMap { $0.isEmpty ? nil : $0 } ?? "provider"
            return "\(tasks(n)) resume\(s) when the \(provider) plan resets"
        }
        if r.waitKind == "budget" { return "\(tasks(n)) wait\(s) for the background budget" }
        return WorkWords.slotsText(n)
    }

    /// Everything upcoming that isn't waiting for a slot: queued, then waits, then scheduled.
    static func next(_ next: [WorkNextRow]?, now: Double, catalogue: [String: String]) -> [WorkRowView] {
        let ranks = ["queued": 0, "wait": 1, "scheduled": 2]
        let kept = (next ?? []).filter { !waitsForSlot($0) && !($0.kind == "wait" && $0.waitKind == "slots") }
        return kept.enumerated()
            .compactMap { offset, row in ranks[row.kind].map { (rank: $0, offset: offset, row: row) } }
            .sorted { ($0.rank, $0.offset) < ($1.rank, $1.offset) }
            .map { _, i, r in
                let id = "next:\(i):\(r.itemId ?? r.title ?? "")"
                let time = r.at.map { HomeWords.timeText($0, now: now) } ?? ""
                switch r.kind {
                case "wait": return WorkRowView(id: id, logo: .wait, title: waitTitle(r), time: time)
                case "scheduled":
                    return WorkRowView(id: id, logo: .queued, title: r.title ?? "", sub: "Scheduled", time: time)
                default:
                    let sub = ["Waiting to start", whoLine(r.agent, r.model, catalogue)].compactMap { $0 }
                        .joined(separator: " · ")
                    return WorkRowView(id: id, logo: .queued, item: r.itemId, number: r.number,
                                       title: r.title ?? "", sub: sub)
                }
            }
    }

    static func nextLine(_ rows: [WorkRowView]) -> String? {
        guard let first = rows.first else { return nil }
        return rows.count == 1 ? first.title : "\(first.title), and \(rows.count - 1) more"
    }

    // MARK: Earlier

    /// The Earlier line's text; nil (a box that sends no Earlier) is no line. With nothing since the last look the
    /// line stays: it is the way to Today and Last 7 days.
    static func earlierLine(_ earlier: WorkEarlier?, recovery: Bool = false,
                            time: (Double) -> String = WorkWords.defaultClock) -> String? {
        guard let earlier else { return nil }
        if earlier.total == 0 { return "Nothing since \(time(earlier.since))" }
        return WorkWords.earlierLines(earlier, time: time, recovery: recovery)?.line1
    }

    static func rangeStart(_ range: ActivityRange, since: Double?, now: Double, calendar: Calendar = .current) -> Double {
        let day = 86_400_000.0
        switch range {
        case .today:
            return calendar.startOfDay(for: Date(timeIntervalSince1970: now / 1000)).timeIntervalSince1970 * 1000
        case .week: return now - 7 * day
        case .look: return since ?? now - day
        }
    }

    static func rangeLabel(_ range: ActivityRange, lastLookedAt: Double?, since: Double?,
                           time: (Double) -> String = WorkWords.defaultClock) -> String {
        switch range {
        case .today: return "Today"
        case .week: return "Last 7 days"
        case .look:
            guard lastLookedAt != nil, let at = since ?? lastLookedAt else { return "Last 24 hours" }
            return "Since you last looked · \(time(at))"
        }
    }

    /// The feed's pages as one list, newest first, no row twice.
    static func earlier(_ rows: [WorkActivityRow], now: Double, recovery: Bool = false) -> [WorkRowView] {
        var seen: Set<String> = []
        return rows.sorted { $0.at > $1.at }.compactMap { r in
            let key = [String(r.at), r.kind, r.itemId ?? "", r.artifactId ?? "", r.requestId ?? "", r.title]
                .joined(separator: "|")
            return seen.insert(key).inserted ? earlierRow(r, id: key, now: now, recovery: recovery) : nil
        }
    }

    private static func ended(_ status: String?) -> (logo: WorkLogo, word: String) {
        switch status {
        case "failed": return (.bad, "Didn’t finish")
        case "stopped": return (.queued, "Stopped")
        default: return (.ok, "Finished")
        }
    }

    private static func earlierRow(_ r: WorkActivityRow, id: String, now: Double,
                                   recovery: Bool) -> WorkRowView {
        var logo = WorkLogo.ok
        var sub = r.text
        switch r.kind {
        case "shipped": sub = r.text ?? "Shipped"
        case "run-ended":
            let end = ended(r.status)
            // Recovery on: the history keeps the fact, in grey.
            logo = recovery && r.status == "failed" ? .queued : end.logo
            sub = r.status == "failed" ? WorkWords.failureReason(r.text, durationMs: r.durationMs) ?? end.word
                : r.text ?? end.word
        case "run-started": logo = .queued; sub = r.text ?? "Started"
        case "answered": logo = .you; sub = r.text ?? "Answered"
        case "asked": logo = .you; sub = r.text ?? "Asked you"
        case "request":
            logo = .you
            sub = r.itemId != nil ? "Became task #\(r.number.map(String.init) ?? "")" : r.text
        case "created": logo = .queued; sub = "Added"
        case "closed":
            logo = r.status == "stopped" ? .queued : .ok
            sub = r.text ?? (r.status == "stopped" ? "Closed without finishing" : "Closed")
        case "artifact": sub = "Made something for you"
        case "check":
            logo = r.status == "failed" ? .bad : .ok
            sub = r.text ?? (r.status == "failed" ? "Didn’t finish" : "Ran")
        default: break
        }
        return WorkRowView(id: id, logo: logo, item: r.itemId, number: r.number, title: r.title, sub: sub,
                           time: HomeWords.timeText(r.at, now: now))
    }

    // MARK: The task

    static func pill(_ task: WorkItem) -> (logo: WorkLogo, label: String) {
        if let recovery = task.recovery {
            return (.you, recovery.state == "asking" ? "Needs you" : "Recovering")
        }
        switch task.header.pill {
        case "running": return (.run, "Running")
        case "done": return (.ok, "Done")
        case "waiting": return (.wait, "Waiting")
        case "needs-you": return (.you, "Needs you")
        default: return (.queued, "Next")
        }
    }

    static func startedLine(_ task: WorkItem, now: Double) -> String? {
        guard task.header.startedFrom != nil else { return nil }
        let request = task.history.first { $0.kind == "request" }
        let created = request ?? task.history.first { $0.kind == "created" }
        let what = request?.text.map { "“\($0)”" } ?? "your request"
        return "Started from \(what)" + (created.map { " · \(HomeWords.timeText($0.at, now: now))" } ?? "")
    }

    /// Who is on the task or last was.
    static func agent(of task: WorkItem) -> (name: String, model: String?, auto: Bool)? {
        if let now = task.now, let name = now.agentName ?? now.agent { return (name, now.model, now.auto == true) }
        let run = task.history.first { ($0.kind == "run-started" || $0.kind == "run-ended") && $0.agentName != nil }
        return run.flatMap { r in r.agentName.map { ($0, r.model, r.auto == true) } }
    }

    struct Fact: Equatable, Sendable {
        var label: String
        var value: String
        var note: String? = nil
    }

    static func facts(_ task: WorkItem, now: Double, catalogue: [String: String]) -> [Fact] {
        var out: [Fact] = []
        let pill = task.header.pill
        if let recovery = task.recovery {
            let at = recovery.step == "retry-at" ? recovery.at.map { " \(HomeWords.timeText($0, now: now))" } : nil
            out.append(Fact(label: "Now", value: recovery.text + (at ?? "")))
        } else if pill == "done", let r = task.result {
            let text = r.status == "failed" && !(r.endReason ?? "").isEmpty
                ? WorkWords.failureReason(r.endReason, durationMs: r.durationMs) : r.text
            let word = r.status == "done" ? "Done" : r.status == "failed" ? "Didn’t finish" : "Stopped"
            out.append(Fact(label: "Result", value: "\(text ?? word) at \(HomeWords.timeText(r.at, now: now))"))
        } else if pill == "needs-you", let held = task.item.held?.text, !held.isEmpty {
            out.append(Fact(label: "Now", value: held))
        } else if let running = task.now {
            out.append(Fact(label: "Now", value: running.line ?? "Running"))
        }
        if let agent = agent(of: task) {
            out.append(Fact(label: "Who", value: agent.name))
            if let model = modelText(agent.model, auto: agent.auto, catalogue) {
                let note = pill == "done" ? "ran on" : pill == "next" || pill == "waiting" ? "will run on" : nil
                out.append(Fact(label: "Model", value: model, note: note))
            }
        }
        if let running = task.now {
            out.append(Fact(label: "Running for", value: elapsed(now - running.startedAt)))
        }
        return out
    }

    /// Oldest first; `sub` is who did it and on what.
    static func history(_ task: WorkItem, now: Double, catalogue: [String: String],
                        recovery: Bool = false) -> [WorkRowView] {
        let live = task.header.pill == "running" ? task.history.first { $0.kind == "run-started" } : nil
        return task.history.sorted { $0.at < $1.at }.enumerated().map { i, h in
            var logo = WorkLogo.ok
            var text: String
            switch h.kind {
            case "run-started": logo = h == live ? .run : .ok; text = h.text ?? "Started"
            case "run-ended":
                let end = ended(h.status)
                logo = recovery && h.status == "failed" ? .queued : end.logo
                text = (h.status == "failed" ? WorkWords.failureReason(h.text, durationMs: h.durationMs) : h.text) ?? end.word
            case "created": logo = .queued; text = "Added"
            case "request": logo = .you; text = h.text.map { "You asked: \($0)" } ?? "You asked for it"
            case "asked": logo = .you; text = h.text.map { "Asked you: \($0)" } ?? "Asked you"
            case "answered": logo = .you; text = h.text.map { "You answered: \($0)" } ?? "You answered"
            case "report": text = h.text ?? "Reported"
            case "closed":
                logo = h.status == "stopped" ? .queued : .ok
                text = h.text ?? (h.status == "stopped" ? "Closed without finishing" : "Closed")
            case "shipped": text = "Shipped"
            case "version": text = "A new version went out"
            default: text = h.text ?? h.kind
            }
            let run = h.kind == "run-started" || h.kind == "run-ended"
            return WorkRowView(id: "\(h.at):\(h.kind):\(i)", logo: logo, title: text,
                               sub: run ? whoLine(h.agentName ?? h.agent, h.model, catalogue, auto: h.auto) : nil,
                               time: HomeWords.timeText(h.at, now: now))
        }
    }

    /// The run "Open …’s session" opens: the one going now, else the newest with a session.
    static func sessionRun(_ task: WorkItem) -> (jobId: String, sessionId: String)? {
        let with = task.runs.filter { $0.sessionId != nil }
        guard let run = with.first(where: \.live) ?? with.first, let session = run.sessionId else { return nil }
        return (run.jobId, session)
    }

    /// What a failed task offers, in the desktop's order: only what the box lists, plus Reconnect for a lost login.
    static func failureActions(_ failure: WorkItem.Failure) -> [FailureAction] {
        let has = { failure.actions.contains($0) }
        guard has("resume") || has("run-again") || has("drop") else { return [] }
        return FailureAction.allCases.filter {
            $0 == .reconnect ? WorkWords.isLostLogin(failure.endReason) : has($0.rawValue)
        }
    }
}

/// The box's `work.changed` hint, as far as one project's screen reads it.
struct WorkHint: Decodable, Equatable, Sendable {
    var projects: [String]?

    /// A hint that names no project means any of them may have changed.
    func concerns(_ slug: String) -> Bool {
        guard let projects, !projects.isEmpty else { return true }
        return projects.contains(slug)
    }
}

/// One read at a time, with at most one follow-up: however often it is asked while a read runs, one more read
/// comes after it. Only an answer to what is asked for now is handed over, so an older one never replaces a newer one.
@MainActor
final class OneReadAtATime<Key: Equatable & Sendable, Value: Sendable> {
    typealias Read = @MainActor (Key) async throws -> Value
    typealias Deliver = @MainActor (Result<Value, Error>) -> Void

    private var wanted: (key: Key, read: Read, deliver: Deliver)?
    private var askedAgain = false
    private var running: Task<Void, Never>?

    /// The returned task ends when nothing is left to read.
    @discardableResult
    func ask(_ key: Key, read: @escaping Read, deliver: @escaping Deliver) -> Task<Void, Never> {
        wanted = (key, read, deliver)
        if let running {
            askedAgain = true
            return running
        }
        let task = Task {
            repeat {
                askedAgain = false
                guard let asked = wanted else { break }
                let result: Result<Value, Error>
                do { result = .success(try await asked.read(asked.key)) } catch { result = .failure(error) }
                if let latest = wanted, latest.key == asked.key { latest.deliver(result) }
            } while askedAgain
            // The closures hold the screen, which holds this.
            wanted = nil
            running = nil
        }
        running = task
        return task
    }
}

enum FailureAction: String, CaseIterable, Sendable {
    case resume, reconnect
    case runAgain = "run-again"
    case drop

    var title: String {
        switch self {
        case .resume: return "Resume"
        case .reconnect: return "Reconnect"
        case .runAgain: return "Run again"
        case .drop: return "Drop"
        }
    }
}
