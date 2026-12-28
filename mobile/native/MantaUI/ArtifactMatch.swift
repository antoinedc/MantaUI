import Foundation

// ===========================================================================
// The Swift port of `src/renderer/work/artifactMatch.ts`: which reply delivers
// an artifact. Pinned by the shared `src/shared/artifactMatch.fixture.json`
// (ArtifactMatchTests, artifactMatch.test.ts). Change both together.
//
// Whose: only an artifact made from this conversation (its own session, or a run
// it started). Which reply: the earliest reply with text that was running when
// the artifact was made, or began within ten minutes after.
// ===========================================================================

enum ArtifactMatch {
    static let lagMs: Double = 10 * 60_000
    static let skewMs: Double = 5_000

    private struct Reply { let id: String; let from: Double; let to: Double }

    private static func replies(_ messages: [OpencodeMessage]) -> [Reply] {
        messages.compactMap { m -> Reply? in
            guard m.info.role.rawValue == "assistant",
                  m.parts.contains(where: { $0.type == "text" && !($0.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
                  let from = m.info.time?.created else { return nil }
            return Reply(id: m.info.id, from: from, to: m.info.time?.completed ?? from)
        }.sorted { $0.from < $1.from }
    }

    static func isFromConversation(_ row: ReadyArtifact, sessionId: String, jobIds: Set<String>) -> Bool {
        if row.source == "routine" { return false }
        return row.sessionId == sessionId || row.jobId.map { jobIds.contains($0) } == true
    }

    private static let jobInAnswer = try? NSRegularExpression(pattern: #"\b(?:job|task|id) (job_[0-9A-Za-z-]+|[0-9a-f]{8})\b"#)

    /// The runs this conversation started: the job list's (`stored`), the finished results in the transcript, and what
    /// the start tools answered.
    static func jobIds(_ messages: [OpencodeMessage], stored: Set<String>) -> Set<String> {
        var ids = stored
        for m in messages {
            for p in m.parts {
                if p.type == "background-result", let job = ChatJSON.string(p.extra["jobId"]) { ids.insert(job) }
                guard p.type == "tool" else { continue }
                var tool = ChatJSON.string(p.extra["tool"]) ?? ""
                for prefix in ["mcp_", "mcp-", "manta_", "manta-"] where tool.hasPrefix(prefix) {
                    tool.removeFirst(prefix.count)
                    break
                }
                guard ["agent_start_task", "agent_handoff", "delegate"].contains(tool),
                      let out = ChatJSON.string(ChatJSON.object(p.extra["state"])?["output"]),
                      let match = jobInAnswer?.firstMatch(in: out, range: NSRange(out.startIndex..., in: out)),
                      let range = Range(match.range(at: 1), in: out) else { continue }
                ids.insert(String(out[range]))
            }
        }
        return ids
    }

    /// Artifact rows by the id of the message that delivers each, oldest artifact first within a message.
    static func match(_ messages: [OpencodeMessage], rows: [ReadyArtifact], stored: Set<String>) -> [String: [ReadyArtifact]] {
        guard !rows.isEmpty, let sessionId = messages.first?.info.sessionID else { return [:] }
        let jobs = jobIds(messages, stored: stored)
        let own = rows.filter { isFromConversation($0, sessionId: sessionId, jobIds: jobs) }
        guard !own.isEmpty else { return [:] }
        let list = replies(messages)
        var out: [String: [ReadyArtifact]] = [:]
        for row in own.sorted(by: { $0.createdAt < $1.createdAt }) {
            let at = row.createdAt
            guard let hit = list.first(where: {
                ($0.from <= at && at <= $0.to + skewMs) || ($0.from >= at - skewMs && $0.from <= at + lagMs)
            }) else { continue }
            out[hit.id, default: []].append(row)
        }
        return out
    }
}

/// Which chat windows the app opened as a project's conversation (`agents:open-project-chat`). As on the desktop, only
/// such a conversation draws artifact cards: Manta's own and a chat opened any other way has no project here.
@MainActor
final class ProjectConversations {
    static let shared = ProjectConversations()
    private var slugs: [String: String] = [:]

    private func key(_ box: String, _ tmuxSession: String, _ windowIndex: Int) -> String {
        "\(box)\u{0}\(tmuxSession)\u{0}\(windowIndex)"
    }

    func remember(box: String, tmuxSession: String, windowIndex: Int, slug: String) {
        slugs[key(box, tmuxSession, windowIndex)] = slug
    }

    func slug(box: String, tmuxSession: String, windowIndex: Int) -> String? {
        slugs[key(box, tmuxSession, windowIndex)]
    }
}
