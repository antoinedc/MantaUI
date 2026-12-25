import Foundation
#if canImport(Combine)
import Combine
#endif

// ===========================================================================
// What Home and a project's page show, and what their presses do. The box is
// reached only through `HomeAPI`, so this is unit-tested on Linux.
// ===========================================================================

struct HomeAPI: Sendable {
    var home: @Sendable () async throws -> WorkHome
    var project: @Sendable (_ slug: String) async throws -> WorkProject
    var needs: @Sendable () async throws -> NeedsYouRead
    var ready: @Sendable (_ project: String?) async throws -> [ReadyArtifact]
    var send: @Sendable (_ reply: DecisionReply) async throws -> [String: JSONValue]?
    var dismiss: @Sendable (_ decision: Decision) async throws -> [String: JSONValue]?
}

/// The box couldn't be reached, as opposed to answering with a refusal.
enum HomeErrors {
    static func isUnreachable(_ error: Error) -> Bool {
        switch error {
        case MantaError.transport: return true
        case is URLError: return true
        default: return false
        }
    }

    static func words(_ error: Error) -> String {
        switch error as? MantaError {
        case .server(let message), .transport(let message): return message
        case .authRequired: return "This phone is no longer paired with your box"
        default: return error.localizedDescription
        }
    }
}

enum CardState: Equatable, Sendable {
    case sending
    /// The box wants a tap after a spoken answer.
    case confirm(words: String)
    case failed(String)
    case settled(Settled)
}

@MainActor
final class HomeModel {
    /// nil: Home. A slug: that project's page.
    let scope: String?
    private let api: HomeAPI
    private let queue: AnswerQueue
    private let boxId: @MainActor () -> String
    private let now: @MainActor () -> Date
    var leadName = "Manta"

    #if canImport(Combine)
    @Published private(set) var home: WorkHome?
    @Published private(set) var project: WorkProject?
    @Published private(set) var decisions: [Decision] = []
    @Published private(set) var others: [OtherNeed] = []
    @Published private(set) var ready: [ReadyArtifact] = []
    @Published private(set) var states: [String: CardState] = [:]
    @Published private(set) var expanded: String?
    @Published private(set) var loadedAt: Date?
    @Published private(set) var offline = false
    @Published private(set) var error: String?
    /// A queued answer the box refused, whose card is no longer there.
    @Published private(set) var queueError: String?
    #else
    private(set) var home: WorkHome?
    private(set) var project: WorkProject?
    private(set) var decisions: [Decision] = []
    private(set) var others: [OtherNeed] = []
    private(set) var ready: [ReadyArtifact] = []
    private(set) var states: [String: CardState] = [:]
    private(set) var expanded: String?
    private(set) var loadedAt: Date?
    private(set) var offline = false
    private(set) var error: String?
    private(set) var queueError: String?
    #endif

    /// Home's project order, held still while the screen is in front.
    private var order: [String] = []
    /// The box what is shown came from.
    private var shownBox: String?
    private var loading = false
    private var loadAgain = false

    init(scope: String? = nil, api: HomeAPI, queue: AnswerQueue = AnswerQueue(),
         boxId: @escaping @MainActor () -> String, now: @escaping @MainActor () -> Date = { Date() }) {
        self.scope = scope
        self.api = api
        self.queue = queue
        self.boxId = boxId
        self.now = now
    }

    var projects: [WorkHome.Project] { HomeWords.apply(home?.projects ?? [], order: order) }

    var isLoading: Bool { loadedAt == nil && error == nil && !offline }

    /// Is there anything in the "Needs you" part, waiting or just answered.
    var hasNeeds: Bool { !decisions.isEmpty || !others.isEmpty || queueError != nil }

    /// Every decision on screen is answered: the heading says so.
    var allAnswered: Bool {
        others.isEmpty && !decisions.isEmpty && decisions.allSatisfy {
            if case .settled = states[$0.key] { return true }
            return false
        }
    }

    /// The screen came to the front: answered rows go, and the order may move.
    func appeared() async {
        states = states.filter { if case .settled = $0.value { return false } else { return true } }
        order = []
        queueError = nil
        await load()
    }

    /// One read at a time; a change that arrives during one is read after it.
    func load() async {
        if loading {
            loadAgain = true
            return
        }
        loading = true
        defer { loading = false }
        repeat {
            loadAgain = false
            await read()
        } while loadAgain
    }

    private func read() async {
        // Another box was paired: nothing of the last one stays.
        if let shownBox, shownBox != boxId() { clear() }
        shownBox = boxId()
        await flushQueue()
        do {
            var needs: NeedsYouRead
            if let scope {
                async let project = api.project(scope)
                async let waiting = api.needs()
                self.project = try await project
                needs = try await waiting.ofProject(scope)
            } else {
                async let home = api.home()
                async let waiting = api.needs()
                async let made = api.ready(nil)
                let read = try await home
                needs = try await waiting
                ready = try await made
                if order.isEmpty { order = HomeWords.order(read.projects) }
                self.home = read
            }
            show(needs)
            loadedAt = now()
            offline = false
            error = nil
        } catch {
            // Leaving the screen cancels the read; that says nothing about the box.
            if Task.isCancelled { return }
            if HomeErrors.isUnreachable(error) {
                offline = true
            } else {
                offline = false
                self.error = HomeErrors.words(error)
            }
        }
    }

    private func clear() {
        home = nil
        project = nil
        decisions = []
        others = []
        ready = []
        states = [:]
        order = []
        expanded = nil
        loadedAt = nil
        offline = false
        error = nil
        queueError = nil
    }

    private func show(_ needs: NeedsYouRead) {
        let cards = NeedsCards.cards(needs, now: now().timeIntervalSince1970 * 1000, leadName: leadName)
        // A card just answered stays as its done row until the screen is left.
        let present = Set(cards.decisions.map(\.key))
        let kept = decisions.filter { d in
            guard !present.contains(d.key), case .settled = states[d.key] else { return false }
            return true
        }
        decisions = (cards.decisions + kept).sorted { $0.at < $1.at }
        others = cards.others
        let keys = Set(decisions.map(\.key))
        states = states.filter { keys.contains($0.key) }
        for queued in queue.all where queued.boxId == boxId() && keys.contains(queued.key) {
            states[queued.key] = .settled(AnswerWords.waits(queued.shown))
        }
        if expanded.map({ !isOpen($0) }) ?? true { expanded = decisions.first { isOpen($0.key) }?.key }
    }

    private func isOpen(_ key: String) -> Bool {
        guard decisions.contains(where: { $0.key == key }) else { return false }
        if case .settled = states[key] { return false }
        return true
    }

    func open(_ key: String) {
        expanded = key
    }

    /// `shown` is what the done row quotes.
    func answer(_ decision: Decision, reply: DecisionReply, shown: String) async {
        let key = decision.key
        if states[key] == .sending { return }
        states[key] = .sending
        do {
            let outcome = ReplyOutcome.of(try await api.send(reply), to: reply)
            switch outcome {
            case .accepted: finish(key, NeedsCards.answered(decision, shown: shown))
            case .needsConfirm: states[key] = .confirm(words: shown)
            case .settled(let reason): finish(key, NeedsCards.settled(reason))
            case .refused(let reason): states[key] = .failed(AnswerWords.sendFailed(reason))
            }
            if case .accepted = outcome { await load() }
        } catch {
            guard HomeErrors.isUnreachable(error) else {
                states[key] = .failed(AnswerWords.sendFailed(HomeErrors.words(error)))
                return
            }
            offline = true
            queue.add(QueuedAnswer(boxId: boxId(), key: key, shown: shown, reply: reply))
            finish(key, AnswerWords.waits(shown))
        }
    }

    func dismiss(_ decision: Decision) async {
        let key = decision.key
        if states[key] == .sending { return }
        states[key] = .sending
        do {
            let reply = try await api.dismiss(decision)
            if reply?["ok"] == .bool(false) {
                var reason = "Your box refused it"
                if case .string(let text)? = reply?["error"] { reason = text }
                if reply?["code"] == .string("STALE") {
                    finish(key, NeedsCards.settled(reason))
                } else {
                    states[key] = .failed(AnswerWords.dismissFailed(reason))
                }
                return
            }
            finish(key, NeedsCards.dismissed(decision))
            await load()
        } catch {
            states[key] = .failed(AnswerWords.dismissFailed(HomeErrors.words(error)))
        }
    }

    /// A spoken answer that takes a tap before it is sent.
    func askTap(_ key: String, words: String) {
        states[key] = .confirm(words: words)
    }

    /// "Not yet" on the tap card: nothing was sent.
    func unconfirm(_ key: String) {
        states[key] = nil
    }

    private func finish(_ key: String, _ settled: Settled) {
        states[key] = .settled(settled)
        if expanded == key { expanded = decisions.first { isOpen($0.key) }?.key }
    }

    /// Send what waited for the box, oldest first; stops while it can't be reached.
    func flushQueue() async {
        let box = boxId()
        for queued in queue.all where queued.boxId == box {
            do {
                let outcome = ReplyOutcome.of(try await api.send(queued.reply), to: queued.reply)
                // Removed by another screen's flush while this one was sending.
                guard queue.all.contains(where: { $0.boxId == box && $0.key == queued.key }) else { continue }
                queue.remove(boxId: box, key: queued.key)
                let decision = decisions.first { $0.key == queued.key }
                switch outcome {
                case .accepted:
                    if let decision { states[queued.key] = .settled(NeedsCards.answered(decision, shown: queued.shown)) }
                case .needsConfirm:
                    states[queued.key] = .confirm(words: queued.shown)
                case .settled(let reason):
                    if decision != nil { states[queued.key] = .settled(NeedsCards.settled(reason)) }
                    else { queueError = "Couldn’t send “\(queued.shown)”: \(AnswerWords.sentence(reason))." }
                case .refused(let reason):
                    if decision != nil { states[queued.key] = .failed(AnswerWords.sendFailed(reason)) }
                    else { queueError = "Couldn’t send “\(queued.shown)”: \(AnswerWords.sentence(reason))." }
                }
            } catch {
                if HomeErrors.isUnreachable(error) { return }
                states[queued.key] = .failed(AnswerWords.sendFailed(HomeErrors.words(error)))
                queueError = "Couldn’t send “\(queued.shown)”: \(AnswerWords.sentence(HomeErrors.words(error)))."
                queue.remove(boxId: box, key: queued.key)
            }
        }
    }
}

#if canImport(Combine)
extension HomeModel: ObservableObject {}
#endif
