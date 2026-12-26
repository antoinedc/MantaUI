import Foundation

// ===========================================================================
// The Swift port of the words in `src/renderer/work/stepSummary.ts` (the one
// steps line of a finished reply) and `work/taskLines.ts` (a task's pill),
// pinned by `src/shared/phoneSteps.fixture.json`. Change both together.
// ===========================================================================

/// One tool call, as far as the steps line reads it.
struct StepCall: Equatable, Sendable {
    var tool: String
    /// The box's `view.activity.kind`; nil from a box that doesn't send it.
    var kind: String?
    var status: String
    var output: String
    /// The box's `view.activity.label`.
    var label: String = ""
    var title: String = ""
    var description: String = ""
    var agent: String = ""
}

/// A task one run of calls started.
struct StepTask: Equatable, Sendable {
    var title: String
    /// The agent's id as the call names it; nil when it names none.
    var agent: String?
    /// The run's id as the call's answer states it.
    var jobId: String?
}

/// One run of calls, as the whole-reply Activity sheet lists it.
struct StepRow: Equatable, Sendable {
    var title: String
    var detail: String
    var kind: String
    var tasks: [StepTask]
}

enum StepWords {
    private static let sourceKinds: Set<String> = ["read", "search", "list", "fetch", "websearch"]
    private static let editKinds: Set<String> = ["edit", "write"]
    private static let maxPhrases = 3
    private static let detailMax = 4

    /// A call that started a task: finished, not failed, not refused.
    static func startedATask(_ call: StepCall) -> Bool {
        let name = bareName(call.tool)
        let starts = name == "agent_start_task" || name == "agent_handoff" || call.kind == "delegate"
        guard starts, call.status == "completed" else { return false }
        if name == "agent_start_task" { return !call.output.hasPrefix("Not started: ") }
        if name == "agent_handoff" { return !call.output.hasPrefix("Not handed off") }
        return true
    }

    /// "23 steps · read 4 sources · 3 tasks started". `steps` is the box's call count over the reply's runs.
    static func line(steps: Int, calls: [StepCall]) -> String {
        var sources = 0, edits = 0, commands = 0, tasks = 0
        for call in calls {
            if startedATask(call) {
                tasks += 1
            } else if let kind = call.kind {
                if sourceKinds.contains(kind) {
                    sources += 1
                } else if editKinds.contains(kind) {
                    edits += 1
                } else if kind == "bash" {
                    commands += 1
                }
            }
        }
        var phrases: [String] = []
        if sources > 0 { phrases.append("read \(counted(sources, "source"))") }
        if edits > 0 { phrases.append("made \(counted(edits, "edit"))") }
        if commands > 0 { phrases.append("ran \(counted(commands, "command"))") }
        // Tasks never drop: the other phrases give way to them.
        phrases = Array(phrases.prefix(tasks > 0 ? maxPhrases - 1 : maxPhrases))
        if tasks > 0 { phrases.append("\(counted(tasks, "task")) started") }
        return ([counted(steps, "step")] + phrases).joined(separator: " · ")
    }

    /// One run's row. `label` is the box's words for the run; `fallback` is the stand-in of a box without runs.
    static func row(label: String, calls: [StepCall], fallback: Bool) -> StepRow {
        let started = calls.filter(startedATask)
        let labels = calls.filter { !startedATask($0) }.map(partLabel).filter { !$0.isEmpty }
        let onlyTasks = !started.isEmpty && started.count == calls.count
        var detail = ""
        if !fallback && calls.count > 1 {
            detail = labels.prefix(detailMax).joined(separator: " · ")
            if labels.count > detailMax { detail += " · +\(labels.count - detailMax) more" }
        }
        let title: String
        if onlyTasks {
            title = "Started \(counted(started.count, "task"))"
        } else if fallback {
            title = counted(calls.count, "tool call")
        } else {
            title = label
        }
        return StepRow(
            title: title, detail: detail,
            kind: onlyTasks ? "delegate" : (calls.compactMap(\.kind).first ?? "other"),
            tasks: started.map(task))
    }

    private static func bareName(_ tool: String) -> String {
        var name = tool.lowercased()
        for prefix in ["mcp_", "mcp-", "manta_", "manta-"] where name.hasPrefix(prefix) {
            name.removeFirst(prefix.count)
            break
        }
        return name
    }

    private static func partLabel(_ call: StepCall) -> String {
        let title = call.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if bareName(call.tool) == "agent_start_task" && !title.isEmpty { return "Task not started: \(title)" }
        return call.label
    }

    private static let jobInAnswer = try? NSRegularExpression(pattern: #"\b(?:job|task|id) (job_[0-9A-Za-z-]+|[0-9a-f]{8})\b"#)

    private static func task(_ call: StepCall) -> StepTask {
        let trimmed = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines) }
        var agent = trimmed(call.agent).lowercased()
        if agent.hasPrefix("@") { agent.removeFirst() }
        let output = call.output
        let job = jobInAnswer?.firstMatch(in: output, range: NSRange(output.startIndex..., in: output))
            .flatMap { Range($0.range(at: 1), in: output) }
            .map { String(output[$0]) }
        return StepTask(
            title: [trimmed(call.title), trimmed(call.description), call.label].first { !$0.isEmpty } ?? "a task",
            agent: agent.isEmpty ? nil : agent, jobId: job)
    }

    private static func counted(_ n: Int, _ one: String) -> String { "\(n) \(n == 1 ? one : one + "s")" }
}

/// The state words of a task's pill.
enum TaskPillWords {
    /// `phase`, `state` and `recovery` are the desktop's `LineState` and `RunRecovery`.
    static func words(phase: String, state: String? = nil, endedBlocked: Bool = false,
                      recovery: String? = nil) -> (words: String, tone: String) {
        switch recovery {
        case "recovering": return ("recovering", "run")
        case "asking": return ("waiting for your answer", "you")
        case "replaced": return ("stopped", "idle")
        default: break
        }
        switch phase {
        case "starting": return ("starting", "run")
        case "running": return ("running", "run")
        case "paused": return ("paused", "idle")
        case "settling": return ("wrapping up", "run")
        case "uncertain": return ("couldn’t confirm it started", "wait")
        case "not-started": return ("failed to start", "bad")
        default: break
        }
        if endedBlocked { return ("needs a decision", "you") }
        switch state {
        case "completed", "done": return ("done", "ok")
        case "failed": return ("failed", "bad")
        case "stopped": return ("stopped", "idle")
        default: return (state.flatMap { $0.isEmpty ? nil : $0 } ?? "finished", "idle")
        }
    }
}

/// What a block of the transcript is to the grouping below.
enum TurnBlockRole<Run> {
    /// A run of tool calls: told by the reply's steps line, never drawn on its own.
    case run(Run)
    /// Where one of your messages (or a break in the conversation) starts a new reply.
    case boundary
    /// The reply's closing line ("Pondered for 38s"): the steps line goes above it.
    case footer
    case content
}

enum ReplyTurns {
    /// Take the runs out of `blocks` and give each finished reply that ran something one line, after its last block.
    /// While `running`, the reply at the tail gets none: the working line is its status.
    static func collapse<Block, Run>(
        _ blocks: [Block], running: Bool,
        role: (Block) -> TurnBlockRole<Run>,
        line: ([Run]) -> Block?
    ) -> [Block] {
        var out: [Block] = []
        var runs: [Run] = []
        var footerAt: Int?
        func close(live: Bool) {
            if !live, !runs.isEmpty, let steps = line(runs) {
                if let at = footerAt, at == out.count - 1 { out.insert(steps, at: at) } else { out.append(steps) }
            }
            runs = []
            footerAt = nil
        }
        for block in blocks {
            switch role(block) {
            case .run(let run):
                runs.append(run)
            case .boundary:
                close(live: false)
                out.append(block)
            case .footer:
                footerAt = out.count
                out.append(block)
            case .content:
                out.append(block)
            }
        }
        close(live: running)
        return out
    }
}
