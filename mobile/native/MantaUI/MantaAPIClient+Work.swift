import Foundation

// ===========================================================================
// The work reads Home, a project's page and Artifacts use, and the answer and
// artifact writes. The desktop calls the same channels.
// ===========================================================================

struct ChatWindowRef: Decodable, Equatable, Sendable {
    var tmuxSession: String
    var windowIndex: Int
    /// The conversation the box opened; absent from an older box and from Manta's own.
    var sessionId: String? = nil
}

struct ArtifactsPage: Decodable, Equatable, Sendable {
    var rows: [ReadyArtifact]
    var nextCursor: String?
}

private struct ArtifactGetResult: Decodable {
    var row: ReadyArtifact
    var body: String?
    var availability: String
    var file: ArtifactContent.File?
    var page: ArtifactContent.Page?
}

private struct ArtifactWriteResult: Decodable { var ok: Bool }
private struct WorkActResult: Decodable {
    var ok: Bool?
    var queued: Bool?
    var error: String?
}

struct WorkItemPlace: Decodable, Equatable, Sendable {
    var project: String?
}

extension MantaAPIClient {
    func workHome() async throws -> WorkHome {
        try await callRequired("work:home", args: [], as: WorkHome.self)
    }

    func workProject(_ slug: String) async throws -> WorkProject {
        try await callRequired("work:project", args: [["project": slug]], as: WorkProject.self)
    }

    /// `work:activity`: every page of the window since `after`.
    func workActivity(_ slug: String, after: Double) async throws -> [WorkActivityRow] {
        var rows: [WorkActivityRow] = []
        var cursor: String?
        repeat {
            var input: [String: Any] = ["project": slug, "after": after.rounded(), "limit": 100]
            if let cursor { input["cursor"] = cursor }
            let page = try await callRequired("work:activity", args: [input], as: WorkActivity.self,
                                              failOnServerError: true)
            if let next = page.nextCursor, next == cursor { throw MantaError.server("The box sent the same page twice") }
            rows += page.rows
            cursor = page.nextCursor
        } while cursor != nil
        return rows
    }

    func workItem(_ item: String, project: String) async throws -> WorkItem {
        try await callRequired("work:item", args: [["item": item, "project": project]], as: WorkItem.self,
                               failOnServerError: true)
    }

    /// Resume, Run again or Drop; a refusal throws the box's sentence. True: it is queued for a slot.
    func workAct(_ action: FailureAction, item: String, project: String) async throws -> Bool {
        let args: [Any] = [["item": item, "project": project]]
        let out: WorkActResult
        switch action {
        case .resume: out = try await callRequired("work:resume", args: args, as: WorkActResult.self, failOnServerError: true)
        case .runAgain: out = try await callRequired("work:run-again", args: args, as: WorkActResult.self, failOnServerError: true)
        case .drop: out = try await callRequired("work:drop", args: args, as: WorkActResult.self, failOnServerError: true)
        // A link to Settings: the box has nothing to do for it.
        case .reconnect: throw MantaError.server("Reconnect is done in Settings")
        }
        return out.queued == true
    }

    /// `delegate:open-session`: the box puts the run's chat back if it was closed.
    func openRunSession(jobId: String) async throws {
        let out = try await callRequired("delegate:open-session", args: [["jobId": jobId]], as: WorkActResult.self)
        if out.ok == false { throw MantaError.server(out.error ?? "That session couldn’t be opened") }
    }

    func needsYou() async throws -> NeedsYouRead {
        try await callRequired("agents:needs-you", args: [], as: NeedsYouRead.self)
    }

    func artifactsReady(project: String?) async throws -> [ReadyArtifact] {
        let input: [String: Any] = project.map { ["project": $0] } ?? [:]
        return try await callRequired("artifacts:ready", args: [input], as: ArtifactsReadyResult.self).rows
    }

    /// `artifacts:all`, newest first.
    func artifactsAll(project: String?, before: String?) async throws -> ArtifactsPage {
        var input: [String: Any] = [:]
        if let project { input["projects"] = [project] }
        if let before { input["before"] = before }
        return try await callRequired("artifacts:all", args: [input], as: ArtifactsPage.self)
    }

    func artifactContent(id: String, markSeen: Bool = false) async throws -> (row: ReadyArtifact, content: ArtifactContent) {
        var input: [String: Any] = ["id": id]
        if markSeen { input["markSeen"] = true }
        let got = try await callRequired("artifacts:get", args: [input], as: ArtifactGetResult.self)
        return (got.row, ArtifactContent(body: got.body, availability: got.availability, file: got.file, page: got.page))
    }

    func artifactSeen(id: String) async throws {
        let written = try await callRequired("artifacts:seen", args: [["id": id]], as: ArtifactWriteResult.self)
        if !written.ok { throw MantaError.server("Your box didn’t take it") }
    }

    /// The reply is read as it is: `ok: false` is a refusal the card has words for.
    func sendDecision(_ reply: DecisionReply) async throws -> [String: JSONValue]? {
        try await call(reply.channel, args: [reply.payload], as: [String: JSONValue].self, failOnServerError: true)
    }

    /// `agents:question-get`; a box without it answers "unknown rpc channel".
    func questionRead(id: String) async throws -> TaskQuestionRead {
        try await callRequired("agents:question-get", args: [["id": id]], as: TaskQuestionRead.self, failOnServerError: true)
    }

    func dismissDecision(_ decision: Decision) async throws -> [String: JSONValue]? {
        switch decision.source {
        case .question(let question):
            return try await call("agents:question-dismiss", args: [["id": question.id]], as: [String: JSONValue].self,
                                  failOnServerError: true)
        case .wait(let wait):
            let input: [String: Any] = ["waitId": wait.waitId ?? "", "holdSeq": wait.holdSeq ?? 0]
            return try await call("agents:item-wait-dismiss", args: [input], as: [String: JSONValue].self,
                                  failOnServerError: true)
        }
    }

    /// The project's conversation with Manta (the newest, else a first one).
    /// `work:looked`: the project's page was looked at.
    func workLooked(_ slug: String, at: Double) async throws {
        _ = try await call("work:looked", args: [["project": slug, "at": at.rounded()]], as: [String: JSONValue].self)
    }

    func openProjectChat(_ slug: String?) async throws -> ChatWindowRef {
        let input: [String: Any] = ["project": slug ?? NSNull()]
        return try await callRequired("agents:open-project-chat", args: [input], as: ChatWindowRef.self)
    }

    /// Manta's own conversation.
    func openMantaChat() async throws -> ChatWindowRef {
        try await callRequired("agents:open-chat", args: [["slug": "manta"]], as: ChatWindowRef.self)
    }

    func workItemPlace(_ item: String) async throws -> WorkItemPlace {
        try await callRequired("work:item", args: [["item": item]], as: WorkItemPlace.self)
    }
}

extension HomeAPI {
    /// `api` is asked on every call, so a re-paired phone reads the box it is paired with now.
    static func box(_ api: @escaping @Sendable () -> MantaAPIClient) -> HomeAPI {
        HomeAPI(
            home: { try await api().workHome() },
            project: { try await api().workProject($0) },
            needs: { try await api().needsYou() },
            ready: { try await api().artifactsReady(project: $0) },
            send: { try await api().sendDecision($0) },
            dismiss: { try await api().dismissDecision($0) },
            looked: { try await api().workLooked($0, at: $1) },
            question: { try await api().questionRead(id: $0) })
    }
}
