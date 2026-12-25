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
    /// What the box has on one question (`agents:question-get`).
    var question: @Sendable (_ id: String) async throws -> TaskQuestionRead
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
        if error is BoxChanged { return "This phone is no longer paired with your box" }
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
    /// Sends the answers and says how they ended; this only draws what its outbox holds.
    private let sender: AnswerSender
    private let now: @MainActor () -> Date
    var leadName = "Manta"
    /// How long a project's page is on screen before the project counts as looked at (the desktop's).
    static let lookedAfter: Duration = .seconds(2)
    /// How answers given while this screen is up ended: their done rows.
    private var receipts: [String: CardState] = [:]
    /// A dismissal under way or refused.
    private var dismissals: [String: CardState] = [:]
    /// Failed answers whose line was shown on an earlier visit: this one deletes them.
    private var expiring: Set<String> = []
    private var lookedSent = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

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
    /// An answer the box refused, whose card is no longer there.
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

    init(scope: String? = nil, sender: AnswerSender, now: @escaping @MainActor () -> Date = { Date() }) {
        self.scope = scope
        self.sender = sender
        self.now = now
        sender.listen(self)
    }

    private var pairedBox: String { sender.pairedBox() ?? "" }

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
        receipts = [:]
        dismissals = dismissals.filter { if case .settled = $0.value { return false } else { return true } }
        redraw()
        order = []
        queueError = nil
        expiring = sender.told(on: scope)
        await load()
        expiring = []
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
        if let shownBox, shownBox != pairedBox { clear() }
        let box = pairedBox
        shownBox = box
        redraw()
        await sender.run()
        guard let api = sender.connect(box) else { return }
        do {
            var needs: NeedsYouRead
            let everything: NeedsYouRead
            if let scope {
                async let project = api.project(scope)
                async let waiting = api.needs()
                let read = try await project
                everything = try await waiting
                needs = everything.ofProject(scope)
                // Switched while reading: this is not the new box's screen.
                guard box == pairedBox else { return }
                if !lookedSent { earlier = read.earlier }
                self.project = read
            } else {
                async let home = api.home()
                async let waiting = api.needs()
                async let made = api.ready(nil)
                let read = try await home
                everything = try await waiting
                needs = everything
                let artifacts = try await made
                guard box == pairedBox else { return }
                ready = artifacts
                if order.isEmpty { order = HomeWords.order(read.projects) }
                self.home = read
            }
            show(needs, of: everything)
            loadedAt = now()
            offline = false
            error = nil
        } catch {
            // Leaving the screen cancels the read; that says nothing about the box.
            if Task.isCancelled || error is BoxChanged { return }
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
        receipts = [:]
        dismissals = [:]
        order = []
        expanded = nil
        loadedAt = nil
        offline = false
        error = nil
        queueError = nil
        earlier = nil
        typing = nil
        lookedSent = false
    }

    /// The visit to a project's page, recorded once.
    func markLooked() async {
        guard let scope, project != nil, !lookedSent, let api = shownBox.flatMap(sender.connect) else { return }
        lookedSent = true
        // Bookkeeping, not the person's action: the next visit simply records again.
        do {
            try await api.looked(scope, now().timeIntervalSince1970 * 1000)
        } catch {
            NSLog("[home] work:looked failed: %@", String(describing: error))
        }
    }

    /// The cards: what was submitted says what its card shows.
    private func redraw() {
        var next = receipts
        if let box = shownBox {
            for (recording, place, answer) in sender.answers(of: box) {
                switch answer.stage {
                case .waiting:
                    next[place.key] = sender.sending.contains(recording.id)
                        ? .accepted(NeedsCards.sending(answer.shown)) : .waiting(AnswerWords.waits(answer.shown))
                case .taken: next[place.key] = .accepted(NeedsCards.sending(answer.shown))
                case .confirm: next[place.key] = .confirm(words: answer.shown)
                case .failed(let why): next[place.key] = .failed(AnswerWords.sendFailed(why))
                }
            }
        }
        next.merge(dismissals) { _, dismissal in dismissal }
        if next != states { states = next }
    }

    /// `needs` is this screen's part of `everything`.
    private func show(_ needs: NeedsYouRead, of everything: NeedsYouRead) {
        let time = now().timeIntervalSince1970 * 1000
        let cards = NeedsCards.cards(needs, now: time, leadName: leadName)
        let asked = Set(NeedsCards.cards(everything, now: time, leadName: leadName).decisions.map(\.key))
        // Answers whose question is gone have no card to say anything on.
        var lines: [String] = []
        for (recording, place, answer) in sender.answers(of: shownBox ?? "") where !asked.contains(place.key) {
            guard scope == nil || scope == place.project else { continue }
            switch answer.stage {
            // Nothing to tap: the words go back to the talk bar.
            case .confirm: sender.unconfirm(boxId: place.boxId, key: place.key)
            case .failed(let why):
                if expiring.contains(recording.id) {
                    sender.remove(recording.id)
                } else {
                    lines.append("Couldn’t send “\(answer.shown)”: \(AnswerWords.sentence(why)).")
                    sender.told(recording.id, on: scope)
                }
            case .waiting, .taken: break
            }
        }
        queueError = lines.isEmpty ? nil : lines.joined(separator: "\n")
        redraw()
        // A card just answered stays as its done row until the screen is left.
        let present = Set(cards.decisions.map(\.key))
        let kept = decisions.filter { d in
            !present.contains(d.key) && states[d.key]?.isDone == true
        }
        decisions = (cards.decisions + kept).sorted { $0.at < $1.at }
        others = cards.others
        if expanded.map({ !canOpen($0) }) ?? true { expanded = nextOpen() }
    }

    /// Listed with something left to press: a done row kept until the screen is left is not.
    func canOpen(_ key: String) -> Bool {
        guard decisions.contains(where: { $0.key == key }) else { return false }
        return states[key]?.isDone != true
    }

    /// A card that failed comes first: only the open card says why.
    private func nextOpen() -> String? {
        let open = decisions.filter { canOpen($0.key) }
        return (open.first { if case .failed = states[$0.key] { return true } else { return false } } ?? open.first)?.key
    }

    func open(_ key: String) {
        expanded = key
    }

    /// The answer of a card that failed, to send again.
    func kept(_ key: String) -> OutgoingAnswer? {
        guard let box = shownBox, let answer = sender.answer(boxId: box, key: key)?.answer,
              case .failed = answer.stage else { return nil }
        return answer
    }

    /// `shown` is what the done row quotes; `take` is the recording it was spoken in.
    func answer(_ decision: Decision, reply: DecisionReply, shown: String, take: String? = nil) async {
        let key = decision.key
        // For the box the card was read from, not the one paired now.
        guard let box = shownBox, states[key] != .sending else { return }
        if let under = sender.answer(boxId: box, key: key), sender.sending.contains(under.id) { return }
        typing = nil
        receipts[key] = nil
        dismissals[key] = nil
        let id = sender.keep(AnswerPlace(boxId: box, project: decision.project, key: key),
                             reply: reply, shown: shown, take: take)
        advance(from: key)
        switch await sender.process(id) {
        case .unreachable:
            offline = true
        case .skipped, .done:
            if case .failed? = sender.outbox.recording(id)?.answer?.stage {
                expanded = key
            } else {
                await load()
                await sender.look(id)
            }
        }
    }

    /// A spoken answer that takes a tap before it is sent.
    func holdForTap(_ decision: Decision, reply: DecisionReply, words: String, take: String? = nil) {
        guard let box = shownBox else { return }
        dismissals[decision.key] = nil
        sender.keep(AnswerPlace(boxId: box, project: decision.project, key: decision.key),
                    reply: reply, shown: words, take: take, stage: .confirm)
    }

    /// "Not yet" on the tap card: nothing was sent, and the words stay on the talk bar.
    func unconfirm(_ key: String) {
        guard let box = shownBox else { return }
        sender.unconfirm(boxId: box, key: key)
    }

    func dismiss(_ decision: Decision) async {
        let key = decision.key
        guard let box = shownBox, states[key] != .sending else { return }
        dismissals[key] = .sending
        redraw()
        do {
            guard let api = sender.connect(box) else { throw BoxChanged() }
            let reply = try await api.dismiss(decision)
            if reply?["ok"] == .bool(false) {
                var reason = "Your box refused it"
                if case .string(let text)? = reply?["error"] { reason = text }
                if reply?["code"] == .string("STALE") {
                    closed(key, on: box, .settled(NeedsCards.settled(reason)))
                } else {
                    dismissals[key] = .failed(AnswerWords.dismissFailed(reason))
                    redraw()
                }
                return
            }
            closed(key, on: box, .settled(NeedsCards.dismissed(decision)))
            await load()
        } catch {
            dismissals[key] = .failed(AnswerWords.dismissFailed(HomeErrors.words(error)))
            redraw()
        }
    }

    /// The box agreed the question is closed: what was kept for it goes.
    private func closed(_ key: String, on box: String, _ state: CardState) {
        dismissals[key] = nil
        receipts[key] = state
        sender.finish(boxId: box, key: key)
        advance(from: key)
    }

    /// "Type instead": the question, with room to type where it takes typed words.
    func typeAnswer(_ key: String) {
        expanded = key
        typing = decisions.first { $0.key == key }?.allowOwn == true ? key : nil
    }

    private func advance(from key: String) {
        if expanded == key { expanded = nextOpen() }
    }
}

extension HomeModel: AnswerListener {
    func answersChanged() {
        redraw()
    }

    func answerEnded(_ place: AnswerPlace, shown: String, _ end: AnswerEnd) -> Bool {
        guard place.boxId == shownBox, let decision = decisions.first(where: { $0.key == place.key }) else { return false }
        switch end {
        case .delivered: receipts[place.key] = .settled(NeedsCards.answered(decision, shown: shown))
        case .closed(let why): receipts[place.key] = .settled(NeedsCards.settled(why))
        case .forgotten:
            receipts[place.key] = nil
            decisions.removeAll { $0.key == place.key }
            if expanded == place.key { expanded = nextOpen() }
        }
        return true
    }
}

#if canImport(Combine)
extension HomeModel: ObservableObject {}
#endif
