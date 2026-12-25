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
    var looked: @Sendable (_ project: String, _ at: Double) async throws -> Void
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
    /// Kept on the phone until the box can be reached.
    case waiting(Settled)
    /// The box has it and is delivering it.
    case accepted(Settled)
    /// Delivered, dismissed, or the question moved on.
    case settled(Settled)

    /// Is the card a row with nothing left to press.
    var isDone: Bool {
        switch self {
        case .waiting, .accepted, .settled: return true
        case .sending, .confirm, .failed: return false
        }
    }
}

@MainActor
final class HomeModel {
    /// nil: Home. A slug: that project's page.
    let scope: String?
    private let api: HomeAPI
    /// `api` for one box, nil unless the phone is paired with it.
    private let connect: @MainActor (_ boxId: String) -> HomeAPI?
    private let queue: AnswerQueue
    private let boxId: @MainActor () -> String
    private let now: @MainActor () -> Date
    var leadName = "Manta"
    /// How long a project's page is on screen before the project counts as looked at (the desktop's).
    static let lookedAfter: Duration = .seconds(2)
    /// Spoken answers not handed off yet.
    private let outbox: VoiceOutbox?
    /// Answers acknowledged and not yet delivered.
    private let sent: AnswerQueue
    private let press: PressBudget
    /// The answers given from this screen, offered again if the box gives up on one.
    private(set) var tried: [String: QueuedAnswer] = [:]
    /// Counts acknowledgements, so a read begun before one says nothing about it.
    private var serial = 0
    private var acceptedAt: [String: Int] = [:]
    private var lookedSent = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    /// The delivery check of an answer that had waited on the phone.
    private(set) var confirming: Task<Void, Never>?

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
    /// Earlier as the visit began: it follows the box until the visit is recorded.
    @Published private(set) var earlier: WorkEarlier?
    /// The question being answered by typing.
    @Published private(set) var typing: String?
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
    private(set) var earlier: WorkEarlier?
    private(set) var typing: String?
    #endif

    /// Home's project order, held still while the screen is in front.
    private var order: [String] = []
    /// The box what is shown came from.
    private var shownBox: String?
    private var loading = false
    private var loadAgain = false

    init(scope: String? = nil, api: HomeAPI, connect: (@MainActor (String) -> HomeAPI?)? = nil, queue: AnswerQueue = AnswerQueue(),
         outbox: VoiceOutbox? = nil, press: PressBudget = PressBudget(),
         boxId: @escaping @MainActor () -> String, now: @escaping @MainActor () -> Date = { Date() }) {
        self.scope = scope
        self.api = api
        self.connect = connect ?? { _ in api }
        self.queue = queue
        self.sent = AnswerQueue(defaults: queue.defaults, key: AnswerQueue.sentKey)
        self.outbox = outbox
        self.press = press
        self.boxId = boxId
        self.now = now
    }

    var projects: [WorkHome.Project] { HomeWords.apply(home?.projects ?? [], order: order) }

    var isLoading: Bool { loadedAt == nil && error == nil && !offline }

    /// Is there anything in the "Needs you" part, waiting or just answered.
    var hasNeeds: Bool { !decisions.isEmpty || !others.isEmpty || queueError != nil }

    /// Every decision on screen is delivered or dismissed: the heading says so.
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

    /// One read at a time; a change that arrives during one is read after it, and its caller waits for that.
    func load() async {
        if loading {
            loadAgain = true
            await withCheckedContinuation { waiters.append($0) }
            return
        }
        loading = true
        defer {
            loading = false
            waiters.forEach { $0.resume() }
            waiters = []
        }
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
        let started = serial
        do {
            var needs: NeedsYouRead
            if let scope {
                async let project = api.project(scope)
                async let waiting = api.needs()
                let read = try await project
                needs = try await waiting.ofProject(scope)
                if !lookedSent { earlier = read.earlier }
                self.project = read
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
            show(needs, since: started)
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
        earlier = nil
        typing = nil
        tried = [:]
        acceptedAt = [:]
        lookedSent = false
    }

    /// The visit to a project's page, recorded once.
    func markLooked() async {
        guard let scope, project != nil, !lookedSent else { return }
        lookedSent = true
        // Bookkeeping, not the person's action: the next visit simply records again.
        do {
            try await api.looked(scope, now().timeIntervalSince1970 * 1000)
        } catch {
            NSLog("[home] work:looked failed: %@", String(describing: error))
        }
    }

    private func show(_ needs: NeedsYouRead, since started: Int) {
        let cards = NeedsCards.cards(needs, now: now().timeIntervalSince1970 * 1000, leadName: leadName)
        // A card just answered stays as its done row until the screen is left.
        let present = Set(cards.decisions.map(\.key))
        let kept = decisions.filter { d in
            !present.contains(d.key) && states[d.key]?.isDone == true
        }
        decisions = (cards.decisions + kept).sorted { $0.at < $1.at }
        others = cards.others
        let keys = Set(decisions.map(\.key))
        states = states.filter { keys.contains($0.key) }
        for queued in queue.all where queued.boxId == boxId() && keys.contains(queued.key) {
            states[queued.key] = .waiting(AnswerWords.waits(queued.shown))
        }
        // Listed again with a reason: the box gave up on an answer it had acknowledged.
        for question in needs.questions {
            let key = "question:\(question.id)"
            guard let why = question.error, (acceptedAt[key] ?? 0) <= started else { continue }
            let kept = sent.all.first { $0.boxId == boxId() && $0.key == key }
                ?? (states[key]?.isDone == true ? tried[key] : nil)
            if let kept { gaveUp(kept, AnswerWords.sendFailed(why)) }
        }
        // A spoken answer that was waiting for its tap when the app closed.
        for (recording, place) in spokenAnswers() where recording.askTap == true && keys.contains(place.key) {
            if states[place.key] == nil, let words = recording.words { states[place.key] = .confirm(words: words) }
        }
        if expanded.map({ !isOpen($0) }) ?? true { expanded = decisions.first { isOpen($0.key) }?.key }
    }

    private func isOpen(_ key: String) -> Bool {
        guard decisions.contains(where: { $0.key == key }) else { return false }
        return states[key]?.isDone != true
    }

    func open(_ key: String) {
        expanded = key
    }

    /// `shown` is what the done row quotes.
    func answer(_ decision: Decision, reply: DecisionReply, shown: String) async {
        let key = decision.key
        if states[key] == .sending { return }
        states[key] = .sending
        typing = nil
        let given = QueuedAnswer(boxId: boxId(), key: key, shown: shown, reply: reply)
        tried[key] = given
        do {
            let response = try await api.send(reply)
            switch ReplyOutcome.of(response, to: reply) {
            case .accepted:
                handedOff(key)
                if case .object? = response?["delivering"] {
                    accepted(given)
                    advance(from: key)
                    await load()
                    await confirmDelivery(of: given)
                } else {
                    sent.remove(boxId: given.boxId, key: key)
                    finish(key, .settled(NeedsCards.answered(decision, shown: shown)))
                    await load()
                }
            case .needsConfirm: askTap(key, words: shown)
            case .settled(let reason): finish(key, .settled(NeedsCards.settled(reason)))
            case .refused(let reason): states[key] = .failed(AnswerWords.sendFailed(reason))
            }
        } catch {
            guard HomeErrors.isUnreachable(error) else {
                states[key] = .failed(AnswerWords.sendFailed(HomeErrors.words(error)))
                return
            }
            offline = true
            queue.add(given)
            handedOff(key)
            finish(key, .waiting(AnswerWords.waits(shown)))
        }
    }

    private func accepted(_ given: QueuedAnswer) {
        serial += 1
        acceptedAt[given.key] = serial
        tried[given.key] = given
        sent.add(given)
        states[given.key] = .accepted(NeedsCards.sending(given.shown))
    }

    /// The box gave up on `given`: the card opens again, with why and the answer.
    private func gaveUp(_ given: QueuedAnswer, _ words: String) {
        sent.remove(boxId: given.boxId, key: given.key)
        tried[given.key] = given
        states[given.key] = .failed(words)
    }

    /// The same looks the notification's answer takes before it believes the box delivered it.
    private func confirmDelivery(of given: QueuedAnswer) async {
        let api = api
        let id = String(given.key.drop { $0 != ":" }.dropFirst())
        let clock = ContinuousClock()
        let delivery = await AnswerPress.delivery(id, budget: press, until: clock.now.advanced(by: press.lookUntil)) {
            try await api.needs().questions.map { ListedQuestion(id: $0.id, error: $0.error) }
        }
        guard given.boxId == boxId() else { return }
        switch delivery {
        case .failed(let failure):
            // Without its card yet, the next read finds it listed and opens it.
            if decisions.contains(where: { $0.key == given.key }) {
                gaveUp(given, AnswerWords.sendFailed(failure.reason))
                if expanded == nil { expanded = given.key }
            }
        case .delivered:
            sent.remove(boxId: given.boxId, key: given.key)
            if case .accepted = states[given.key], let decision = decisions.first(where: { $0.key == given.key }) {
                states[given.key] = .settled(NeedsCards.answered(decision, shown: given.shown))
            }
        case .unknown:
            break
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
                    finish(key, .settled(NeedsCards.settled(reason)))
                } else {
                    states[key] = .failed(AnswerWords.dismissFailed(reason))
                }
                return
            }
            handedOff(key)
            sent.remove(boxId: boxId(), key: key)
            finish(key, .settled(NeedsCards.dismissed(decision)))
            await load()
        } catch {
            states[key] = .failed(AnswerWords.dismissFailed(HomeErrors.words(error)))
        }
    }

    private func spokenAnswers() -> [(VoiceRecording, AnswerPlace)] {
        (outbox?.recordings ?? []).compactMap { recording in
            guard let place = recording.answerPlace, place.boxId == boxId() else { return nil }
            return (recording, place)
        }
    }

    /// The box, or the phone's queue, has an answer to this question (or it is dismissed): its recordings go.
    private func handedOff(_ key: String) {
        for (recording, place) in spokenAnswers() where place.key == key {
            // A file that can't be deleted keeps its row, and nothing sends it without a tap.
            _ = outbox?.discard(recording.id)
        }
    }

    /// A spoken answer that takes a tap before it is sent. Its recording stays until then.
    func askTap(_ key: String, words: String) {
        states[key] = .confirm(words: words)
        for (recording, place) in spokenAnswers() where place.key == key {
            outbox?.update(recording.id) {
                $0.words = words
                $0.needsTap = true
                $0.askTap = true
            }
        }
    }

    /// "Not yet" on the tap card: nothing was sent, and the words stay on the talk bar.
    func unconfirm(_ key: String) {
        states[key] = nil
        for (recording, place) in spokenAnswers() where place.key == key {
            outbox?.update(recording.id) { $0.askTap = nil }
        }
    }

    /// "Type instead": the question, with room to type where it takes typed words.
    func typeAnswer(_ key: String) {
        expanded = key
        typing = decisions.first { $0.key == key }?.allowOwn == true ? key : nil
    }

    private func finish(_ key: String, _ state: CardState) {
        states[key] = state
        advance(from: key)
    }

    private func advance(from key: String) {
        if expanded == key { expanded = decisions.first { isOpen($0.key) }?.key }
    }

    /// Send what waited for the box, oldest first; stops while it can't be reached.
    func flushQueue() async {
        let box = boxId()
        guard let api = connect(box) else { return }
        for queued in queue.all where queued.boxId == box {
            do {
                let response = try await api.send(queued.reply)
                // Removed by another screen's flush while this one was sending.
                guard queue.all.contains(where: { $0.boxId == box && $0.key == queued.key }) else { continue }
                queue.remove(boxId: box, key: queued.key)
                let decision = decisions.first { $0.key == queued.key }
                switch ReplyOutcome.of(response, to: queued.reply) {
                case .accepted:
                    if case .object? = response?["delivering"] {
                        accepted(queued)
                        confirming = Task { await confirmDelivery(of: queued) }
                    } else if let decision {
                        states[queued.key] = .settled(NeedsCards.answered(decision, shown: queued.shown))
                    }
                case .needsConfirm:
                    states[queued.key] = .confirm(words: queued.shown)
                case .settled(let reason):
                    if decision != nil { states[queued.key] = .settled(NeedsCards.settled(reason)) }
                    else { queueError = "Couldn’t send “\(queued.shown)”: \(AnswerWords.sentence(reason))." }
                case .refused(let reason):
                    tried[queued.key] = queued
                    if decision != nil { states[queued.key] = .failed(AnswerWords.sendFailed(reason)) }
                    else { queueError = "Couldn’t send “\(queued.shown)”: \(AnswerWords.sentence(reason))." }
                }
            } catch {
                if HomeErrors.isUnreachable(error) || error is BoxChanged { return }
                tried[queued.key] = queued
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
