import Combine
import SwiftUI

/// What a side chat keeps while the app runs, per box and ask: unsent text, attachments, kept voice takes, and the
/// workspace its files go to.
@MainActor
final class LineDraft {
    let composer = ComposerTextController()
    let uploadFolder = AskedOnce()

    private static let all = PerAsk<LineDraft>()

    static func of(box: String, ask: String) -> LineDraft {
        all.value(box: box, ask: ask) { LineDraft() }
    }
}

/// What `ChatScreen` shows of a side chat.
struct ChatLine {
    var ask: String
    var project: String
    var title: String
    /// nil: no state mark (side chats are off, or the line left the list).
    var state: AskState?
    var dropped = false
    var hasQuestion = false
    var cwd: String
    /// The line this one was merged into.
    var survivor: String? = nil
    /// What the screen has to say about the line, in the error style.
    var problem: String?
    var draft: LineDraft

    @MainActor
    var composerLine: ComposerLine {
        let project = project
        let draft = draft
        return ComposerLine(
            ask: ask,
            to: title,
            placeholder: AskWords.placeholder(state ?? .waiting, hasQuestion: hasQuestion),
            uploadFolder: {
                try await draft.uploadFolder.value {
                    try await MantaAPIClient.live().openProjectChat(project).tmuxSession
                }
            })
    }
}

/// The line's whole title and its state, above the conversation.
struct LineHeader: View {
    let line: ChatLine
    let tokens: Tokens

    private func color(_ state: AskState) -> Color {
        if line.dropped { return tokens.tx2 }
        switch AskWords.mark(state) {
        case .you, .run: return tokens.accentTx
        case .bad: return tokens.danger
        case .ok: return tokens.ok
        case .idle: return state == .earlier ? tokens.ok : tokens.tx2
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Text(line.title)
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx1)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if let state = line.state {
                Text(AskWords.stateWords(state, dropped: line.dropped))
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(color(state))
                    .padding(.horizontal, Metrics.spacing.sp2)
                    .padding(.vertical, 2)
                    .background(tokens.fill, in: Capsule())
            }
            if let problem = line.problem {
                Text(problem)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.top, Metrics.spacing.sp1)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The screen before there is a conversation to show.
struct LineUnavailable: View {
    let text: String
    /// nil: trying again would change nothing.
    var retry: (@MainActor () -> Void)? = nil
    let tokens: Tokens

    var body: some View {
        VStack(spacing: Metrics.spacing.sp3) {
            Text(text)
                .font(.manta(size: Metrics.type.body))
                .foregroundColor(tokens.tx1)
                .multilineTextAlignment(.center)
            if let retry {
                Button("Try again", action: retry)
            }
        }
        .padding(Metrics.spacing.sp4)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(tokens.canvas.ignoresSafeArea())
    }
}

/// One side chat, opened by its ask id.
struct LineScreen: View {
    let project: String
    let ask: String
    let eventStore: MantaEventStore
    @Binding var path: NavigationPath
    let actions: HomeActions

    /// The project page's own store when that page is under this screen: the same visit.
    @StateObject private var store: AsksStore
    @EnvironmentObject private var sessionStore: SessionListStore
    @EnvironmentObject private var navigator: MantaNavigator
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    @State private var hold = LineHold()
    /// A list read has finished since the screen opened.
    @State private var read = false
    @State private var front = false
    /// The line this one was merged into.
    @State private var survivor: AskPlace?
    @State private var gone = false
    @State private var lookupError: String?
    /// The project's main conversation, for something done on the spot.
    @State private var main: TalkConversation?
    @State private var mainError: String?
    @State private var jumped = false
    @State private var depth = 0

    init(project: String, ask: String, eventStore: MantaEventStore, path: Binding<NavigationPath>, actions: HomeActions) {
        self.project = project
        self.ask = ask
        self.eventStore = eventStore
        self._path = path
        self.actions = actions
        _store = StateObject(wrappedValue: AsksStore.live(project: project, eventStore: eventStore))
    }

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    private var shown: AskLine? { LineRules.shown(store.lines, ask: ask, survivor: survivor?.ask) }

    var body: some View {
        content
            .navigationBarTitleDisplayMode(.inline)
            .task { await load() }
            .onChange(of: store.list, initial: true) { _, _ in
                if let shown { hold.follow(shown) }
            }
            // Gone from the list: merged into another line, or nowhere.
            .task(id: missingSince) { await findSurvivor() }
            .onAppear {
                front = true
                if depth == 0 { depth = path.count }
            }
            .onDisappear {
                front = false
                // Popped, not covered: only finished attachments stay with the draft.
                if path.count < depth { draft.composer.attachments.removeAll { $0.isUploading } }
            }
            // Not tied to the screen: leaving it must not cancel the call.
            .onChange(of: seenKey) { _, key in
                guard key.ready, let id = key.id else { return }
                Task { await store.seen(id) }
            }
    }

    @ViewBuilder
    private var content: some View {
        switch LineRules.opening(held: hold.target, read: read, offline: store.offline, error: store.error) {
        case .loading:
            ProgressView().accessibilityLabel("Loading")
        case .offline:
            LineUnavailable(text: "Can’t reach your box.", retry: retry, tokens: tokens)
        case .failed(let error):
            LineUnavailable(text: error, retry: retry, tokens: tokens)
        case .missing:
            LineUnavailable(text: "This side chat isn’t in the list any more.", tokens: tokens)
        case .chat(let target):
            chat(target)
        case .mainChat(let sessionId, let messageId):
            mainChat(sessionId: sessionId, messageId: messageId)
        }
    }

    private func chat(_ target: AskTarget) -> some View {
        let title = shown?.title ?? survivor?.title ?? hold.title
        let note = gone ? "This side chat isn’t in the list any more." : nil
        return ChatScreen(
            sessionId: target.sessionId,
            title: title,
            projectName: project,
            eventStore: eventStore,
            path: $path,
            seed: nil,
            line: ChatLine(
                ask: ask,
                project: project,
                title: title,
                state: store.content == nil ? nil : shown?.state,
                dropped: shown?.dropped ?? false,
                hasQuestion: shown?.question.map { $0.held != true } ?? false,
                cwd: target.cwd,
                survivor: survivor?.ask,
                problem: note ?? lookupError ?? store.seenError,
                draft: draft))
    }

    private var draft: LineDraft {
        LineDraft.of(box: KeychainCredentialStore.shared.boxId ?? "", ask: ask)
    }

    // MARK: - Done on the spot

    @ViewBuilder
    private func mainChat(sessionId: String, messageId: String) -> some View {
        if let main {
            ChatScreen(
                sessionId: main.sessionId,
                title: sessionStore.window(forSessionID: main.sessionId)?.window.name ?? project,
                projectName: main.tmuxSession,
                eventStore: eventStore,
                path: $path,
                seed: nil,
                isProjectConversation: true)
                .overlay(alignment: .top) {
                    if let error = store.seenError {
                        Text(error)
                            .font(.manta(size: Metrics.type.small))
                            .foregroundColor(tokens.danger)
                    }
                }
                .onAppear {
                    guard !jumped else { return }
                    jumped = true
                    // After the chat has said it is on screen, so that it takes the jump itself.
                    Task { @MainActor in
                        navigator.open(.message(sessionID: sessionId, messageID: messageId, partID: nil))
                    }
                }
        } else if let mainError {
            LineUnavailable(text: mainError, retry: { self.mainError = nil }, tokens: tokens)
        } else {
            ProgressView()
                .accessibilityLabel("Loading")
                .task { await openMain() }
        }
    }

    private func openMain() async {
        do {
            let found = try await TalkConversations.open(TalkTarget(slug: project), api: .live())
            await sessionStore.refresh()
            main = found
        } catch {
            if Task.isCancelled { return }
            mainError = "Couldn’t open the conversation: \(HomeErrors.words(error))"
        }
    }

    // MARK: - Reading

    private func load() async {
        await store.load()
        read = true
    }

    private func retry() {
        read = false
        Task { await load() }
    }

    /// Changes with every read while the line is missing from a list that was read.
    private var missingSince: Date? {
        guard read, !store.offline, store.error == nil, hold.target != nil, store.content != nil,
              !store.lines.contains(where: { $0.id == ask }) else { return nil }
        return store.readAt
    }

    private func findSurvivor() async {
        guard missingSince != nil, let session = hold.target?.sessionId else {
            // Back in the list. (A failed read says nothing either way.)
            if store.lines.contains(where: { $0.id == ask }) {
                gone = false
                lookupError = nil
            }
            return
        }
        do {
            let found = try await AsksAPI.live().find(.session(session))
            survivor = found
            gone = found == nil
            lookupError = nil
            if let shown { hold.follow(shown) }
        } catch {
            if Task.isCancelled { return }
            lookupError = "Couldn’t check this side chat: \(HomeErrors.words(error))"
        }
    }

    private struct SeenKey: Equatable {
        var id: String?
        var state: AskState?
        var ready: Bool
    }

    private var seenKey: SeenKey {
        SeenKey(id: shown?.id, state: shown?.state, ready: read && front && scenePhase == .active)
    }
}

// ===========================================================================
// The questions waiting in a conversation, at its end: a side chat's own, or in
// a project's main chat those of its side chats. Home's cards over Home's read
// and answer path, so one stored question has one state.
// ===========================================================================

/// The model behind one conversation's cards, made with the first card named: until then, and so with side chats
/// off or on an older box, nothing is read for it and nothing is drawn.
@MainActor
final class ConversationCards: ObservableObject {
    @Published private(set) var model: HomeModel?
    /// The screen draws from this object: what changes in the model changes it.
    private var forwarding: AnyCancellable?

    func show(_ ids: Set<String>, project: String) async {
        if let model {
            model.showCards(ids)
            await model.load()
        } else if !ids.isEmpty {
            let made = HomeModel.live(scope: project)
            made.showCards(ids)
            forwarding = made.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
            model = made
            await made.appeared()
        }
    }
}

struct ConversationCardList: View {
    @ObservedObject var model: HomeModel
    let tokens: Tokens

    var body: some View {
        VStack(spacing: Metrics.spacing.sp2) {
            // A conversation has no rows that open another screen, and its text box is below: neither press is
            // ever offered.
            HomeNeedsSection(model: model, tokens: tokens, projectName: { _ in nil },
                             onSayElse: { _ in }, onOpen: { _ in })
        }
        .padding(.horizontal, Metrics.spacing.sp3)
    }
}

/// Says which cards are this conversation's, from the project's list of side chats.
private struct ConversationCardSource: View {
    let project: String
    /// nil: the project's main conversation.
    let line: ChatLine?
    let eventStore: MantaEventStore
    let cards: ConversationCards

    /// It makes no call to an older box.
    @StateObject private var asks: AsksStore

    init(project: String, line: ChatLine?, eventStore: MantaEventStore, cards: ConversationCards) {
        self.project = project
        self.line = line
        self.eventStore = eventStore
        self.cards = cards
        _asks = StateObject(wrappedValue: AsksStore.live(project: project, eventStore: eventStore))
    }

    private var ids: Set<String> {
        guard let line else { return AskPage.mainCards(asks.lines) }
        return LineRules.shown(asks.lines, ask: line.ask, survivor: line.survivor).map(AskPage.lineCards) ?? []
    }

    var body: some View {
        Color.clear
            .task { await asks.load() }
            .task(id: ids) { await cards.show(ids, project: project) }
            .modifier(WorkRefresh(eventStore: eventStore) { await cards.model?.load() })
    }
}

extension View {
    /// `project`: nil where the conversation is no side chat and no project's main one.
    func conversationCards(_ cards: ConversationCards, project: String?, line: ChatLine?,
                           eventStore: MantaEventStore) -> some View {
        background {
            if let project {
                ConversationCardSource(project: project, line: line, eventStore: eventStore, cards: cards)
                    .id(project)
            }
        }
    }
}
