import Foundation
#if canImport(Combine)
import Combine
#endif

// ===========================================================================
// One project's list of asks, for one visit to its page. The box is reached
// only through `AsksAPI`, so this is unit-tested on Linux.
// ===========================================================================

/// The `asks:*` calls. A box that doesn't list `side-chats-1` is never asked: that is decided here, for every
/// caller.
struct AsksAPI: Sendable {
    /// The paired box.
    var box: @MainActor @Sendable () -> String
    /// nil: what the box can do couldn't be read.
    private let supported: @MainActor @Sendable () async -> Bool?
    private let listCall: @Sendable (_ project: String) async throws -> AsksList
    private let seenCall: @Sendable (_ ask: String) async throws -> Void
    private let findCall: @Sendable (_ lookup: AskLookup) async throws -> AskPlace?

    init(box: @escaping @MainActor @Sendable () -> String,
         supported: @escaping @MainActor @Sendable () async -> Bool?,
         list: @escaping @Sendable (_ project: String) async throws -> AsksList,
         seen: @escaping @Sendable (_ ask: String) async throws -> Void,
         find: @escaping @Sendable (_ lookup: AskLookup) async throws -> AskPlace?) {
        self.box = box
        self.supported = supported
        listCall = list
        seenCall = seen
        findCall = find
    }

    /// Throws when it can't be told what the box can do: that is never read as "an older box".
    private func can() async throws -> Bool {
        guard let can = await supported() else { throw MantaError.transport("Can’t reach your box") }
        return can
    }

    /// nil: an older box, which has no list.
    func list(_ project: String) async throws -> AsksList? {
        guard try await can() else { return nil }
        return try await listCall(project)
    }

    func seen(_ ask: String) async throws {
        guard try await can() else { throw MantaError.server("Update your box to use this") }
        try await seenCall(ask)
    }

    /// nil: no line, or an older box. A thrown error means the box couldn't say.
    func find(_ lookup: AskLookup) async throws -> AskPlace? {
        guard try await can() else { return nil }
        return try await findCall(lookup)
    }
}

/// Make one per project page and keep it as long as the page is in the navigation stack: its life is the visit
/// (a done line stays in place until the page is left).
@MainActor
final class AsksStore {
    let project: String
    private let api: AsksAPI
    private let now: @MainActor () -> Date

    #if canImport(Combine)
    /// What the box last answered. nil: nothing read yet, or an older box.
    @Published private(set) var list: AsksList?
    /// The box has answered once: with a list, "off", or as an older box. A failed read is no answer.
    @Published private(set) var answered = false
    @Published private(set) var readAt: Date?
    @Published private(set) var offline = false
    @Published private(set) var error: String?
    /// Why the last "seen" wasn't taken.
    @Published private(set) var seenError: String?
    #else
    private(set) var list: AsksList?
    private(set) var answered = false
    private(set) var readAt: Date?
    private(set) var offline = false
    private(set) var error: String?
    private(set) var seenError: String?
    #endif

    /// Keeps the live event subscriptions for as long as the store lives.
    var events: AnyObject?

    private let reads = OneReadAtATime<String, AsksList?>()
    private var shownBox: String?
    private var shownDone: Set<String> = []
    private var seenSent: Set<String> = []

    init(project: String, api: AsksAPI, now: @escaping @MainActor () -> Date = { Date() }) {
        self.project = project
        self.api = api
        self.now = now
    }

    /// nil unless side chats are on for the project.
    var content: AsksContent? {
        if case .enabled(let content) = list { return content }
        return nil
    }

    /// The lines, with the done ones of this visit held in place.
    var lines: [AskLine] { AskWords.holdDone(content?.asks ?? [], shownDone: shownDone) }

    var groups: AskGroups { AskWords.group(lines) }

    /// Off, on with no lines, and an older box all leave the project page as it was.
    var showsList: Bool { !(content?.asks.isEmpty ?? true) }

    /// On opening the page, on reconnect and on return to the foreground. One read at a time; whatever is asked
    /// while one runs is read once, after it.
    func load() async {
        let box = api.box()
        // Another box was paired: nothing of the last one stays.
        if let shownBox, shownBox != box { clear() }
        shownBox = box
        await reads.ask(box, read: { [api, project] asked in
            let list = try await api.list(project)
            guard api.box() == asked else { throw BoxChanged() }
            return list
        }, deliver: { [weak self] in self?.apply($0) }).value
    }

    /// An `asks.changed` event. One that can't be read (nil) may be about this project.
    func changed(_ hint: AsksChangedHint?) async {
        guard hint == nil || hint?.project == project else { return }
        await load()
    }

    /// A line's row is on screen with the app in front, or the line was opened. Only a finished line not seen
    /// yet is sent, once a visit; after a failure the next call sends it again.
    func seen(_ id: String) async {
        guard let line = lines.first(where: { $0.id == id }), line.state == .done, !line.seen,
              seenSent.insert(id).inserted else { return }
        do {
            try await api.seen(id)
            seenError = nil
        } catch {
            seenSent.remove(id)
            // Leaving the screen cancels the call; that says nothing about the box.
            if !Task.isCancelled { seenError = HomeErrors.words(error) }
        }
    }

    private func apply(_ result: Result<AsksList?, Error>) {
        switch result {
        case .success(let read):
            if case .enabled(let content)? = read {
                for line in content.asks {
                    switch line.state {
                    case .done: shownDone.insert(line.id)
                    case .earlier: break
                    // Open again: its next finish is to be marked seen too.
                    case .running, .needs, .stopped, .waiting: seenSent.remove(line.id)
                    }
                }
            }
            if list != read { list = read }
            answered = true
            readAt = read == nil ? nil : now()
            offline = false
            error = nil
        case .failure(let failure):
            if failure is BoxChanged { return }
            // The last list stays.
            offline = HomeErrors.isUnreachable(failure)
            error = offline ? nil : HomeErrors.words(failure)
        }
    }

    private func clear() {
        list = nil
        answered = false
        readAt = nil
        offline = false
        error = nil
        seenError = nil
        shownDone = []
        seenSent = []
    }
}

#if canImport(Combine)
extension AsksStore: ObservableObject {}
#endif
