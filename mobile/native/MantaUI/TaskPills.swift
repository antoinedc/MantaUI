import Foundation

// ===========================================================================
// A task the agent started, as the one-line pill in a reply: the Swift port of
// the desktop's `deriveBackgroundCards` / `anchorBackgroundCards`
// (src/renderer/backgroundRun.ts) and of what `work/TaskStatusLine.tsx` puts on
// a line. Pinned by `src/shared/phoneSteps.fixture.json`. Change both together.
// ===========================================================================

struct TaskPill: Equatable, Sendable, Identifiable {
    var id: String
    var jobId: String?
    var childSessionId: String?
    var title: String
    var words: String
    var tone: String
    /// Epoch milliseconds.
    var at: Double?
    /// The task it opens; nil when the box names none for this run.
    var item: DelegateJobItem?
    /// False while the run has no session of its own to open (it never started).
    var hasSession: Bool
    /// The Architect's result: it holds the proposals the user acts on.
    var architect = false

    var sentence: String { "\(title) · \(words)" }
    var spoken: String { "Task, \(title), \(words)" }
}

/// What a finished run's `background-result` part says.
struct TaskResultFacts: Equatable, Sendable {
    var partId: String
    var jobId: String?
    var childSessionId: String?
    var name: String?
    var agent: String?
    var state: String?
    var endedBlocked: Bool
    /// When the message holding it was written, epoch milliseconds.
    var at: Double?
}

enum TaskPills {
    /// A job without what moves while it runs, so a transcript is only laid out again when a pill could change.
    static func facts(_ jobs: [DelegateJob]) -> [String: DelegateJob] {
        Dictionary(jobs.map { job in
            var kept = job
            kept.activity = nil
            kept.view = nil
            kept.statusLabel = nil
            kept.summary = nil
            kept.finishedAt = nil
            return (kept.id, kept)
        }, uniquingKeysWith: { first, _ in first })
    }

    /// The unfinished tasks of `sessionId`, oldest first. A run whose result is already in the transcript is left to
    /// its result's pill, so a task is never shown twice.
    static func live(jobs: [String: DelegateJob], sessionId: String, finishedJobs: Set<String>,
                     finishedChildren: Set<String>) -> [TaskPill] {
        let mine = jobs.values
            .filter { $0.parentSessionID == sessionId && ($0.supersededBy ?? "").isEmpty }
            .sorted { ($0.createdAt ?? 0, $0.id) < ($1.createdAt ?? 0, $1.id) }
        return mine.compactMap { job -> TaskPill? in
            if finishedJobs.contains(job.id) { return nil }
            if let child = job.childSessionID, finishedChildren.contains(child) { return nil }
            let phase: String
            if job.status == "running" || job.status == "paused" {
                phase = job.launchState == "uncertain" ? "uncertain" : job.status
            } else if failedBeforeStart(job) {
                phase = "not-started"
            } else if job.completionOwner == "manta" && job.completionDelivery == "pending" {
                phase = "settling"
            } else {
                return nil
            }
            let words = TaskPillWords.words(phase: phase, recovery: recovery(job))
            return TaskPill(
                id: "tp-\(job.id)", jobId: job.id, childSessionId: job.childSessionID,
                title: first(job.title, job.request, job.name) ?? "Background task",
                words: words.words, tone: words.tone, at: job.createdAt, item: job.item,
                hasSession: phase != "not-started" && !(job.childSessionID ?? "").isEmpty)
        }
    }

    static func finished(_ result: TaskResultFacts, jobs: [String: DelegateJob]) -> TaskPill {
        let job = result.jobId.flatMap { jobs[$0] }
            ?? result.childSessionId.flatMap { child in jobs.values.filter { $0.childSessionID == child }.max { ($0.createdAt ?? 0) < ($1.createdAt ?? 0) } }
        let agent = result.agent.map { $0.hasPrefix("agent-") ? String($0.dropFirst(6)) : $0 }
        let words = TaskPillWords.words(phase: "ended", state: result.state, endedBlocked: result.endedBlocked,
                                        recovery: job.flatMap(recovery))
        let child = result.childSessionId ?? job?.childSessionID
        return TaskPill(
            id: "tp-part-\(result.partId)", jobId: result.jobId ?? job?.id, childSessionId: child,
            title: first(job?.title, result.name, job?.agentName, agent) ?? "Background task",
            words: words.words, tone: words.tone, at: result.at, item: job?.item,
            hasSession: !(child ?? "").isEmpty, architect: result.agent == "agent-architect")
    }

    /// Each pill after the last message that existed when its task started; one older than them all goes on the first.
    static func anchor(_ pills: [TaskPill], messages: [(id: String, created: Double?)]) -> [String: [TaskPill]] {
        guard let firstID = messages.first?.id else { return [:] }
        var out: [String: [TaskPill]] = [:]
        for pill in pills {
            var anchor = firstID
            if let at = pill.at {
                for message in messages {
                    if let created = message.created, created <= at { anchor = message.id }
                }
            }
            out[anchor, default: []].append(pill)
        }
        return out
    }

    private static func failedBeforeStart(_ job: DelegateJob) -> Bool {
        guard job.status == "failed" else { return false }
        if job.launchState == "creating" || job.launchState == "submitting" { return true }
        return job.origin == "command" && (job.childSessionID ?? "").isEmpty
    }

    private static func recovery(_ job: DelegateJob) -> String? {
        if let recovery = job.recovery { return recovery.state == "asking" ? "asking" : "recovering" }
        return job.status == "failed" && !(job.supersededBy ?? "").isEmpty ? "replaced" : nil
    }

    private static func first(_ values: String?...) -> String? {
        for value in values {
            if let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { return text }
        }
        return nil
    }
}
