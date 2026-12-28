import Foundation

// ===========================================================================
// Where Home's presses and a tapped alert lead. Foundation-only, unit-tested
// on Linux.
// ===========================================================================

/// The screens reached from Home, pushed on the app's one stack.
enum HomeRoute: Hashable, Sendable {
    case project(slug: String, name: String)
    /// The project's session list; `folder` is its own conversation's.
    case sessions(slug: String, name: String, tmuxSession: String, folder: String)
    /// One side chat of a project, by its ask id: that id outlives a handoff of its conversation.
    case line(project: String, ask: String)
    /// nil: every project.
    case artifacts(slug: String?)
    /// One folder of a project's files; `root` nil: the box is asked, `folder` nil: the root.
    case files(slug: String, name: String, root: String?, folder: String?)
    /// One file of the box, read-only.
    case file(path: String)
}

/// A project's Sessions. The agents' workspace is shared: it holds every project's conversation and every
/// agent's own, so (as on the desktop) its windows are a project's only where their folder is the folder of
/// the project's own conversation.
enum ProjectSessions {
    /// May this page rename or close the workspace as a whole?
    static func ownsWorkspace(_ tmuxSession: String) -> Bool {
        tmuxSession != MantaOwnChat.tmuxSession
    }

    /// The folder of the conversation in that window now. Read once, as the box names it: a window number
    /// is given to another chat once its window closes.
    static func folder(projects: [MantaProject], tmuxSession: String, windowIndex: Int) -> String? {
        let window = projects.first { $0.tmuxSession == tmuxSession }?.windows.first { $0.index == windowIndex }
        return window.flatMap { $0.paneCurrentPath.isEmpty ? nil : $0.paneCurrentPath }
    }

    static func rows(_ rows: [SessionProjectRows], projects: [MantaProject],
                     tmuxSession: String, folder: String) -> [SessionProjectRows] {
        let mine = rows.filter { $0.name == tmuxSession }
        guard !ownsWorkspace(tmuxSession) else { return mine }
        guard let project = projects.first(where: { $0.tmuxSession == tmuxSession }),
              !folder.isEmpty else { return [] }
        var trimmed = folder
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        func within(_ path: String) -> Bool { path == folder || path.hasPrefix(trimmed + "/") }
        return mine.compactMap { group in
            var group = group
            group.rows = group.rows.filter { row in
                // A session with no window has no folder to go by.
                guard case .window(let window) = row else { return false }
                return within(window.paneCurrentPath.isEmpty ? project.defaultCwd : window.paneCurrentPath)
            }
            return group.rows.isEmpty ? nil : group
        }
    }
}

/// What a tapped alert puts on screen, once the box has been asked about what it names.
enum AlertLanding: Equatable, Sendable {
    case session(String)
    case home(failure: String?)
    /// Home, with this question open.
    case decision(String)
    case project(slug: String)
    /// The page, in the app's viewer, over its project's Artifacts.
    case page(id: String, project: String, title: String)
    /// The link itself, over its project's Artifacts.
    case link(id: String, project: String, url: URL)
    case report(id: String, project: String, title: String, body: String)
    case artifacts(project: String, failure: String?)

    @MainActor
    static func of(
        _ destination: AlertDestination,
        now: Double,
        hasDecision: @MainActor (String) async -> Bool,
        artifact: @MainActor (String) async throws -> (row: ReadyArtifact, content: ArtifactContent),
        projectOfItem: @MainActor (String) async throws -> String?
    ) async -> AlertLanding {
        switch destination {
        case .session(let id):
            return .session(id)
        case .home:
            return .home(failure: nil)
        case .decision(let key, let sessionId):
            if await hasDecision(key) { return .decision(key) }
            return sessionId.map { .session($0) } ?? .home(failure: nil)
        case .artifact(let id):
            do {
                let got = try await artifact(id)
                return landing(id: id, row: got.row, content: got.content, now: now)
            } catch {
                return .home(failure: "Couldn’t open the artifact: \(HomeErrors.words(error))")
            }
        case .failure(let item):
            do {
                // An older box doesn't say which project an item is in: Home.
                guard let slug = try await projectOfItem(item) else { return .home(failure: nil) }
                return .project(slug: slug)
            } catch {
                return .home(failure: "Couldn’t open the failed task: \(HomeErrors.words(error))")
            }
        }
    }

    private static func landing(id: String, row: ReadyArtifact, content: ArtifactContent, now: Double) -> AlertLanding {
        switch row.action {
        case "open":
            let page = row.kind == "page"
            if let expires = row.expiresAt, expires <= now {
                return .artifacts(project: row.project, failure: page ? "The page has expired." : "This link has expired.")
            }
            guard let address = page ? content.page?.url : row.url, let url = URL(string: address) else {
                return .artifacts(project: row.project, failure: page ? "This page can’t be shown." : "This link has no address.")
            }
            return page
                ? .page(id: id, project: row.project, title: row.title)
                : .link(id: id, project: row.project, url: url)
        case "read":
            guard content.availability == "available", let body = content.body else {
                return .artifacts(project: row.project, failure: "The report isn’t there any more.")
            }
            return .report(id: id, project: row.project, title: row.title, body: body)
        default:
            return .artifacts(project: row.project, failure: nil)
        }
    }
}

/// A box without the work reads keeps the session list as its first screen.
enum FirstScreen: Equatable, Sendable {
    case home
    case sessionList
    /// Not known yet: nothing is drawn in place of either.
    case unknown

    /// `remembered`: what this box said the last time, for a launch before it has answered.
    static func of(_ state: BoxCapabilitiesState, remembered: Bool?) -> FirstScreen {
        if let box = state.known { return box.has(.workReads) ? .home : .sessionList }
        if let remembered { return remembered ? .home : .sessionList }
        if case .loading = state { return .unknown }
        return .sessionList
    }
}

/// The reply to show over Home after a message was sent from the talk bar: the
/// assistant's words after it, and whether it has finished.
enum TalkReply {
    static func of(_ messages: [OpencodeMessage], after messageID: String) -> (text: String, done: Bool) {
        guard let sent = messages.lastIndex(where: { $0.info.id == messageID }) else { return ("", false) }
        var texts: [String] = []
        var done = false
        for message in messages[(sent + 1)...] {
            if message.info.role == .user {
                if message.info.background == true { continue }
                break
            }
            guard message.info.role == .assistant else { continue }
            for part in message.parts where part.type == "text" && part.ignored != true && part.synthetic != true {
                let text = (part.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { texts.append(text) }
            }
            if let finish = message.info.finish { done = finish != "tool-calls" }
        }
        return (texts.joined(separator: "\n\n"), done)
    }
}
