import Foundation

// ===========================================================================
// The work reads Home, a project's page and Artifacts use, and the answer and
// artifact writes. The desktop calls the same channels.
// ===========================================================================

struct ChatWindowRef: Decodable, Equatable, Sendable {
    var tmuxSession: String
    var windowIndex: Int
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

    /// The registered project a folder belongs to (`projects:start-target`); nil: none, or the box refused that
    /// folder (one that is gone, say), which must not keep every other project's conversation from opening.
    func projectSlug(ofFolder folder: String) async throws -> String? {
        struct Target: Decodable {
            struct Project: Decodable { var slug: String }
            var project: Project?
        }
        do {
            return try await callRequired("projects:start-target", args: [["directory": folder]], as: Target.self).project?.slug
        } catch MantaError.server {
            return nil
        }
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
