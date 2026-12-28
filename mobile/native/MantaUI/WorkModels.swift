import Foundation

// ===========================================================================
// Wire shapes of the work reads Home and a project's page use (`work:home`,
// `work:project`, `work:counts`, `artifacts:ready`), mirroring
// `src/shared/workTypes.ts`. Foundation-only, unit-tested on Linux.
// ===========================================================================

struct WorkWait: Decodable, Equatable, Sendable {
    var kind: String
    var provider: String?
    var count: Int
    var until: Double?
    var reason: String?
}

struct SentenceFacts: Decodable, Equatable, Sendable {
    var running = 0
    var queued = 0
    var launchable = 0
    var finishedSinceLook = 0
    var needs = 0
    var ready = 0
    var failedOpen = 0
    var waits: [WorkWait] = []

    init(running: Int = 0, queued: Int = 0, launchable: Int = 0, finishedSinceLook: Int = 0,
         needs: Int = 0, ready: Int = 0, failedOpen: Int = 0, waits: [WorkWait] = []) {
        self.running = running
        self.queued = queued
        self.launchable = launchable
        self.finishedSinceLook = finishedSinceLook
        self.needs = needs
        self.ready = ready
        self.failedOpen = failedOpen
        self.waits = waits
    }

    private enum CodingKeys: String, CodingKey {
        case running, queued, launchable, finishedSinceLook, needs, ready, failedOpen, waits
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        running = try c.decodeIfPresent(Int.self, forKey: .running) ?? 0
        queued = try c.decodeIfPresent(Int.self, forKey: .queued) ?? 0
        launchable = try c.decodeIfPresent(Int.self, forKey: .launchable) ?? 0
        finishedSinceLook = try c.decodeIfPresent(Int.self, forKey: .finishedSinceLook) ?? 0
        needs = try c.decodeIfPresent(Int.self, forKey: .needs) ?? 0
        ready = try c.decodeIfPresent(Int.self, forKey: .ready) ?? 0
        failedOpen = try c.decodeIfPresent(Int.self, forKey: .failedOpen) ?? 0
        waits = try c.decodeIfPresent([WorkWait].self, forKey: .waits) ?? []
    }
}

struct WorkHome: Decodable, Equatable, Sendable {
    struct Box: Decodable, Equatable, Sendable {
        var needs: Int
        var ready: Int
        var facts: SentenceFacts
    }

    struct Project: Decodable, Equatable, Sendable, Identifiable {
        var slug: String
        var name: String
        /// `needs-you`, `failed`, `blocked`, `on-track`, `quiet`; a newer box may send another.
        var status: String
        var facts: SentenceFacts
        var strip: [Int]
        var id: String { slug }
    }

    var box: Box
    var projects: [Project]
}

/// A failed task being recovered; the box writes the words.
struct WorkRecovery: Decodable, Equatable, Sendable {
    var state: String
    var step: String
    var at: Double?
    var text: String
}

struct WorkNowRow: Decodable, Equatable, Sendable, Identifiable {
    /// Both null for a running job with no linked item.
    var itemId: String?
    var number: Int?
    var jobId: String?
    var title: String
    var agent: String?
    var agentName: String?
    var startedAt: Double
    var recovery: WorkRecovery?
    var id: String { itemId ?? jobId ?? "\(startedAt):\(title)" }
}

struct WorkEarlier: Decodable, Equatable, Sendable {
    struct Counts: Decodable, Equatable, Sendable {
        var shipped: Int?
        var checks: Int?
        var decisions: Int?
        var failed: Int?
        var failedThenPassed: Int?
        var failedRetried: Int?
    }

    struct Named: Decodable, Equatable, Sendable {
        var number: Int?
        var title: String
    }

    struct Names: Decodable, Equatable, Sendable {
        var kind: String
        var items: [Named]
        var more: Int
    }

    var since: Double
    var counts: Counts
    var names: Names?
    var total: Int
}

struct WorkProject: Decodable, Equatable, Sendable {
    var project: String
    var facts: SentenceFacts
    var earlier: WorkEarlier?
    var now: [WorkNowRow]
    /// Absent from a box that doesn't send it: no Waiting or Next line.
    var next: [WorkNextRow]?
    var lastLookedAt: Double?
    /// The box sent `earlier`, also as null: nothing since the last look.
    var sendsEarlier = false

    /// What the Earlier line is about. The box sends null when nothing happened: the boundary is then worked
    /// out as the box does it (`earlierSince` in `src/server/work/feed.mjs`).
    func earlierForVisit(now: Double) -> WorkEarlier? {
        if let earlier { return earlier }
        guard sendsEarlier else { return nil }
        let day = 86_400_000.0
        return WorkEarlier(since: max(lastLookedAt ?? now - day, now - 7 * day), counts: .init(), total: 0)
    }

    /// The line keeps what it said when the page was opened, unless that was "nothing" and something happened since.
    func earlierDuringVisit(opened: WorkEarlier?) -> WorkEarlier? {
        guard let opened, opened.total == 0, var latest = earlier, latest.total > 0 else { return opened }
        latest.since = opened.since
        return latest
    }
}

extension WorkProject {
    private enum CodingKeys: String, CodingKey { case project, facts, earlier, now, next, lastLookedAt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        project = try c.decode(String.self, forKey: .project)
        facts = try c.decode(SentenceFacts.self, forKey: .facts)
        earlier = try c.decodeIfPresent(WorkEarlier.self, forKey: .earlier)
        now = try c.decode([WorkNowRow].self, forKey: .now)
        next = try c.decodeIfPresent([WorkNextRow].self, forKey: .next)
        lastLookedAt = try c.decodeIfPresent(Double.self, forKey: .lastLookedAt)
        sendsEarlier = c.contains(.earlier)
    }
}

/// One thing an agent made for the person (`artifacts:ready`).
struct ReadyArtifact: Decodable, Equatable, Sendable, Identifiable {
    var id: String
    var project: String
    var projectName: String
    var runId: String?
    var routineId: String?
    var routineName: String?
    /// The session or run that made it (absent on an older box).
    var sessionId: String?
    var jobId: String?
    /// `text`, `link`, `file`, `report`, `page`.
    var kind: String
    var source: String?
    var title: String
    var preview: String?
    /// `copy`, `open`, `download`, `read`.
    var action: String
    var url: String?
    var expiresAt: Double?
    var agent: String?
    var agentName: String?
    var createdAt: Double
    var ready: Bool
}

struct ArtifactsReadyResult: Decodable, Equatable, Sendable {
    var rows: [ReadyArtifact]
}

/// `artifacts:get`: what an action needs beyond the row.
struct ArtifactContent: Decodable, Equatable, Sendable {
    struct File: Decodable, Equatable, Sendable {
        var name: String?
        var mime: String?
        var path: String?
    }

    struct Version: Decodable, Equatable, Sendable, Identifiable {
        var id: String
        var version: Int
        var createdAt: Double
        var changes: String?
    }

    struct Page: Decodable, Equatable, Sendable {
        var url: String?
        /// Newest first.
        var versions: [Version]?
    }

    var body: String?
    /// `available`, `expired`, `missing`.
    var availability: String
    var file: File?
    var page: Page?
}
