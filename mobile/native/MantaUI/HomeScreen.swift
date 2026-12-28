import SwiftUI
import UIKit

// ===========================================================================
// Home, the first screen: what needs you, what is ready, the projects and the
// talk bar. A project's page is the same read, cut down to one project.
// ===========================================================================

/// What a press on Home or a project's page asks of the app's navigation.
struct HomeActions {
    var open: @MainActor (HomeRoute) -> Void
    /// The conversation the talk bar talks to.
    var openConversation: @MainActor (TalkTarget) -> Void
    var openSession: @MainActor (String) -> Void
    var more: @MainActor () -> Void
}

/// Re-reads when the box says something a work screen shows has changed.
struct WorkRefresh: ViewModifier {
    let eventStore: MantaEventStore
    private let load: @MainActor () async -> Void
    @State private var registration: MantaRawFrameRegistration? = nil
    @Environment(\.scenePhase) private var scenePhase

    init(eventStore: MantaEventStore, load: @escaping @MainActor () async -> Void) {
        self.eventStore = eventStore
        self.load = load
    }

    func body(content: Content) -> some View {
        content
            .onAppear {
                guard registration == nil else { return }
                registration = eventStore.addRawFrameHandler(
                    kinds: ["work.changed", "artifacts.changed", "taskQuestion", "agentFleet", "agentChange"]
                ) { _ in Task { await load() } }
            }
            .onDisappear {
                if let registration { eventStore.removeRawFrameHandler(registration) }
                registration = nil
            }
            .onReceive(eventStore.$connectionState) { state in
                if state == .connected { Task { await load() } }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await load() } }
            }
    }
}

/// "Can’t reach your box", with when what is shown was read.
struct HomeBanner: View {
    @ObservedObject var model: HomeModel
    let tokens: Tokens

    var body: some View {
        if model.offline {
            let since = model.loadedAt.map { " This is how things were at \($0.formatted(date: .omitted, time: .shortened))." } ?? ""
            Label("Can’t reach your box.\(since)", systemImage: "wifi.slash")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx1)
                .padding(Metrics.spacing.sp3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.lg))
        } else if let error = model.error {
            Text(error)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.danger)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct HomeScreen: View {
    @ObservedObject var model: HomeModel
    let eventStore: MantaEventStore
    let actions: HomeActions
    /// Sessions a plan limit stopped, resumable from here as from the session list.
    let stoppedCount: Int
    /// The side chat's name on a question was pressed.
    let onOpenLine: @MainActor (LineDoor) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var artifacts = ArtifactPresser()
    @State private var cardVoice: Decision?
    @StateObject private var lines = QuestionLines()

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    private func projectName(_ slug: String?) -> String? {
        slug.flatMap { slug in model.home?.projects.first { $0.slug == slug }?.name ?? slug }
    }

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                VStack(spacing: Metrics.spacing.sp3) {
                    header
                    HomeBanner(model: model, tokens: tokens)
                    if model.isLoading {
                        ProgressView().accessibilityLabel("Loading").padding(Metrics.spacing.sp8)
                    } else {
                        content
                    }
                }
                .padding(.horizontal, Metrics.spacing.sp4)
                .padding(.bottom, Metrics.spacing.sp4)
            }
            .onChange(of: model.expanded) { _, key in
                if let key { withAnimation { scroll.scrollTo(key, anchor: .center) } }
            }
        }
        .background(tokens.canvas)
        .refreshable { await model.load() }
        .safeAreaInset(edge: .bottom) {
            TalkDock(target: .manta, cardVoice: $cardVoice, model: model,
                     onOpenConversation: actions.openConversation)
        }
        .modifier(ArtifactPresentations(actions: artifacts, tokens: tokens))
        .modifier(WorkRefresh(eventStore: eventStore) { await model.load() })
        .task { await model.appeared() }
        .toolbar(.hidden, for: .navigationBar)
        // Never drawn here: it is what Back is called on a screen opened from Home.
        .navigationTitle("Home")
    }

    private var header: some View {
        HStack {
            Text(HomeWords.greeting(Date()))
                .font(.manta(size: Metrics.type.display, weight: .semibold))
                .foregroundColor(tokens.tx1)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            if stoppedCount > 0 {
                UsageStoppedCapsule(count: stoppedCount) { UsageAlertsStore.shared.presentResume() }
            }
            Button(action: actions.more) {
                Image(systemName: "ellipsis")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundColor(tokens.tx1)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
                    .glassEffect(.regular.interactive(), in: .circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("More")
        }
        .padding(.top, Metrics.spacing.sp3)
    }

    @ViewBuilder
    private var content: some View {
        if !model.offline, let box = model.home?.box {
            let lede = HomeWords.lede(box)
            if !lede.isEmpty {
                Text(lede.joined(separator: " · "))
                    .font(.manta(size: Metrics.type.body))
                    .foregroundColor(tokens.tx2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        HomeNeedsSection(model: model, tokens: tokens, projectName: projectName,
                         onSayElse: { cardVoice = $0 }, onOpen: open, lineLinks: lineLinks)
        if !model.ready.isEmpty {
            HomeSectionTitle(text: "Ready for you", tokens: tokens)
            HomeCard(tokens: tokens) {
                ForEach(Array(model.ready.enumerated()), id: \.element.id) { index, row in
                    if index > 0 { Divider() }
                    ArtifactRowView(row: row, showProject: true, actions: artifacts, tokens: tokens,
                                    onSeen: { await model.load() })
                }
            }
        }
        if !model.projects.isEmpty {
            HomeSectionTitle(text: "Projects", tokens: tokens)
            HomeCard(tokens: tokens) {
                ForEach(Array(model.projects.enumerated()), id: \.element.slug) { index, project in
                    if index > 0 { Divider() }
                    projectRow(project)
                }
            }
        }
    }

    private var lineLinks: HomeLineLinks {
        HomeLineLinks(
            found: lines.found,
            look: { [lines] decision in
                let api = AsksAPI.live()
                await lines.look(decision.key, find: { try await api.find($0) })
            },
            open: onOpenLine)
    }

    private func projectRow(_ project: WorkHome.Project) -> some View {
        Button { actions.open(.project(slug: project.slug, name: project.name)) } label: {
            HomeRow(title: project.name,
                    subtitle: HomeWords.projectLine(project, now: Date().timeIntervalSince1970 * 1000),
                    tokens: tokens) {
                HomeStatusLogo(status: project.status, tokens: tokens)
            } trailing: {
                if project.facts.needs > 0 {
                    Text("\(project.facts.needs)")
                        .font(.manta(size: Metrics.type.xs, weight: .semibold))
                        .foregroundColor(tokens.onAccent)
                        .padding(.horizontal, Metrics.spacing.sp2)
                        .background(tokens.accentSolid, in: Capsule())
                        .accessibilityLabel("\(project.facts.needs) need you")
                }
                HomeChevron(tokens: tokens)
            }
        }
        .buttonStyle(.plain)
    }

    private func open(_ action: OtherAction) {
        switch action {
        case .projectChat(let slug):
            actions.openConversation(TalkTarget(slug: slug))
        case .session(let sessionId):
            actions.openSession(sessionId)
        }
    }
}

/// The More sheet: only the screens the phone has.
struct MoreSheet: View {
    let onSearch: @MainActor () -> Void
    let onArtifacts: @MainActor () -> Void
    let onSettings: @MainActor () -> Void
    let onClose: @MainActor () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let tokens = Tokens.scheme(colorScheme)
        ScrollView {
            VStack(spacing: Metrics.spacing.sp3) {
                HomeCard(tokens: tokens) {
                    row("Search", "magnifyingglass", tokens, onSearch)
                    Divider()
                    row("Artifacts", "shippingbox", tokens, onArtifacts)
                    Divider()
                    row("Settings", "gearshape", tokens, onSettings)
                }
                HomeSecondaryButton(title: "Close", tokens: tokens, action: onClose)
            }
            .padding(Metrics.spacing.sp4)
        }
        .presentationDetents([.medium])
        .accessibilityLabel("More")
    }

    private func row(_ title: String, _ icon: String, _ tokens: Tokens, _ action: @escaping @MainActor () -> Void) -> some View {
        Button(action: action) {
            HomeRow(title: title, tokens: tokens) {
                Image(systemName: icon).frame(width: 24).foregroundColor(tokens.tx2).accessibilityHidden(true)
            } trailing: {
                HomeChevron(tokens: tokens)
            }
        }
        .buttonStyle(.plain)
    }
}
