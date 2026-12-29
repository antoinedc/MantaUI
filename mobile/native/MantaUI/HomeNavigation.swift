import Foundation
#if canImport(Combine)
import Combine
#endif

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

// MARK: - Side chats

/// What `asks:find` said, within its time limit.
enum LineAnswer: Equatable, Sendable {
    case line(AskPlace)
    case noLine
    /// The box couldn't say, or answered too late.
    case unknown

    /// A door waits no longer than this before going where it goes without side chats.
    static let limit: Duration = .seconds(5)
    /// A conversation with a window can open without the answer: an ordinary session must not wait on a slow box.
    static let windowLimit: Duration = .seconds(1)

    static func of(_ lookup: AskLookup, limit: Duration = LineAnswer.limit,
                   find: @escaping @Sendable (AskLookup) async throws -> AskPlace?) async -> LineAnswer {
        await TimeLimit.run(limit) { () -> LineAnswer in
            do {
                guard let place = try await find(lookup) else { return .noLine }
                return .line(place)
            } catch {
                NSLog("[asks] couldn't look up a side chat: %@", String(describing: error))
                return .unknown
            }
        } ?? .unknown
    }
}

/// Where a door into a conversation leads.
enum LineDoor: Equatable, Sendable {
    case line(project: String, ask: String)
    /// Done on the spot: the project's main conversation, at that message.
    case main(project: String, messageId: String)
    /// Where the door goes without side chats.
    case asBefore

    static func of(_ answer: LineAnswer) -> LineDoor {
        guard case .line(let place) = answer else { return .asBefore }
        if let message = place.messageId, !message.isEmpty { return .main(project: place.project, messageId: message) }
        return .line(project: place.project, ask: place.ask)
    }
}

enum LineStack {
    /// For an alert or a search hit: over its own project's page, so Back is that project's name.
    static func overProject(_ project: String, name: String, ask: String) -> [HomeRoute] {
        [.project(slug: project, name: name), .line(project: project, ask: ask)]
    }
}

/// Which side chat each of Home's question cards belongs to, asked once per card.
@MainActor
final class QuestionLines {
    #if canImport(Combine)
    @Published private(set) var found: [String: AskPlace] = [:]
    #else
    private(set) var found: [String: AskPlace] = [:]
    #endif
    private var asked: Set<String> = []

    func look(_ key: String, find: @escaping @Sendable (AskLookup) async throws -> AskPlace?) async {
        guard let lookup = AskLookup.of(decisionKey: key), asked.insert(key).inserted else { return }
        switch await LineAnswer.of(lookup, find: find) {
        case .line(let place): found[key] = place
        case .noLine: break
        // Not an answer: ask again when the card is next shown.
        case .unknown: asked.remove(key)
        }
    }
}

#if canImport(Combine)
extension QuestionLines: ObservableObject {}
#endif

/// What a tapped alert puts on screen, once the box has been asked about what it names.
indirect enum AlertLanding: Equatable, Sendable {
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
    /// A side chat, over its project's page.
    case line(project: String, ask: String)
    /// The project's main conversation at this message; `otherwise` when it can't be opened.
    case mainMessage(project: String, messageId: String, otherwise: AlertLanding)

    @MainActor
    static func of(
        _ destination: AlertDestination,
        now: Double,
        hasDecision: @MainActor (String) async -> Bool,
        artifact: @MainActor (String) async throws -> (row: ReadyArtifact, content: ArtifactContent),
        projectOfItem: @MainActor (String) async throws -> String?,
        lookUp: @MainActor (AskLookup) async -> LineDoor = { _ in .asBefore }
    ) async -> AlertLanding {
        switch destination {
        case .session(let id):
            return through(await lookUp(.session(id)), otherwise: .session(id))
        case .home:
            return .home(failure: nil)
        case .decision(let key, let sessionId):
            var door = LineDoor.asBefore
            if let question = AskLookup.of(decisionKey: key) { door = await lookUp(question) }
            if case .line(let project, let ask) = door { return .line(project: project, ask: ask) }
            if await hasDecision(key) { return through(door, otherwise: .decision(key)) }
            guard let sessionId else { return through(door, otherwise: .home(failure: nil)) }
            if door == .asBefore { door = await lookUp(.session(sessionId)) }
            return through(door, otherwise: .session(sessionId))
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

    private static func through(_ door: LineDoor, otherwise: AlertLanding) -> AlertLanding {
        switch door {
        case .line(let project, let ask): return .line(project: project, ask: ask)
        case .main(let project, let messageId):
            return .mainMessage(project: project, messageId: messageId, otherwise: otherwise)
        case .asBefore: return otherwise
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
