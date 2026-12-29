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
        if let failed = error as? BoxFailed { return failed.message }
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
    /// The records the line on screen is about, and those a visible line has been about.
    private var lineIds: Set<String> = []
    private var seenIds: Set<String> = []
    private var lineVisible = false
    /// Done rows on screen now.
    private var visibleRows: Set<String> = []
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
    /// Questions whose line is listed on the page: no card for them.
    @Published private(set) var lineQuestions: Set<String> = []
    /// Set in a conversation: the only cards it draws. nil: Home or a project's page.
    @Published private(set) var conversationCards: Set<String>?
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
    private(set) var lineQuestions: Set<String> = []
    private(set) var conversationCards: Set<String>?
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

    /// The cards this screen draws. `decisions` keeps the hidden ones: what was said for them is still theirs.
    var shownDecisions: [Decision] {
        if let conversationCards { return decisions.filter { AskPage.isLineQuestion($0, conversationCards) } }
        return decisions.filter { !AskPage.isLineQuestion($0, lineQuestions) }
    }

    /// The questions among them.
    var shownQuestionIDs: Set<String> {
        Set(shownDecisions.compactMap { decision -> String? in
            guard case .question(let question) = decision.source else { return nil }
            return question.id
        })
    }

    /// The rows that aren't cards: a conversation has none.
    var shownOthers: [OtherNeed] { conversationCards == nil ? others : [] }

    /// Is there anything in the "Needs you" part, waiting or just answered.
    var hasNeeds: Bool { !shownDecisions.isEmpty || !shownOthers.isEmpty || queueError != nil }

    /// Every decision on screen is delivered or dismissed: the heading says so.
    var allAnswered: Bool {
        others.isEmpty && !shownDecisions.isEmpty && shownDecisions.allSatisfy {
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
        // The line stays until a read says otherwise: one that was never seen must not look told.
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
                earlier = lookedSent ? read.earlierDuringVisit(opened: earlier)
                    : read.earlierForVisit(now: now().timeIntervalSince1970 * 1000)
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
        lineQuestions = []
        loadedAt = nil
        offline = false
        error = nil
        queueError = nil
        earlier = nil
        typing = nil
        lookedSent = false
        lineIds = []
        seenIds = []
        lineVisible = false
    }

    /// The "Couldn’t send" line came on screen, or left it. Only a line that was on screen counts as told.
    func lineShown() {
        lineVisible = true
        seenIds.formUnion(lineIds)
    }

    func lineHidden() {
        lineVisible = false
        for id in seenIds { sender.told(id, on: scope) }
        seenIds = []
    }

    func rowShown(_ key: String) {
        visibleRows.insert(key)
    }

    /// A closed question's reason has been on screen: what was kept for it goes.
    func rowHidden(_ decision: Decision) {
        let key = decision.key
        guard visibleRows.remove(key) != nil,
              case .closed(let why)? = sender.answer(boxId: decision.box, key: key)?.answer?.stage else { return }
        receipts[key] = .settled(NeedsCards.settled(why))
        sender.finish(boxId: decision.box, key: key)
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
                case .closed(let why): next[place.key] = .settled(NeedsCards.settled(why))
                }
            }
        }
        next.merge(dismissals) { _, dismissal in dismissal }
        if next != states { states = next }
        restore()
    }

    /// An answer the box still has, or hasn't had yet, keeps its row when its list lacks the question, also
    /// before anything has been read.
    private func restore() {
        guard let box = shownBox, box == pairedBox else { return }
        let cards = sender.answers(of: box).compactMap { _, place, answer -> Decision? in
            guard scope == nil || scope == place.project,
                  !decisions.contains(where: { $0.key == place.key }) else { return nil }
            switch answer.stage {
            case .waiting, .taken: return answer.card
            case .confirm, .failed, .closed: return nil
            }
        }
        if !cards.isEmpty { decisions = (decisions + cards).sorted { $0.at < $1.at } }
    }

    /// `needs` is this screen's part of `everything`.
    private func show(_ needs: NeedsYouRead, of everything: NeedsYouRead) {
        let time = now().timeIntervalSince1970 * 1000
        let cards = NeedsCards.cards(needs, now: time, leadName: leadName)
        let asked = Set(NeedsCards.cards(everything, now: time, leadName: leadName).decisions.map(\.key))
        // Nothing to tap: the words go back to the talk bar.
        for (_, place, answer) in sender.answers(of: shownBox ?? "")
        where answer.stage == .confirm && !asked.contains(place.key) && (scope == nil || scope == place.project) {
            sender.unconfirm(boxId: place.boxId, key: place.key)
        }
        redraw()
        // A card just answered stays as its done row until the screen is left.
        let listed = cards.decisions.map { card -> Decision in
            var card = card
            card.box = shownBox ?? ""
            return card
        }
        let present = Set(listed.map(\.key))
        let kept = decisions.filter { d in
            !present.contains(d.key) && states[d.key]?.isDone == true
        }
        decisions = (listed + kept).sorted { $0.at < $1.at }
        others = cards.others
        sayLines(asked: asked)
        if expanded.map({ !canOpen($0) }) ?? true { expanded = nextOpen() }
    }

    /// Answers whose question is gone have no card to say why on: a line says it.
    private func sayLines(asked: Set<String>) {
        var lines: [String] = []
        var said: Set<String> = []
        for (recording, place, answer) in sender.answers(of: shownBox ?? "") where !asked.contains(place.key) {
            guard scope == nil || scope == place.project else { continue }
            // A conversation says nothing about another's question.
            if let conversationCards {
                guard case .question(let id)? = AskLookup.of(decisionKey: place.key),
                      conversationCards.contains(id) else { continue }
            }
            let why: String
            switch answer.stage {
            case .failed(let reason): why = reason
            // Its row, when there is one, says it.
            case .closed(let reason) where !decisions.contains(where: { $0.key == place.key }): why = reason
            case .closed, .confirm, .waiting, .taken: continue
            }
            if expiring.contains(recording.id) {
                sender.finish(boxId: place.boxId, key: place.key)
            } else {
                lines.append("Couldn’t send “\(answer.shown)”: \(AnswerWords.sentence(why)).")
                said.insert(recording.id)
            }
        }
        lineIds = said
        if lineVisible { seenIds.formUnion(said) }
        queueError = lines.isEmpty ? nil : lines.joined(separator: "\n")
    }

    /// Listed with something left to press: a done row kept until the screen is left is not.
    func canOpen(_ key: String) -> Bool {
        guard shownDecisions.contains(where: { $0.key == key }) else { return false }
        return states[key]?.isDone != true
    }

    /// A card that failed comes first: only the open card says why.
    private func nextOpen() -> String? {
        let open = shownDecisions.filter { canOpen($0.key) }
        return (open.first { if case .failed = states[$0.key] { return true } else { return false } } ?? open.first)?.key
    }

    func open(_ key: String) {
        expanded = key
    }

    /// The questions of the page's lines; nil: the page has no list, and every card is back. One stays hidden
    /// for the visit, so a question answered in its line doesn't come back as a done card.
    func hideLineQuestions(_ ids: Set<String>?) {
        let next = ids.map { lineQuestions.union($0) } ?? []
        guard next != lineQuestions else { return }
        lineQuestions = next
        if expanded.map({ !canOpen($0) }) ?? true { expanded = nextOpen() }
    }

    /// A conversation's cards. One stays for the visit, so that answered here it keeps its done row after the
    /// list stops naming it.
    func showCards(_ ids: Set<String>) {
        let next = ids.union(conversationCards ?? [])
        guard next != conversationCards else { return }
        conversationCards = next
        if expanded.map({ !canOpen($0) }) ?? true { expanded = nextOpen() }
    }

    /// The answer of a card that failed, to send again.
    func kept(_ key: String) -> OutgoingAnswer? {
        guard let box = shownBox, let answer = sender.answer(boxId: box, key: key)?.answer,
              case .failed = answer.stage else { return nil }
        return answer
    }

    /// The card a spoken take answers: one read from the box the take was recorded for.
    func decision(for place: AnswerPlace) -> Decision? {
        decisions.first { $0.key == place.key && $0.box == place.boxId }
    }

    /// `shown` is what the done row quotes; `take` is the recording it was spoken in.
    func answer(_ decision: Decision, reply: DecisionReply, shown: String, take: String? = nil) async {
        let key = decision.key
        // The card's box, whatever is paired or on screen by now.
        let box = decision.box
        guard !box.isEmpty, box != shownBox || states[key] != .sending,
              let id = sender.keep(AnswerPlace(boxId: box, project: decision.project, key: key),
                                   reply: reply, shown: shown, take: take, card: decision) else { return }
        if box == shownBox {
            typing = nil
            receipts[key] = nil
            dismissals[key] = nil
            redraw()
            advance(from: key)
        }
        switch await sender.process(id) {
        case .unreachable:
            offline = true
        case .skipped, .done:
            if case .failed? = sender.outbox.recording(id)?.answer?.stage, box == shownBox {
                expanded = key
            } else {
                await load()
                await sender.look(id)
            }
        }
    }

    /// A spoken answer that takes a tap before it is sent.
    func holdForTap(_ decision: Decision, reply: DecisionReply, words: String, take: String? = nil) {
        guard !decision.box.isEmpty,
              sender.keep(AnswerPlace(boxId: decision.box, project: decision.project, key: decision.key),
                          reply: reply, shown: words, take: take, stage: .confirm, card: decision) != nil
        else { return }
        dismissals[decision.key] = nil
        redraw()
    }

    /// "Not yet" on the tap card: nothing was sent, and the words stay on the talk bar.
    func unconfirm(_ decision: Decision) {
        sender.unconfirm(boxId: decision.box, key: decision.key)
    }

    func dismiss(_ decision: Decision) async {
        let key = decision.key
        let box = decision.box
        // A card of a box no longer shown has no row here; an answer under way is not to be undone.
        guard box == shownBox, states[key] != .sending, !sender.isUnderWay(boxId: box, key: key) else { return }
        dismissals[key] = .sending
        redraw()
        do {
            guard let api = sender.connect(box) else { throw BoxChanged() }
            switch DismissOutcome.of(try await api.dismiss(decision), decision) {
            case .dismissed:
                closed(key, on: box, .settled(NeedsCards.dismissed(decision)))
                await load()
            case .closed(let reason):
                if sender.close(boxId: box, key: key, why: reason) {
                    guard box == shownBox else { return }
                    dismissals[key] = nil
                    redraw()
                    advance(from: key)
                } else {
                    closed(key, on: box, .settled(NeedsCards.settled(reason)))
                }
            case .refused(let reason):
                guard box == shownBox else { return }
                dismissals[key] = .failed(AnswerWords.dismissFailed(reason))
                redraw()
            case nil:
                guard box == shownBox else { return }
                dismissals[key] = .failed(AnswerWords.dismissFailed("Your box gave no clear reply"))
                redraw()
            }
        } catch {
            guard box == shownBox else { return }
            dismissals[key] = .failed(AnswerWords.dismissFailed(HomeErrors.words(error)))
            redraw()
        }
    }

    /// The box agreed the question is closed: what was kept for it goes.
    private func closed(_ key: String, on box: String, _ state: CardState) {
        // (another box may be on screen by now, with a card of the same key)
        guard box == shownBox else { return sender.finish(boxId: box, key: key) }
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

    func answerEnded(_ place: AnswerPlace, shown: String, _ end: AnswerEnd) {
        guard place.boxId == shownBox, let decision = decisions.first(where: { $0.key == place.key }) else { return }
        switch end {
        case .delivered: receipts[place.key] = .settled(NeedsCards.answered(decision, shown: shown))
        case .closed(let why): receipts[place.key] = .settled(NeedsCards.settled(why))
        case .forgotten:
            receipts[place.key] = nil
            decisions.removeAll { $0.key == place.key }
            if expanded == place.key { expanded = nextOpen() }
        }
    }
}

#if canImport(Combine)
extension HomeModel: ObservableObject {}
#endif
