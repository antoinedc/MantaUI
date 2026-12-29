import SwiftUI

// ===========================================================================
// A project's page (status, questions, now, earlier, or its list of lines, and
// its bottom toolbar) and the Artifacts list, one project's or every project's.
// ===========================================================================

struct ProjectPageScreen: View {
    let slug: String
    let name: String
    let eventStore: MantaEventStore
    let actions: HomeActions

    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var model: HomeModel
    @State private var cardVoice: Decision?
    @StateObject private var sheets = ProjectSheets()
    @AccessibilityFocusState private var focus: String?
    @State private var opening = false
    @State private var error: String?
    /// Held as long as the page is in the navigation stack: that is the visit.
    @StateObject private var asks: AsksStore
    @State private var doneOnScreen: Set<String> = []
    @State private var inFront = false
    @Environment(\.scenePhase) private var scenePhase

    init(slug: String, name: String, eventStore: MantaEventStore, actions: HomeActions) {
        self.slug = slug
        self.name = name
        self.eventStore = eventStore
        self.actions = actions
        _model = StateObject(wrappedValue: HomeModel.live(scope: slug))
        _asks = StateObject(wrappedValue: AsksStore.live(project: slug, eventStore: eventStore))
    }

    private var tokens: Tokens { Tokens.scheme(colorScheme) }
    private var target: TalkTarget { TalkTarget(slug: slug) }

    private var seenNow: Set<String> {
        AskPage.seenNow(onScreen: doneOnScreen, inFront: inFront && sheets.sheet == nil, active: scenePhase == .active)
    }

    var body: some View {
        page
            .task { await asks.load() }
            .onChange(of: asks.list, initial: true) { _, _ in
                model.hideLineQuestions(asks.showsList ? AskPage.questions(asks.lines) : nil)
            }
            .onAppear { inFront = true }
            .onDisappear { inFront = false }
            .onChange(of: seenNow) { _, ids in
                // The store sends each once, and keeps why one wasn't taken.
                for id in ids { Task { await asks.seen(id) } }
            }
    }

    private var page: some View {
        ScrollView {
            VStack(spacing: Metrics.spacing.sp3) {
                Text(name)
                    .font(.manta(size: Metrics.type.display, weight: .semibold))
                    .foregroundColor(tokens.tx1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                HomeBanner(model: model, tokens: tokens)
                if model.isLoading
                    || AskPage.isReading(answered: asks.answered, offline: asks.offline, error: asks.error) {
                    ProgressView().accessibilityLabel("Loading").padding(Metrics.spacing.sp8)
                } else if asks.showsList {
                    list
                } else {
                    content
                }
                // What `HomeBanner` doesn't already say.
                if asks.offline && !model.offline { failure("Can’t reach your box.") }
                if let why = asks.error, why != model.error { failure(why) }
                if let why = asks.seenError { failure(why) }
                if let error { failure(error) }
            }
            .padding(.horizontal, Metrics.spacing.sp4)
            .padding(.bottom, Metrics.spacing.sp4)
        }
        .background(tokens.canvas)
        .refreshable {
            await asks.load()
            await model.load()
        }
        .safeAreaInset(edge: .bottom) {
            TalkDock(target: target, cardVoice: $cardVoice, model: model,
                     showsBar: false, onOpenConversation: actions.openConversation)
        }
        .toolbar { sections }
        .modifier(ProjectSheetPresentation(slug: slug, sheets: sheets, model: model, eventStore: eventStore,
                                           actions: actions, onClose: { focus = $0 }))
        .modifier(WorkRefresh(eventStore: eventStore) { await model.load() })
        .task { await model.appeared() }
        // Looked at: once the page has had something on screen for a moment (the desktop's rule and call).
        .task(id: model.project != nil) {
            guard model.project != nil else { return }
            do { try await Task.sleep(for: HomeModel.lookedAfter) } catch { return }
            await model.markLooked()
        }
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder
    private var content: some View {
        if let project = model.project {
            if !model.offline {
                Text(WorkWords.statusSentence(project.facts))
                    .font(.manta(size: Metrics.type.body))
                    .foregroundColor(tokens.tx2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        needs
        nowSection(model.project?.now ?? [])
        if let project = model.project {
            ProjectWorkLines(project: project, earlier: model.earlier, sheets: sheets,
                             focus: $focus, tokens: tokens)
        }
    }

    private var needs: some View {
        HomeNeedsSection(model: model, tokens: tokens, projectName: { _ in name },
                         onSayElse: { cardVoice = $0 }, onOpen: open)
    }

    /// Where side chats are on: the lines, then the running work that belongs to none.
    @ViewBuilder
    private var list: some View {
        AskListView(groups: asks.groups, tokens: tokens,
                    cardsTitled: model.hasNeeds && !model.allAnswered,
                    onOpen: { actions.open(.line(project: slug, ask: $0.id)) },
                    onDoneVisible: { id, visible in
                        if visible { doneOnScreen.insert(id) } else { doneOnScreen.remove(id) }
                    }) { needs }
        nowSection(AskPage.untied(model.project?.now ?? [], lines: asks.lines))
    }

    private func failure(_ words: String) -> some View {
        Text(words)
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(tokens.danger)
    }

    @ViewBuilder
    private func nowSection(_ now: [WorkNowRow]) -> some View {
        if !now.isEmpty {
            HomeSectionTitle(text: "Now", tokens: tokens)
            HomeCard(tokens: tokens) {
                ForEach(Array(now.enumerated()), id: \.element.id) { index, row in
                    if index > 0 { Divider() }
                    nowRow(row)
                }
            }
        }
    }

    @ViewBuilder
    private func nowRow(_ row: WorkNowRow) -> some View {
        let minutes = WorkWords.durationText(Date().timeIntervalSince1970 * 1000 - row.startedAt)
        // A task being recovered says so in the box's words.
        let subtitle = row.recovery?.text
            ?? [row.agentName ?? row.agent, minutes].compactMap { $0 }.joined(separator: " · ")
        let line = HomeRow(title: row.title, subtitle: subtitle, tokens: tokens) {
            HomeStatusLogo(status: row.recovery == nil ? "on-track" : "blocked", tokens: tokens)
        } trailing: {
            if row.itemId != nil { HomeChevron(tokens: tokens) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(row.title), \(row.recovery == nil ? "Running" : "Waiting"), \(subtitle)")
        if let item = row.itemId {
            Button {
                sheets.open(OpenTask(item: item, title: TaskWords.heading(row.number, row.title)), from: row.id)
            } label: { line }
                .buttonStyle(.plain)
                .accessibilityFocused($focus, equals: row.id)
        } else {
            line
        }
    }

    @ToolbarContentBuilder
    private var sections: some ToolbarContent {
        ToolbarItemGroup(placement: .bottomBar) {
            Button { actions.openConversation(target) } label: {
                Label("Conversation", systemImage: "bubble.left.and.bubble.right")
            }
            .disabled(model.offline)
            Button { actions.open(.artifacts(slug: slug)) } label: {
                Label("Artifacts", systemImage: "shippingbox")
            }
            .disabled(model.offline)
            Button { openSessions() } label: {
                Label("Sessions", systemImage: "rectangle.stack")
            }
            .disabled(opening || model.offline)
            Button { actions.open(.files(slug: slug, name: name, root: nil, folder: nil)) } label: {
                Label("Files", systemImage: "folder")
            }
            .disabled(model.offline)
        }
    }

    /// The box says which workspace holds the project's sessions, as for the desktop's Sessions tab.
    private func openSessions() {
        opening = true
        error = nil
        Task {
            do {
                let api = MantaAPIClient.live()
                let found = try await api.openProjectChat(slug)
                guard let folder = try await ProjectSessions.folder(
                    projects: api.projects(), tmuxSession: found.tmuxSession, windowIndex: found.windowIndex)
                else { throw MantaError.server("That conversation couldn’t be opened") }
                actions.open(.sessions(slug: slug, name: name, tmuxSession: found.tmuxSession, folder: folder))
            } catch {
                self.error = "Couldn’t open the sessions: \(HomeErrors.words(error))"
            }
            opening = false
        }
    }

    private func open(_ action: OtherAction) {
        switch action {
        case .projectChat: actions.openConversation(target)
        case .session(let sessionId): actions.openSession(sessionId)
        }
    }
}

/// Everything agents made, newest first, by day.
struct ArtifactsScreen: View {
    /// nil: every project.
    let slug: String?
    let eventStore: MantaEventStore

    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var actions = ArtifactPresser()
    @State private var rows: [ReadyArtifact] = []
    @State private var next: String?
    @State private var loaded = false
    @State private var error: String?

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    private var days: [(day: Date, rows: [ReadyArtifact])] {
        let calendar = Calendar.current
        let grouped = Dictionary(grouping: rows) { calendar.startOfDay(for: Date(timeIntervalSince1970: $0.createdAt / 1000)) }
        return grouped.keys.sorted(by: >).map { ($0, grouped[$0] ?? []) }
    }

    private func title(_ day: Date) -> String {
        if Calendar.current.isDateInToday(day) { return "Today" }
        if Calendar.current.isDateInYesterday(day) { return "Yesterday" }
        return day.formatted(.dateTime.weekday().month().day())
    }

    var body: some View {
        ScrollView {
            LazyVStack(spacing: Metrics.spacing.sp3) {
                if let error {
                    Text(error)
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.danger)
                }
                if !loaded && error == nil {
                    ProgressView().accessibilityLabel("Loading")
                }
                ForEach(days, id: \.day) { group in
                    HomeSectionTitle(text: title(group.day), tokens: tokens)
                    HomeCard(tokens: tokens) {
                        ForEach(Array(group.rows.enumerated()), id: \.element.id) { index, row in
                            if index > 0 { Divider() }
                            ArtifactRowView(row: row, showProject: slug == nil, actions: actions, tokens: tokens)
                        }
                    }
                }
                if next != nil {
                    // Reaching the end reads the next page.
                    ProgressView().task(id: next) { await load(before: next) }
                }
            }
            .padding(Metrics.spacing.sp4)
        }
        .background(tokens.canvas)
        .navigationTitle("Artifacts")
        .refreshable { await load(before: nil) }
        .modifier(ArtifactPresentations(actions: actions, tokens: tokens))
        .modifier(WorkRefresh(eventStore: eventStore) { await load(before: nil) })
        .task { await load(before: nil) }
    }

    private func load(before: String?) async {
        do {
            let page = try await MantaAPIClient.live().artifactsAll(project: slug, before: before)
            rows = before == nil ? page.rows : rows + page.rows
            next = page.nextCursor
            loaded = true
            error = nil
        } catch {
            if Task.isCancelled { return }
            self.error = "Couldn’t load the artifacts: \(HomeErrors.words(error))"
            next = nil
        }
    }
}

extension HomeModel {
    static func live(scope: String? = nil) -> HomeModel {
        HomeModel(scope: scope, sender: .shared)
    }
}
