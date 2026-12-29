import SwiftUI
import UIKit

/// A project's Sessions: the workspace the box holds them in, and its own conversation's folder.
private struct SessionScope {
    var tmuxSession: String
    var folder: String
}

// ===========================================================================
// S3 — session list (BET-595). Implements DECISIONS.md §7.
//
//   §7.1   grouped list: project group headers (Title Case, 15px/600 tx2),
//          rows = windows with [dot][name+subtitle][timer], min-height 62,
//          radius 20, no dividers, most-recently-active row gets `fill`.
//   §7.1a  subtitle table (background jobs / running · model / needs you / absent).
//   §7.2   tap opens; swipe-left delete (full-swipe commit); swipe-right pin;
//          long-press context menu (Rename · Pin · Fork, sep, Delete).
//   §7.3   idle delete → immediate + 5 s undo (RPC held); running → confirm
//          naming what is interrupted.
//   §7.4   haptics, user-disableable.
//   §7.6   every swipe action is also in the context menu (WCAG 2.5.7).
//
// A real box drives the list through `SessionListStore`; the chat screen that
// tap opens is S4's (this stage delivers the list + actions + creation).
// ===========================================================================

struct SessionListView: View {
    @ObservedObject var store: SessionListStore
    @EnvironmentObject private var eventStore: MantaEventStore
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var pushRouter: MantaPushRouter
    @EnvironmentObject private var navigator: MantaNavigator
    @EnvironmentObject private var capabilities: BoxCapabilitiesStore
    @Environment(\.colorScheme) private var colorScheme

    /// A project's or Manta's conversation is being asked for.
    @State private var openingConversation = false
    @State private var searchText = ""
    // ONE sheet binding. Three separate `.sheet` modifiers used to sit on the
    // same view, and SwiftUI honours only one of them — which is why the `+`
    // button appeared dead: its sheet was never the one that won.
    @State private var sheetRoute: SheetRoute?
    // ONE path-driven stack. It used to be a bare NavigationStack whose only
    // destination was item-based (`navigationDestination(item:)`) while the
    // subagent row inside the chat screen pushed a VALUE
    // (`NavigationLink(value:)`). Mixing the two in one stack is what made a
    // subagent tap resolve against the session destination — you landed back on
    // the parent session and only saw the child after going back. Everything is
    // a value push now, so each entry resolves against its own destination.
    // NavigationPath, not a typed array: the stack carries TWO route types
    // (a session target here, a subagent value pushed from inside the chat
    // screen), and a typed path would silently swallow the second.
    @State private var path = NavigationPath()

    @State private var confirmDeleteProject = ""

    @State private var deleteRunningText = ""
    /// "Its worktree at <path> will be removed." — only when the box setting asks
    /// for worktrees to be removed on close (read fresh when the confirm opens).
    @State private var deleteWorktreeNote: String?
    @State private var showSettings = false
    /// A Settings section to land on (C2 `.settings(section:)`).
    @State private var settingsSection: String?
    /// The project close the user is being asked to confirm.
    @State private var closeProjectPrompt: CloseProjectPrompt?
    /// Which incoming link is the newest: an older lookup that answers late is dropped.
    @State private var routes = ThreadRoutes()
    @State private var handledInitialRoute = false
    /// The row that carries the `fill` background while its session is OPEN.
    /// Cleared the moment you come back to the list: a highlight there reads as
    /// "you are here", and you are not — you are on the list. (It used to track
    /// tmux's active window, which lit one row in every project and never
    /// cleared at all.)
    @State private var openRow: String?
    /// Transient failure feedback (rename/fork) shown as a brief toast, the
    /// same surface the 5s undo toast uses. Driven by `store.actionMessage`.
    @State private var feedback: String?

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    /// 10 s tick so an idle row's age chip keeps advancing (BET-1084). The age
    /// is computed from `now` in the body; without a tick nothing re-renders it
    /// after the initial layout, so ages froze at whatever they showed on load.
    @State private var now = Date()
    /// The All / Recent filter (BET-1349). Not persisted — resets to All on
    /// launch.
    @State private var filter: SessionFilter = .all
    /// How the list is ordered (spec §3). Device-local; an unrecognised stored
    /// value falls back to `.created`.
    @AppStorage("sessionListOrder") private var listOrder: SessionListOrdering = .created
    /// Home's data, kept while other screens are pushed over it.
    @StateObject private var home = HomeModel.live()
    /// Is a project's Sessions page in front (the age chips tick there too).
    @State private var sessionsShown = false

    private var firstScreen: FirstScreen {
        FirstScreen.of(capabilities.state, remembered: UserDefaults.standard.object(forKey: rememberedKey) as? Bool)
    }

    private var rememberedKey: String { "workReads.\(KeychainCredentialStore.shared.boxId ?? "")" }

    private var listInFront: Bool { sessionsShown || (firstScreen == .sessionList && path.isEmpty) }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                switch firstScreen {
                case .home:
                    HomeScreen(model: home, eventStore: eventStore, actions: homeActions,
                               stoppedCount: store.unarmedStoppedCount, onOpenLine: openFromHomeQuestion)
                        .toolbar(.hidden, for: .navigationBar)
                case .sessionList:
                    sessionList(only: nil)
                case .unknown:
                    ProgressView().accessibilityLabel("Loading")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(tokens.canvas)
                        .task { await capabilities.refresh() }
                }
            }
            .navigationDestination(for: SessionOpenTarget.self) { target in
                destination(for: target)
            }
            .navigationDestination(for: HomeRoute.self) { route in
                // An alert replaces one side chat with another at the same depth: without its own
                // identity the new screen could keep the old one's conversation and send to it.
                homeDestination(route).id(route)
            }
            // The sheet hangs off the stack's CONTENT, not off the stack
            // itself. A single view can only run one presentation, and the
            // settings cover below already claims the stack — with both on the
            // same view the cover won, so every sheet (create, rename, delete)
            // was silently dead and the `+` looked like it did nothing.
            .sheet(item: $sheetRoute) { route in
                sheetContent(route)
            }
        }
        .onChange(of: capabilities.state, initial: true) { _, state in
            if let box = state.known {
                UserDefaults.standard.set(box.has(.workReads), forKey: rememberedKey)
            }
        }
        .overlay(alignment: .bottom) { undoToast }
        .overlay(alignment: .bottom) { feedbackToast }
        .fullScreenCover(isPresented: $showSettings, onDismiss: { settingsSection = nil }) {
            SettingsScreen(eventStore: eventStore, initialSection: settingsSection)
        }
        // Hosted on background nodes (like `confirmActionSheet`) so they can
        // present while a chat or terminal is pushed on the stack.
        .background(
            Color.clear.sheet(isPresented: $navigator.switcherPresented) {
                SessionSwitcherSheet(sessionStore: store, project: navigator.switcherProject) { candidate in
                    openSwitcherCandidate(candidate)
                }
            }
        )
        .background(
            Color.clear.sheet(item: Binding(
                get: { store.worktreePrompts.first },
                set: { _ in }
            )) { prompt in
                SessionWorktreePromptSheet(prompt: prompt) { answer in
                    store.resolveWorktreePrompt(key: prompt.key, decision: answer)
                }
            }
        )
        .confirmActionSheet(
            isPresented: Binding(
                get: { closeProjectPrompt != nil },
                set: { if !$0 { closeProjectPrompt = nil } }
            ),
            title: closeProjectPrompt?.confirm.title ?? "",
            message: closeProjectPrompt?.confirm.body,
            destructiveTitle: closeProjectPrompt?.confirm.destructiveTitle ?? "Close project",
            destructiveAction: {
                if let prompt = closeProjectPrompt { closeProject(prompt.name) }
            }
        )
        // The age chip advances on its own, like the desktop rail's 10s tick
        // (src/renderer/clock.ts, AGE_TICK_MS). Ungated: an idle list is exactly
        // the list whose ages must keep moving. — BET-1084.
        // Runs only while the app is active AND the list is in front (nothing pushed); one immediate tick on return.
        .task(id: MantaPollPolicy.shouldRun(sceneActive: scenePhase == .active, visible: listInFront)) {
            guard MantaPollPolicy.shouldRun(sceneActive: scenePhase == .active, visible: listInFront) else { return }
            while !Task.isCancelled {
                now = Date()
                try? await Task.sleep(nanoseconds: UInt64(MantaPollPolicy.ageLabelSeconds * 1_000_000_000))
            }
        }
        // A sheet the user opened, like a screen they pushed or left, is newer than a lookup still running.
        .onChange(of: sheetRoute != nil || showSettings) { _, presented in
            if presented { _ = routes.begin() }
        }
        // Popping the last session off the stack lands us back on the list.
        // Two jobs on that transition:
        .onChange(of: path.count) { count in
            _ = routes.begin()
            guard count == 0 else { return }
            // Back on the list means nothing is open, so nothing is highlighted — and no chat needs heavy frames.
            eventStore.clearAllFocus()
            openRow = nil
            // …and it is the one moment the list is on screen again after an
            // unknown amount of time inside a session, during which windows may
            // have been created, renamed or killed. Nothing else fetches on this
            // transition, so a list that went stale (or blank) while you were away
            // stayed that way until a force-quit. `refresh()` coalesces with any
            // in-flight fetch and never clears what is already on screen.
            Task { await store.refresh() }
        }
        // S8 (BET-600): a tapped notification opens the session that fired it,
        // not the list. The push router carries the opencode sessionId; we turn
        // it into the same openTarget the list rows use. onChange covers a
        // warm launch (view already mounted), onAppear the cold-start case
        // (the tap routed before the list appeared).
        .onAppear {
            consumePushLink()
            // A route/draft requested before this view existed (a cold start). Once
            // only: `onAppear` runs again on every return from a session, and a
            // `.message` route still pending for its chat must not re-push it.
            guard !handledInitialRoute else { return }
            handledInitialRoute = true
            handleRoute(navigator.pending)
            handleDraft(navigator.pendingDraft)
        }
        .onChange(of: pushRouter.pendingDestination) { _ in consumePushLink() }
        // C2: anything in the app can ask for a session, Settings or a new
        // session; this is the one place that owns the stack and so acts on it.
        .onChange(of: navigator.pending) { _, route in handleRoute(route) }
        .onChange(of: navigator.pendingDraft) { _, draft in handleDraft(draft) }
        // Real close outcomes drive the haptic and the toast — never "an RPC was
        // sent".
        .onChange(of: store.closeFeedback) { _, items in
            for item in items {
                handleCloseFeedback(item)
                store.consumeFeedback(id: item.id)
            }
        }
        // Surface a mutation failure (rename/fork) the store published. Cleared
        // once consumed so the same message can't re-toast on a later change.
        .onChange(of: store.actionMessage) { _, message in
            guard let message, !message.isEmpty else { return }
            showFeedback(message)
            store.actionMessage = nil
        }
    }

    // MARK: - Session list

    /// The session list: the first screen of a box without the work reads, and,
    /// limited to one project's workspace, that project's Sessions.
    private func sessionList(only: SessionScope?) -> some View {
        Group {
                // Three distinct nothing-on-screen cases, and they used to
                // collapse into one. `projects.isEmpty && !loading` rendered
                // the inviting "No sessions yet. Tap + to create one." whether
                // the box really had no sessions, the fetch had FAILED, or it
                // had never run — which is exactly how a box full of sessions
                // came up blank and reassuring. A search that matches nothing
                // rendered a totally bare screen with no message at all.
                // Gated on loadError, NOT on `loading`: the first frame renders
                // before `.task` has flipped `loading`, so a `loading`-based
                // gate flashes the failure state on every cold launch.
                if !store.loadedOnce && store.loadError == nil {
                    loadingState
                } else if !store.loadedOnce {
                    unreachableState
                } else if visibleRows(only).isEmpty {
                    // Visible, not raw: a box whose only windows are background
                    // jobs has no sessions to list, and "nothing named …" below
                    // would be the wrong message for it.
                    emptyState
                } else if filteredProjects(only).isEmpty {
                    noMatchState
                } else {
                    list(only)
                }
            }
            .navigationTitle("Sessions")
            .navigationBarTitleDisplayMode(.inline)
            .mantaNavigationBarBackground(tokens)
            .toolbar {
                // With Home, Settings is under More and this page has a back button.
                if only == nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            SessionHaptics.fire(.selection, enabled: store.hapticsEnabled)
                            settingsSection = nil
                            showSettings = true
                        } label: {
                            Image(systemName: "gearshape")
                                .foregroundColor(tokens.tx2)
                        }
                        .accessibilityLabel("Settings")
                    }
                }
                if store.unarmedStoppedCount > 0 {
                    ToolbarItem(placement: .topBarTrailing) {
                        UsageStoppedCapsule(count: store.unarmedStoppedCount) {
                            UsageAlertsStore.shared.presentResume()
                        }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    orderMenu
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        SessionHaptics.fire(.selection, enabled: store.hapticsEnabled)
                        presentCreateMenu(in: only?.tmuxSession)
                    } label: {
                        Image(systemName: "plus")
                            .foregroundColor(tokens.tx2)
                    }
                    .accessibilityLabel("New session")
                }
            }
            .refreshable { await store.refresh() }
            // Search moved to More; a box without Home keeps it here.
            .safeAreaInset(edge: .bottom) {
                if only == nil { searchBar }
            }
            .safeAreaInset(edge: .top) { filterRow }
            .overlay(alignment: .top) { errorBanner }
    }

    // MARK: - Home

    private var homeActions: HomeActions {
        HomeActions(
            open: { path.append($0) },
            openConversation: { openConversation($0) },
            openSession: { openSessionFromScreen($0) },
            more: { sheetRoute = .more })
    }

    @ViewBuilder
    private func homeDestination(_ route: HomeRoute) -> some View {
        switch route {
        case .project(let slug, let name):
            ProjectPageScreen(slug: slug, name: name, eventStore: eventStore, actions: homeActions)
        case .sessions(_, _, let tmuxSession, let folder):
            sessionList(only: SessionScope(tmuxSession: tmuxSession, folder: folder))
                .onAppear {
                    sessionsShown = true
                    Task { await store.refresh() }
                }
                .onDisappear { sessionsShown = false }
        case .line(let project, let ask):
            LineScreen(project: project, ask: ask, eventStore: eventStore, path: $path, actions: homeActions)
        case .artifacts(let slug):
            ArtifactsScreen(slug: slug, eventStore: eventStore)
                .safeAreaInset(edge: .bottom) {
                    // A project's list has no bar: its conversation is where to talk to it.
                    if slug == nil {
                        TalkDock(target: .manta, cardVoice: .constant(nil), model: nil,
                                 onOpenConversation: { openConversation($0) })
                    }
                }
        case .files(let slug, let name, let root, let folder):
            FolderScreen(slug: slug, projectName: name, root: root, folder: folder)
        case .file(let path):
            FileViewerScreen(path: path, open: homeActions.open)
        }
    }

    private func projectName(_ slug: String) -> String {
        home.home?.projects.first { $0.slug == slug }?.name ?? slug
    }

    private func openConversation(_ target: TalkTarget) {
        guard !openingConversation else { return }
        _ = routes.begin()
        openingConversation = true
        Task {
            defer { openingConversation = false }
            do {
                let api = MantaAPIClient.paired()?.api ?? .live()
                let found = try await TalkConversations.open(target, api: api)
                await loadWindow(of: found)
                let name = store.window(session: found.tmuxSession, index: found.windowIndex)?.name ?? "Manta"
                push(SessionOpenTarget(project: found.tmuxSession, windowIndex: found.windowIndex,
                                       name: name, sessionId: found.sessionId,
                                       isProjectConversation: target.slug != nil))
            } catch {
                showFeedback("Couldn’t open the conversation: \(HomeErrors.words(error))")
            }
        }
    }

    /// A full refresh asks the box about every session in turn: only a window the list doesn't know yet waits for it.
    private func loadWindow(of chat: TalkConversation) async {
        if store.window(session: chat.tmuxSession, index: chat.windowIndex)?.opencodeSessionId == chat.sessionId {
            Task { await store.refresh() }
        } else {
            await store.refresh()
        }
    }

    @ViewBuilder
    private func sheetContent(_ route: SheetRoute) -> some View {
        switch route {
        case .create(let project, let draft, let startNew):
            SessionCreateSheet(
                store: store,
                initialProject: project,
                draft: draft,
                startWithNewProject: startNew,
                onClose: { sheetRoute = nil },
                onCreated: { created in
                    // Adopt the post-create list BEFORE resolving the window,
                    // otherwise the lookup runs against the pre-create snapshot
                    // and the new session opens as an unnamed, session-id-less
                    // placeholder.
                    store.applyProjects(created.projects)
                    let window = store.window(project: created.project, index: created.windowIndex)
                    sheetRoute = nil
                    push(created.openTarget(windowName: window?.name ?? "session"))
                }
            )
        case .renameSession(let project, let index, let name):
            SessionRenameSheet(title: "Rename session", initialName: name) { newName in
                await store.renameSession(project: project, index: index, newName: newName)
            }
            .presentationDetents([.medium])
        case .renameProject(let name):
            SessionRenameSheet(title: "Rename project", initialName: name) { newName in
                await store.renameProject(oldName: name, newName: newName)
            }
            .presentationDetents([.medium])
        case .confirmDelete(let window):
            confirmDeleteSheet(target: window)
                .presentationDetents([.height(320)])
        case .more:
            MoreSheet(
                onSearch: { sheetRoute = .conversationSearch(seed: "") },
                onArtifacts: {
                    sheetRoute = nil
                    path.append(HomeRoute.artifacts(slug: nil))
                },
                onSettings: { Task { await presentSettings(section: nil) } },
                onClose: { sheetRoute = nil })
        case .reading(let reading):
            ArtifactReadingSheet(reading: reading, tokens: tokens) { sheetRoute = nil }
        case .conversationSearch(let seed):
            // M-06-2: search every conversation's messages, seeded with the
            // session-list capsule's text (no conversation is favoured).
            SearchScreen(primarySessionId: nil, seed: seed)
        case .review(let sessionID):
            // WS05 M-05-3: the C2 `.review` route — the session's pull request.
            NavigationStack {
                ReviewScreen.forSession(sessionID)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { sheetRoute = nil }
                        }
                    }
            }
        }
    }

    // MARK: - Destinations

    @ViewBuilder
    private func destination(for target: SessionOpenTarget) -> some View {
        let window = store.window(session: target.project, index: target.windowIndex)
        switch SessionDestination.resolve(sessionId: target.sessionId, window: window) {
        case .chat(let sessionId):
            ChatScreen(sessionId: sessionId, title: target.name, projectName: target.project, eventStore: eventStore, path: $path, seed: target.seed ?? "", draft: target.draft, isProjectConversation: target.isProjectConversation)
        case .noConversation:
            if window != nil {
                NoConversationView(
                    name: target.name,
                    command: SessionDestination.attachCommand(project: target.project, windowIndex: target.windowIndex),
                    sessionStore: store
                )
            } else {
                SessionScreenPlaceholder(name: target.name)
            }
        }
    }

    /// Push a session and record it as recently opened.
    private func push(_ target: SessionOpenTarget) {
        if !target.project.isEmpty { store.noteOpened(project: target.project, index: target.windowIndex) }
        _ = routes.begin()
        path.append(target)
    }

    // MARK: - C2 routes + drafts (§11, §12)

    private func handleRoute(_ route: MantaRoute?) {
        guard let route else { return }
        switch route {
        case .session(let key):
            navigator.pending = nil
            Task { await openSessionRoute(windowKey: key) }
        case .message(let sessionID, _, _):
            // Put the chat on screen and LEAVE the route pending: the chat screen
            // consumes it (scroll + highlight) and clears it.
            openMessageRoute(sessionID)
        case .settings(let section):
            navigator.pending = nil
            Task { await presentSettings(section: section) }
        case .review(let sessionID):
            // WS05 M-05-3: the review screen (a sheet over whatever is up).
            navigator.pending = nil
            Task { await presentReview(sessionID: sessionID) }
        }
    }

    private func openSessionRoute(windowKey: String) async {
        let ticket = routes.begin()
        sheetRoute = nil
        showSettings = false
        var target = SessionRouteLogic.window(forKey: windowKey, in: store.projects)
        if target == nil {
            await store.refresh()
            target = SessionRouteLogic.window(forKey: windowKey, in: store.projects)
        }
        guard let target else {
            showFeedback("That session is no longer open")
            return
        }
        if let sessionId = target.sessionId, !sessionId.isEmpty, !onScreenThread.contains(sessionId) {
            let door = await lineDoor(.session(sessionId))
            guard routes.isCurrent(ticket) else { return }
            if await openDoor(door, ticket: ticket, onTop: false) { return }
            guard routes.isCurrent(ticket) else { return }
        }
        var next = NavigationPath()
        openRow = SessionRowEntry.id(project: target.project, windowIndex: target.windowIndex)
        if !target.project.isEmpty { store.noteOpened(project: target.project, index: target.windowIndex) }
        next.append(SessionOpenTarget(
            project: target.project, windowIndex: target.windowIndex, name: target.name, sessionId: target.sessionId
        ))
        path = next
    }

    /// Every session of the conversation whose chat is on screen.
    private var onScreenThread: Set<String> {
        guard !path.isEmpty, let visible = MantaPushRouter.shared.visibleSessionID else { return [] }
        return MantaPushRouter.shared.visibleThreadIDs.union([visible])
    }

    /// A jump to a message (a search hit, an artifact): a side chat opens over its project's page, and the
    /// pending jump stays for its chat to take.
    private func openMessageRoute(_ sessionID: String) {
        openRoutedSession(sessionID, fromScreen: false)
    }

    /// A row on Home or a project's page: a side chat opens on top of that screen.
    private func openSessionFromScreen(_ sessionID: String) {
        openRoutedSession(sessionID, fromScreen: true)
    }

    private func openRoutedSession(_ sessionID: String, fromScreen: Bool) {
        sheetRoute = nil
        showSettings = false
        // The chat already on screen (it may have moved on since it was opened) takes the route itself.
        if onScreenThread.contains(sessionID) {
            _ = routes.begin()
            return
        }
        guard let ticket = routes.lookUp(sessionID) else { return }
        Task {
            var door = await lineDoor(.session(sessionID))
            // A jump already names its message: only a side chat changes where it goes.
            if !fromScreen, case .main = door { door = .asBefore }
            let live = await liveSessionID(of: sessionID)
            let landing = routes.landing(ticket, asked: sessionID, live: live, onScreen: onScreenThread)
            switch landing {
            case nil:
                return
            case .stay:
                // The chat didn't know this session as its own: hand it the jump under the name it has.
                renamePendingJump(sessionID, to: live)
                return
            case .open:
                break
            }
            if await openDoor(door, ticket: ticket, onTop: fromScreen) {
                if case .line = door, live != sessionID { renamePendingJump(sessionID, to: live) }
                return
            }
            guard routes.isCurrent(ticket) else { return }
            var next = NavigationPath()
            if let found = SessionRouteLogic.window(forSessionID: live, in: store.projects) {
                if !found.project.isEmpty { store.noteOpened(project: found.project, index: found.windowIndex) }
                next.append(SessionOpenTarget(project: found.project, windowIndex: found.windowIndex, name: found.name, sessionId: live))
            } else {
                next.append(SessionOpenTarget(project: "", windowIndex: 0, name: "session", sessionId: live))
            }
            path = next
        }
    }

    /// The newest link to that session counts: one tapped meanwhile waited for the lookup.
    private func renamePendingJump(_ sessionID: String, to live: String) {
        if case .message(sessionID, let latest, let part)? = navigator.pending {
            navigator.open(.message(sessionID: live, messageID: latest, partID: part ?? sessionID))
        }
    }

    // MARK: - Side chats

    private func lineDoor(_ lookup: AskLookup) async -> LineDoor {
        let api = AsksAPI.live()
        var limit = LineAnswer.limit
        if case .session(let id) = lookup, SessionRouteLogic.window(forSessionID: id, in: store.projects) != nil {
            limit = LineAnswer.windowLimit
        }
        return LineDoor.of(await LineAnswer.of(lookup, limit: limit, find: { try await api.find($0) }))
    }

    /// false: there is no side chat to open, or it couldn't be opened: the door goes where it did before.
    private func openDoor(_ door: LineDoor, ticket: Int, onTop: Bool) async -> Bool {
        switch door {
        case .asBefore:
            return false
        case .line(let project, let ask):
            if onTop {
                path.append(HomeRoute.line(project: project, ask: ask))
            } else {
                await showLine(project: project, ask: ask, ticket: ticket)
            }
            return true
        case .main(let project, let messageId):
            return await showMain(project: project, at: messageId, ticket: ticket)
        }
    }

    private func showLine(project: String, ask: String, ticket: Int) async {
        await dismissPresentations()
        // The project's name, which its page and Back are called by.
        if home.home == nil { await home.load() }
        guard routes.isCurrent(ticket) else { return }
        var next = NavigationPath()
        for route in LineStack.overProject(project, name: projectName(project), ask: ask) { next.append(route) }
        openRow = nil
        path = next
    }

    /// The project's main conversation, with the jump to that message the chat already has.
    private func showMain(project: String, at messageId: String, ticket: Int) async -> Bool {
        do {
            let api = MantaAPIClient.paired()?.api ?? .live()
            let found = try await TalkConversations.open(TalkTarget(slug: project), api: api)
            await loadWindow(of: found)
            await dismissPresentations()
            guard routes.isCurrent(ticket) else { return true }
            navigator.open(.message(sessionID: found.sessionId, messageID: messageId, partID: found.sessionId))
            return true
        } catch {
            showFeedback("Couldn’t open the conversation: \(HomeErrors.words(error))")
            return false
        }
    }

    /// The side chat's name on a Home question.
    private func openFromHomeQuestion(_ door: LineDoor) {
        let ticket = routes.begin()
        Task { _ = await openDoor(door, ticket: ticket, onTop: true) }
    }

    /// A Sessions row whose window already exists.
    private func openWindowRow(_ target: SessionOpenTarget) {
        guard let sessionId = target.sessionId, !sessionId.isEmpty else {
            push(target)
            return
        }
        let ticket = routes.begin()
        Task {
            let door = await lineDoor(.session(sessionId))
            guard routes.isCurrent(ticket) else { return }
            if await openDoor(door, ticket: ticket, onTop: true) { return }
            guard routes.isCurrent(ticket) else { return }
            push(target)
        }
    }

    /// A session with no window: a side chat opens with none made for it.
    private func openWindowless(_ sessionId: String, onTop: Bool, otherwise: @escaping @MainActor () -> Void) {
        let ticket = routes.begin()
        Task {
            let door = await lineDoor(.session(sessionId))
            guard routes.isCurrent(ticket) else { return }
            if await openDoor(door, ticket: ticket, onTop: onTop) { return }
            guard routes.isCurrent(ticket) else { return }
            otherwise()
        }
    }

    /// A link to a session the conversation has since left opens its live one (`handoff-thread-1`).
    private func liveSessionID(of sessionId: String) async -> String {
        guard SessionRouteLogic.window(forSessionID: sessionId, in: store.projects) == nil,
              BoxCapabilitiesStore.shared.has(.handoffThread) == true else { return sessionId }
        do {
            return try await MantaAPIClient.live().thread(sessionId: sessionId).liveSessionId
        } catch {
            // The chat asks again when it opens, and moves to the live session then.
            NSLog("[thread] couldn't resolve %@: %@", sessionId, String(describing: error))
            return sessionId
        }
    }

    /// UIKit refuses a new presentation while another is still dismissing, so
    /// anything presented over a sheet that was up waits for it to finish.
    private func dismissPresentations() async {
        let hadSheet = sheetRoute != nil || showSettings || navigator.switcherPresented
        sheetRoute = nil
        showSettings = false
        navigator.switcherPresented = false
        if hadSheet { try? await Task.sleep(nanoseconds: 350_000_000) }
    }

    private func presentReview(sessionID: String) async {
        await dismissPresentations()
        sheetRoute = .review(sessionID: sessionID)
    }

    private func presentSettings(section: String?) async {
        await dismissPresentations()
        settingsSection = section
        showSettings = true
    }

    private func handleDraft(_ draft: NewSessionDraft?) {
        guard let draft else { return }
        navigator.pendingDraft = nil
        Task {
            await dismissPresentations()
            sheetRoute = .create(project: nil, draft: draft, startNew: false)
        }
    }

    private func handleCloseFeedback(_ item: SessionCloseFeedback) {
        switch item.kind {
        case .closed:
            SessionHaptics.fire(.success, enabled: store.hapticsEnabled)
        case .closedWithNotice(let text):
            SessionHaptics.fire(.success, enabled: store.hapticsEnabled)
            showFeedback(text)
        case .closedWithWarnings(let lines):
            SessionHaptics.fire(.warning, enabled: store.hapticsEnabled)
            showFeedback(lines.joined(separator: "\n"))
        case .failed(let text):
            SessionHaptics.fire(.warning, enabled: store.hapticsEnabled)
            showFeedback(text)
        }
    }

    // MARK: - Push deep-link (§S8)

    private func consumePushLink() {
        guard let destination = pushRouter.pendingDestination else { return }
        pushRouter.pendingDestination = nil
        Task { await open(destination) }
    }

    private func open(_ destination: AlertDestination) async {
        await PagePresenter.dismiss()
        let ticket = routes.begin()
        let landing = await AlertLanding.of(
            destination,
            now: Date().timeIntervalSince1970 * 1000,
            hasDecision: { key in
                await home.load()
                return home.canOpen(key)
            },
            artifact: { try await MantaAPIClient.live().artifactContent(id: $0) },
            projectOfItem: { try await MantaAPIClient.live().workItemPlace($0).project },
            lookUp: { lookup in
                // The chat on screen is where its own alert leads.
                if case .session(let id) = lookup, onScreenThread.contains(id) { return .asBefore }
                return await lineDoor(lookup)
            })
        // A chat's or a question's alert never overrides what was opened while the box was being asked.
        switch destination {
        case .session, .decision:
            guard routes.isCurrent(ticket) else { return }
        case .home, .artifact, .failure:
            break
        }
        await show(landing, ticket: ticket)
    }

    private func show(_ landing: AlertLanding, ticket: Int) async {
        switch landing {
        case .line(let project, let ask):
            await showLine(project: project, ask: ask, ticket: ticket)
        case .mainMessage(let project, let messageId, let otherwise):
            if await showMain(project: project, at: messageId, ticket: ticket) { return }
            guard routes.isCurrent(ticket) else { return }
            await show(otherwise, ticket: ticket)
        case .session(let sessionId):
            openSession(sessionId)
        case .home(let failure):
            await dismissPresentations()
            path = NavigationPath()
            if let failure { showFeedback(failure) }
        case .decision(let key):
            await dismissPresentations()
            path = NavigationPath()
            home.open(key)
        case .project(let slug):
            await dismissPresentations()
            await home.load()
            var next = NavigationPath()
            next.append(HomeRoute.project(slug: slug, name: projectName(slug)))
            path = next
        case .artifacts(let project, let failure):
            await showArtifacts(of: project)
            if let failure { showFeedback(failure) }
        case .report(let id, let project, let title, let body):
            await showArtifacts(of: project)
            sheetRoute = .reading(ArtifactReading(id: id, title: title, body: body))
            await markSeen(id)
        case .page(let id, let project, let title):
            await showArtifacts(of: project)
            // The viewer marks it seen once the page is on screen.
            if !PagePresenter.open(.artifact(id: id, title: title)) { showFeedback("Couldn’t open the page.") }
        case .link(let id, let project, let url):
            await showArtifacts(of: project)
            if !PagePresenter.open(url: url) {
                guard await UIApplication.shared.open(url) else {
                    showFeedback("Couldn’t open the link.")
                    return
                }
            }
            await markSeen(id)
        }
    }

    /// The chat a notification came from, under the name and project the list knows it by.
    private func openSession(_ sessionId: String) {
        let ticket = routes.begin()
        guard !onScreenThread.contains(sessionId) else { return }
        Task {
            let live = await liveSessionID(of: sessionId)
            guard routes.landing(ticket, asked: sessionId, live: live, onScreen: onScreenThread) == .open else { return }
            pushSession(live)
        }
    }

    private func pushSession(_ sessionId: String) {
        if let project = store.projects.first(where: { $0.windows.contains { $0.opencodeSessionId == sessionId } }),
           let window = project.windows.first(where: { $0.opencodeSessionId == sessionId }) {
            push(SessionOpenTarget(project: project.tmuxSession, windowIndex: window.index, name: window.name, sessionId: sessionId))
        } else {
            push(SessionOpenTarget(project: "", windowIndex: 0, name: "session", sessionId: sessionId))
        }
    }

    private func showArtifacts(of project: String) async {
        await dismissPresentations()
        var next = NavigationPath()
        next.append(HomeRoute.artifacts(slug: project))
        path = next
    }

    private func markSeen(_ artifact: String) async {
        do {
            try await MantaAPIClient.live().artifactSeen(id: artifact)
        } catch {
            showFeedback("It worked, but it couldn’t be cleared from Ready: \(HomeErrors.words(error))")
        }
    }

    // MARK: - List

    @ViewBuilder
    private func list(_ only: SessionScope?) -> some View {
        switch listOrder {
        case .created: groupedList(only)
        case .activity: activityList(only)
        }
    }

    /// The order toggle (spec §3), in the navigation bar's own menu rather than
    /// a floating control. A `Picker` inside a `Menu` renders as a checkmarked
    /// choice, so the current mode is always visible when it opens.
    private var orderMenu: some View {
        Menu {
            Picker("Order", selection: $listOrder) {
                ForEach(SessionListOrdering.allCases, id: \.self) { order in
                    Label(order.label, systemImage: order.systemImage).tag(order)
                }
            }
        } label: {
            Image(systemName: "arrow.up.arrow.down")
                .foregroundColor(tokens.tx2)
        }
        .accessibilityLabel("Order sessions")
        .accessibilityValue(listOrder.label)
        .accessibilityIdentifier("session-order-menu")
        .onChange(of: listOrder) { _, _ in
            SessionHaptics.fire(.selection, enabled: store.hapticsEnabled)
        }
    }

    private func groupedList(_ only: SessionScope?) -> some View {
        List {
            ForEach(filteredProjects(only)) { project in
                Section {
                    ForEach(rowEntries(project)) { entry in
                        row(projectName: project.name, entry: entry, showsProject: false)
                            .listRowInsets(EdgeInsets(top: 0, leading: Metrics.spacing.sp3,
                                                      bottom: 0, trailing: Metrics.spacing.sp3))
                            .listRowSeparator(.hidden)
                            .listRowBackground(
                                SessionCardBackground(
                                    position: entry.position,
                                    open: openRow == entry.id,
                                    tokens: tokens
                                )
                            )
                    }
                } header: {
                    groupHeader(project, wholeWorkspace: only.map { ProjectSessions.ownsWorkspace($0.tmuxSession) } ?? true)
                }
            }
            messageSearchSection
        }
        .listStyle(.plain)
        .listSectionSpacing(Metrics.spacing.sp6)
        .scrollContentBackground(.hidden)
        .background(tokens.canvas)
        .environment(\.defaultMinListRowHeight, Metrics.type.listRowMinH)
    }

    /// Latest-activity ordering (spec §3): ONE flat card across every project,
    /// newest activity first, with the project named on each row's subtitle
    /// because there are no group headers to say it. Pins are not lifted.
    private func activityList(_ only: SessionScope?) -> some View {
        let entries = activityEntries(only)
        return List {
            Section {
                ForEach(entries) { entry in
                    row(projectName: entry.project, entry: entry, showsProject: true)
                        .listRowInsets(EdgeInsets(top: 0, leading: Metrics.spacing.sp3,
                                                  bottom: 0, trailing: Metrics.spacing.sp3))
                        .listRowSeparator(.hidden)
                        .listRowBackground(
                            SessionCardBackground(
                                position: entry.position,
                                open: openRow == entry.id,
                                tokens: tokens
                            )
                        )
                }
            }
            messageSearchSection
        }
        .listStyle(.plain)
        .listSectionSpacing(Metrics.spacing.sp6)
        .scrollContentBackground(.hidden)
        .background(tokens.canvas)
        .environment(\.defaultMinListRowHeight, Metrics.type.listRowMinH)
    }

    /// The flat list's rows. Search and the Recent filter have already run
    /// (`filteredProjects`), and job windows were removed before either.
    private func activityEntries(_ only: SessionScope?) -> [SessionRowEntry] {
        let flat = SessionRowsLogic.flatten(filteredProjects(only)) { _, row in
            store.lastActivity(for: row)
        }
        let count = flat.count
        return flat.enumerated().map { idx, item in
            SessionRowEntry(project: item.project, row: item.row,
                            position: .at(index: idx, count: count))
        }
    }

    private func rowEntries(_ project: SessionProjectRows) -> [SessionRowEntry] {
        // BET-1213: a background job's child window gets no row of its own on
        // mobile — it is hidden here and represented by the count on its
        // parent row. With the box's session tree the rows are the tree's
        // roots (window rows and virtual rows). Positions are computed over
        // the VISIBLE rows so the first rendered row still rounds the card's
        // top corner.
        let count = project.rows.count
        return project.rows.enumerated().map { idx, row in
            SessionRowEntry(project: project.name, row: row,
                            position: .at(index: idx, count: count))
        }
    }

    private func visibleRows(_ only: SessionScope?) -> [SessionProjectRows] {
        guard let only else { return store.visibleProjectRows }
        return ProjectSessions.rows(store.visibleProjectRows, projects: store.projects,
                                    tmuxSession: only.tmuxSession, folder: only.folder)
    }

    private func filteredProjects(_ only: SessionScope?) -> [SessionProjectRows] {
        // The name field is only on the first screen's list.
        let searched = SessionRowsLogic.search(visibleRows(only), query: only == nil ? searchText : "")
        let recencyFiltered = applyRecencyFilter(searched)
        return SessionRowsLogic.pinnedFirst(recencyFiltered, pinned: store.pinnedWindows)
    }

    /// The Recent filter (BET-1349): drop rows that fail the recency
    /// predicate, and drop a project entirely when it has no surviving rows.
    /// `.all` is an exact no-op on the input. (The name search runs BEFORE this
    /// and keeps a whole group on a project-name match — see
    /// `SessionRowsLogic.search`; the recency filter still applies inside it.)
    private func applyRecencyFilter(_ projects: [SessionProjectRows]) -> [SessionProjectRows] {
        guard filter == .recent else { return projects }
        return SessionRowsLogic.filtered(projects) { row in
            SessionRecency.isRecent(store.rowStatus(for: row), now: now, ttlMs: store.cacheTtlMs)
        }
    }

    @ViewBuilder
    private func groupHeader(_ project: SessionProjectRows, wholeWorkspace: Bool) -> some View {
        let running = store.runningCount(in: project)
        // The total chip counts VISIBLE rows: hidden background-job rows are
        // no longer counted, matching the running chip (BET-1213).
        let visibleCount = project.rows.count
        HStack(spacing: Metrics.spacing.sp2) {
            Text(titleCased(project.name))
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .kerning(Metrics.type.headingTracking * Metrics.type.body)
                .foregroundColor(tokens.tx2)
            Spacer()
            if running > 0 {
                chip("\(running) running", fg: tokens.accentTx, bg: tokens.accentSoft)
            }
            chip("\(visibleCount)", fg: tokens.tx4, bg: tokens.fill)
            projectMenu(project.name, wholeWorkspace: wholeWorkspace)
        }
        .padding(.top, Metrics.type.listGroupAbove)
        .padding(.bottom, Metrics.type.listGroupBelow)
        .padding(.horizontal, Metrics.spacing.sp3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.canvas)          // opaque: rows must not show through when pinned
        .textCase(nil)
        .listRowInsets(EdgeInsets())        // full-bleed, so the pinned background covers edge to edge
        .listRowSeparator(.hidden)
    }

    @ViewBuilder
    private func chip(_ text: String, fg: Color, bg: Color) -> some View {
        Text(text)
            .font(.manta(size: Metrics.type.twoXS, weight: .medium))
            .foregroundColor(fg)
            .padding(.vertical, Metrics.spacing.sp1)
            .padding(.horizontal, Metrics.spacing.sp2)
            .background(bg, in: Capsule())
    }

    /// The project header's actions (spec 04 §1/§7). Grouped ordering only — the
    /// flat ordering has no headers.
    private func projectMenu(_ projectName: String, wholeWorkspace: Bool) -> some View {
        Menu {
            Button {
                sheetRoute = .create(project: projectName, draft: nil, startNew: false)
            } label: {
                Label("New session here", systemImage: "plus")
            }
            if wholeWorkspace {
                Button {
                    sheetRoute = .renameProject(name: projectName)
                } label: {
                    Label("Rename project…", systemImage: "pencil")
                }
                Divider()
                Button(role: .destructive) {
                    beginCloseProject(projectName)
                } label: {
                    Label("Close project…", systemImage: "xmark.circle")
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: Metrics.type.small, weight: .medium))
                .foregroundColor(tokens.tx3)
                .frame(minWidth: 28, minHeight: 28)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Project actions")
    }

    /// Counts come from the COMPLETE project: hidden background-job windows are
    /// killed (and their worktrees removed) too, so they are counted. The box
    /// setting is read fresh — a failed read counts as off.
    private func beginCloseProject(_ name: String) {
        // An older box has no close flow: say so instead of a dead action.
        guard capabilities.has(.sessionsClose) != false else {
            showFeedback(UpdateBoxNote.text)
            return
        }
        Task {
            do {
                let preview = try await store.closePreview(project: name)
                closeProjectPrompt = CloseProjectPrompt(name: name, confirm: preview.confirm)
            } catch {
                showFeedback(BoxCapabilities.isUnknownChannel(error) ? UpdateBoxNote.text : SessionActionError.message("close", error: error))
            }
        }
    }

    private func closeProject(_ name: String) {
        Task {
            let report = await store.closeProject(name)
            if report.killed { SessionHaptics.fire(.success, enabled: store.hapticsEnabled) }
            else { SessionHaptics.fire(.warning, enabled: store.hapticsEnabled) }
            if !report.lines.isEmpty { showFeedback(report.lines.joined(separator: "\n")) }
        }
    }

    @ViewBuilder
    private func row(projectName: String, entry: SessionRowEntry, showsProject: Bool) -> some View {
        switch entry.row {
        case .window(let window):
            windowRow(projectName: projectName, window: window, entry: entry, showsProject: showsProject)
        case .virtual(let virtual):
            virtualRow(projectName: projectName, virtual: virtual, entry: entry, showsProject: showsProject)
        }
    }

    /// A session with no window (session tree): tap asks the box to make one, then opens it as a window row would.
    /// It carries no swipe / context actions — rename, pin, fork and delete all act on a window, and this row has none
    /// until it is opened (the row simply isn't offering what it can't do).
    @ViewBuilder
    private func virtualRow(projectName: String, virtual: SessionVirtualRow, entry: SessionRowEntry, showsProject: Bool) -> some View {
        let caption = showsProject ? titleCased(projectName) : nil
        let status = store.rowStatus(for: .virtual(virtual))
        let opening = store.materializing.contains(virtual.sessionId)
        Button {
            openVirtual(virtual)
        } label: {
            SessionRowContent(
                title: virtual.displayTitle,
                status: status,
                age: SessionRowAge.text(for: status, now: now, ttlMs: store.cacheTtlMs),
                position: entry.position,
                pinned: false,
                projectCaption: caption,
                tokens: tokens,
                isVirtual: true,
                outside: virtual.outside
            )
        }
        .buttonStyle(.plain)
        .disabled(opening)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(virtual.displayTitle), \(SessionRowSubtitle.virtualText(for: status, outside: virtual.outside, projectName: caption) ?? "")")
        .accessibilityHint("Opens the session.")
    }

    private func openVirtual(_ virtual: SessionVirtualRow) {
        openWindowless(virtual.sessionId, onTop: true) {
            materializeAndOpen(sessionId: virtual.sessionId) { project, windowIndex, sessionId in
                let name = store.window(session: project, index: windowIndex)?.name ?? virtual.displayTitle
                openRow = SessionRowEntry.id(project: project, windowIndex: windowIndex)
                push(SessionOpenTarget(project: project, windowIndex: windowIndex, name: name, sessionId: sessionId))
            }
        }
    }

    /// The switcher's pick: a window opens through the route; a window-less session first asks the box for a window
    /// (as tapping its row does) and then opens that one the same way.
    private func openSwitcherCandidate(_ candidate: SessionSwitcherCandidate) {
        guard let sessionId = candidate.virtualSessionId else {
            navigator.open(.session(windowKey: candidate.key))
            return
        }
        openWindowless(sessionId, onTop: false) {
            materializeAndOpen(sessionId: sessionId) { project, windowIndex, _ in
                navigator.open(.session(windowKey: SessionRouteLogic.windowKey(project: project, windowIndex: windowIndex)))
            }
        }
    }

    /// Ask the box to make the window of a window-less session; `onOpened` gets it, a refusal or failure is said.
    private func materializeAndOpen(sessionId: String, onOpened: @escaping (_ project: String, _ windowIndex: Int, _ sessionId: String) -> Void) {
        Task {
            switch await store.materialize(sessionId: sessionId) {
            case .ignored:
                break
            case .message(let text):
                SessionHaptics.fire(.warning, enabled: store.hapticsEnabled)
                showFeedback(text)
            case .opened(let project, let windowIndex, let openedSessionId):
                onOpened(project, windowIndex, openedSessionId)
            }
        }
    }

    @ViewBuilder
    private func windowRow(projectName: String, window: MantaWindow, entry: SessionRowEntry, showsProject: Bool) -> some View {
        // The same display form the grouped list's headers use, so a project
        // reads identically in both orderings (the raw tmux name stays the
        // row's identity for open/pin/delete below).
        let caption = showsProject ? titleCased(projectName) : nil
        // Manta's own conversation can't be deleted (#589).
        let canDelete = !MantaOwnChat.matches(project: projectName, window: window)
        Button {
            openRow = SessionRowEntry.id(project: projectName, windowIndex: window.index)
            openWindowRow(SessionOpenTarget(project: projectName, windowIndex: window.index, name: window.name, sessionId: window.opencodeSessionId))
        } label: {
            SessionRowContent(
                title: window.name,
                status: store.rowStatus(for: window),
                age: ageText(window, now: now),
                position: entry.position,
                pinned: store.isPinned(session: projectName, index: window.index),
                projectCaption: caption,
                tokens: tokens
            )
        }
        .buttonStyle(.plain)
        .contextMenu {
            let id = SessionPinID.window(projectName, index: window.index)
            Button("Rename") {
                sheetRoute = .renameSession(project: projectName, index: window.index, name: window.name)
            }
            Button(store.isPinned(session: projectName, index: window.index) ? "Unpin" : "Pin") {
                store.togglePin(session: projectName, index: window.index)
                SessionHaptics.fire(.selection, enabled: store.hapticsEnabled)
            }
            Button("Fork") {
                fork(window: window, projectName: projectName)
                SessionHaptics.fire(.selection, enabled: store.hapticsEnabled)
            }
            if canDelete {
                Divider()
                Button("Delete", role: .destructive) {
                    requestDelete(window: window, projectName: projectName)
                }
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            if canDelete {
                Button(role: .destructive) {
                    requestDelete(window: window, projectName: projectName)
                } label: {
                    Label("Delete", systemImage: "trash")
                }
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                store.togglePin(session: projectName, index: window.index)
                SessionHaptics.fire(.selection, enabled: store.hapticsEnabled)
            } label: {
                Label(store.isPinned(session: projectName, index: window.index) ? "Unpin" : "Pin",
                      systemImage: store.isPinned(session: projectName, index: window.index) ? "pin.slash" : "pin")
            }
            .tint(store.isPinned(session: projectName, index: window.index) ? tokens.tx4 : tokens.accent)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(window.name), \(subtitle(for: window, projectCaption: caption))")
        .accessibilityHint("Opens the session. Swipe or long-press for actions.")
    }

    private func ageText(_ window: MantaWindow, now: Date) -> String? {
        SessionRowAge.text(for: store.rowStatus(for: window), now: now, ttlMs: store.cacheTtlMs)
    }

    private func subtitle(for window: MantaWindow, projectCaption: String? = nil) -> String {
        SessionRowSubtitle.text(for: store.rowStatus(for: window), projectName: projectCaption) ?? ""
    }

    // MARK: - Delete (§7.3)

    private func requestDelete(window: MantaWindow, projectName: String) {
        // An older box has no close flow (WS11 D6): say so instead of a dead action.
        guard capabilities.has(.sessionsClose) != false else {
            showFeedback(UpdateBoxNote.text)
            return
        }
        let status = store.rowStatus(for: window)
        if status.running {
            let durationText = runningDuration(of: window)
            deleteRunningText = durationText
            confirmDeleteProject = projectName
            deleteWorktreeNote = nil
            sheetRoute = .confirmDelete(window: window)
            SessionHaptics.fire(.warning, enabled: store.hapticsEnabled)
            // Read fresh when the confirm opens: a cached setting could promise a
            // removal the box no longer does (or hide one it will do).
            if let path = window.worktreePath, !path.isEmpty {
                Task {
                    // Only the worktree sentence: the running-turn confirm already says the rest.
                    if let preview = try? await store.closePreview(project: projectName, index: window.index) {
                        deleteWorktreeNote = preview.worktreeLine
                    }
                }
            }
        } else {
            store.beginIdleDelete(session: projectName, index: window.index)
        }
    }

    private func runningDuration(of window: MantaWindow) -> String {
        guard let since = store.runningStart(for: window) else {
            return SessionTimerFormat.runningDuration(0)
        }
        return SessionTimerFormat.runningDuration(Date().timeIntervalSince(since))
    }

    private func confirmDeleteSheet(target: MantaWindow) -> some View {
        VStack(spacing: Metrics.spacing.sp3) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: Metrics.type.display))
                .foregroundColor(tokens.warn)
            Text("Delete this session?")
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx1)
            Text("This will stop a turn that's been running \(deleteRunningText)." + (deleteWorktreeNote.map { " \($0)" } ?? ""))
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx2)
                .multilineTextAlignment(.center)
            Button {
                let index = target.index
                let project = confirmDeleteProject
                sheetRoute = nil
                // Through the close queue: one close at a time, a dirty worktree
                // asks, and the haptic/toast follow the real outcome.
                // Bound to the window this sheet SHOWED: if the index is reused
                // while the sheet is open, the box refuses instead of deleting
                // the newcomer.
                store.enqueueClose(project: project, index: index, expect: SessionCloseExpect(window: target))
            } label: {
                Text("Delete Session")
                    .font(.manta(size: Metrics.type.small, weight: .semibold))
                    .foregroundColor(tokens.onAccent)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Metrics.spacing.sp3)
                    .background(tokens.danger, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            }
            Button {
                sheetRoute = nil
            } label: {
                Text("Cancel")
                    .font(.manta(size: Metrics.type.small, weight: .medium))
                    .foregroundColor(tokens.tx2)
                    .padding(Metrics.spacing.sp2)
            }
        }
        .padding(Metrics.spacing.sp4)
    }

    // MARK: - Undo toast

    @ViewBuilder
    private var undoToast: some View {
        if let pending = newestPending {
            HStack(spacing: Metrics.spacing.sp3) {
                Image(systemName: "trash")
                    .font(.system(size: Metrics.type.small))
                    .foregroundColor(tokens.tx2)
                Text("Deleted")
                    .font(.manta(size: Metrics.type.small, weight: .medium))
                    .foregroundColor(tokens.tx1)
                Spacer()
                Button("Undo") {
                    store.undoPendingDelete(pending.pinID)
                }
                .font(.manta(size: Metrics.type.small, weight: .semibold))
                .foregroundColor(tokens.accentTx)
                .padding(.horizontal, Metrics.spacing.sp2)
                .padding(.vertical, Metrics.spacing.sp1)
                .background(tokens.fillActive, in: Capsule())
            }
            .padding(.horizontal, Metrics.spacing.sp4)
            .padding(.vertical, Metrics.spacing.sp2)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: Metrics.type.listRowRadius))
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp3)
            .task(id: pending.startedAt) {
                // The SOLE undo-window timing owner (BET-752 task 6). It sleeps
                // the window then commits everything that has expired; a second
                // delete during a live toast changes `newestPending.startedAt`,
                // so `.task(id:)` restarts the countdown instead of the toast
                // vanishing early (and no store-side timer double-times it).
                try? await Task.sleep(nanoseconds: UInt64(PendingDelete.undoWindow * 1_000_000_000))
                // Enqueues the close. The success haptic is NOT fired here: it
                // follows the real outcome through `store.closeFeedback`.
                store.commitExpiredDeletes()
            }
        }
    }

    private var newestPending: PendingDelete? {
        store.pendingDeletes.values.max(by: { $0.startedAt < $1.startedAt })
    }

    // MARK: - Transient feedback toast (rename/fork failures)

    /// The one shared surface for a transient rename/fork failure message.
    /// Reuses the undo-toast presentation (ultra-thin material capsule) and
    /// auto-dismisses after a few seconds.
    private func showFeedback(_ text: String) {
        feedback = text
    }

    @ViewBuilder
    private var feedbackToast: some View {
        if let text = feedback {
            HStack(spacing: Metrics.spacing.sp3) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: Metrics.type.small))
                    .foregroundColor(tokens.warn)
                Text(text)
                    .font(.system(size: Metrics.type.small, weight: .medium))
                    .foregroundColor(tokens.tx1)
                Spacer()
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: Metrics.type.listRowRadius))
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp3)
            .task(id: text) {
                try? await Task.sleep(nanoseconds: UInt64(4 * 1_000_000_000))
                withAnimation { if feedback == text { feedback = nil } }
            }
        }
    }

    // MARK: - Floating search bar

    // The search field FLOATS over the list on Liquid Glass, the system
    // material for iOS 26 chrome. It used to be a flat `.ultraThinMaterial`
    // rectangle spanning the full width, which reads as an opaque grey band
    // with a hard seam — not glass, and visibly not a system control.
    //
    // It used to share a `GlassEffectContainer` with a floating create button.
    // That button now lives in the navigation bar, so the container has a
    // single child and is deleted with it: a container whose whole job is to
    // relate two glass shapes is noise once there is only one.
    //
    // The All/Recent filter (BET-1349) lives in a pinned strip under the nav
    // bar (see `filterRow`), not floating over the list — so rows scroll past
    // it without colliding, and the unselected chip keeps a real pill.
    private var filterRow: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            ModelChip(title: "All", selected: filter == .all, tokens: tokens,
                      accessibilityIdentifier: "session-filter-all") {
                filter = .all
            }
            ModelChip(title: "Recent", selected: filter == .recent, tokens: tokens,
                      accessibilityIdentifier: "session-filter-recent") {
                filter = .recent
            }
        }
        // Pinned top strip. The `tokens.canvas` background is what stops list
        // rows scrolling behind the chips from showing through — do not remove
        // it as redundant paint; without it the strip is transparent. Pad, then
        // expand, then paint, so the background covers the padding.
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.top, Metrics.spacing.sp1)
        .padding(.bottom, Metrics.spacing.sp2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.canvas)
    }

    private var searchBar: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: Metrics.type.xs))
                .foregroundColor(tokens.tx4)
            TextField("Search sessions", text: $searchText)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx1)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp3)
        .glassEffect(.regular.interactive(), in: .capsule)
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.bottom, Metrics.spacing.sp2)
        // Rows passing behind the floating search bar fade out rather than
        // colliding with it. Same component as the chat composer's scrim, so
        // the two screens read identically — including the overhang, without
        // which the list comes back to full brightness in the strip below it.
        // `fadeInsideContainer` puts the fade band AT the bar's top edge rather
        // than hanging above it, so rows stay fully readable until the bar and
        // dissolve behind its glass.
        .background {
            Scrim(edge: .bottom, tokens: tokens, overhang: Metrics.spacing.sp12, fadeInsideContainer: true)
        }
    }

    private func presentCreateMenu(in project: String?) {
        sheetRoute = .create(project: project ?? store.projects.first?.tmuxSession, draft: nil, startNew: false)
    }

    // MARK: - Fork

    private func fork(window: MantaWindow, projectName: String) {
        let sid = window.opencodeSessionId ?? ""
        let newName = "\(window.name) fork"
        Task { await store.forkSession(sessionId: sid, project: projectName, newName: newName) }
    }

    // MARK: - Empty / error

    private var emptyState: some View {
        VStack(spacing: Metrics.spacing.sp2) {
            Text("No sessions yet")
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx3)
            Text("Pick repositories on your server, clone one from GitHub, or start from scratch.")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx4)
                .multilineTextAlignment(.center)
            Button("Get started") {
                sheetRoute = .create(project: nil, draft: nil, startNew: true)
            }
            .buttonStyle(.borderedProminent)
            .padding(.top, Metrics.spacing.sp1)
            .accessibilityIdentifier("sessions-get-started")
        }
        .padding(.horizontal, Metrics.spacing.sp4)
        .accessibilityIdentifier("sessions-empty")
    }

    private var loadingState: some View {
        // The same loader the pairing screen uses — the user lands here right
        // after pairing, so it must not flip between two different-looking waits.
        MantaLoader(caption: "Loading sessions…", tokens: tokens, size: .screen)
            .accessibilityIdentifier("sessions-loading")
    }

    /// Never loaded successfully. Says so, and offers the retry — the one
    /// thing the user could previously only get by force-quitting the app.
    private var unreachableState: some View {
        VStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: Metrics.type.display))
                .foregroundColor(tokens.tx4)
            Text("Can't load your sessions")
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx3)
            Text(store.loadError ?? "Couldn't reach your server")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx4)
                .multilineTextAlignment(.center)
            Button("Try again") {
                Task { await store.refresh() }
            }
            .font(.manta(size: Metrics.type.small, weight: .semibold))
            .foregroundColor(tokens.accentTx)
            .padding(.top, Metrics.spacing.sp1)
            .disabled(store.loading)
        }
        .padding(.horizontal, Metrics.spacing.sp4)
        .accessibilityIdentifier("sessions-unreachable")
    }

    private var noMatchState: some View {
        VStack(spacing: Metrics.spacing.sp2) {
            Text("No sessions match")
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx3)
            Text("Nothing named “\(searchText)”.")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx4)
            if SearchCopy.isActive(searchText) {
                messageSearchButton
                    .padding(.top, Metrics.spacing.sp2)
            }
        }
        .accessibilityIdentifier("sessions-no-match")
    }

    // MARK: - Message search entry (M-06-2)

    /// Opens conversation search seeded with the capsule's text. The capsule
    /// filters session NAMES; this reaches into what was said.
    private var messageSearchButton: some View {
        Button {
            sheetRoute = .conversationSearch(seed: SearchCopy.normalized(searchText))
        } label: {
            Label("Search messages for “\(SearchCopy.normalized(searchText))”",
                  systemImage: "text.magnifyingglass")
                .font(.manta(size: Metrics.type.small, weight: .medium))
                .foregroundColor(tokens.accentTx)
                .lineLimit(1)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("sessions-search-messages")
    }

    /// The list's final row when the capsule holds a real query.
    @ViewBuilder
    private var messageSearchSection: some View {
        if SearchCopy.isActive(searchText) {
            Section {
                messageSearchButton
                    .padding(.vertical, Metrics.spacing.sp2)
                    .listRowInsets(EdgeInsets(top: 0, leading: Metrics.spacing.sp3,
                                              bottom: 0, trailing: Metrics.spacing.sp3))
                    .listRowSeparator(.hidden)
                    .listRowBackground(tokens.canvas)
            }
        }
    }

    @ViewBuilder
    private var errorBanner: some View {
        if let error = store.loadError {
            HStack {
                Image(systemName: "wifi.exclamationmark")
                Text(error)
                    .font(.manta(size: Metrics.type.small))
                Spacer()
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
            .background(tokens.warn.opacity(0.15), in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.top, Metrics.spacing.sp2)
        }
    }

    private func titleCased(_ s: String) -> String {
        s.split(separator: " ")
            .map { $0.prefix(1).uppercased() + $0.dropFirst().lowercased() }
            .joined(separator: " ")
    }
}

// MARK: - Row content (§7.1 slots)

/// A row in the list: project-scoped identity (a tmux window index only unique
/// WITHIN its project) plus where it sits in the project card. One type defines
/// both the row's ForEach identity and the geometry that decides its rounded
/// corners and hairline separator.
private struct SessionRowEntry: Identifiable {
    let project: String
    let row: SessionListRow
    let position: SessionCardPosition

    /// A window row keeps `project#index` (what the open-row highlight and the routes use); a virtual row is keyed by
    /// its tree node, which is stable across renders.
    var id: String {
        switch row {
        case .window(let window): return Self.id(project: project, windowIndex: window.index)
        case .virtual(let virtual): return "\(project)#v:\(virtual.key)"
        }
    }
    static func id(project: String, windowIndex: Int) -> String { "\(project)#\(windowIndex)" }
}

/// The rounded card surface behind each project's rows: outer corners only, and
/// a 3px accent bar + fill for the currently-open row. No border and no shadow —
/// the `card`-vs-`canvas` contrast carries the card in both schemes.
private struct SessionCardBackground: View {
    let position: SessionCardPosition
    let open: Bool
    let tokens: Tokens

    var body: some View {
        let r = Metrics.type.listRowRadius
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: position.roundsTop ? r : 0,
            bottomLeadingRadius: position.roundsBottom ? r : 0,
            bottomTrailingRadius: position.roundsBottom ? r : 0,
            topTrailingRadius: position.roundsTop ? r : 0
        )
        ZStack(alignment: .leading) {
            tokens.card
            if open {
                tokens.fill
                Rectangle().fill(tokens.accent).frame(width: Metrics.spacing.sp1)
            }
        }
        .clipShape(shape)
    }
}

private struct SessionRowContent: View {
    let title: String
    let status: SessionRowStatus
    let age: String?
    let position: SessionCardPosition
    let pinned: Bool
    /// The project's name as a leading caption on the subtitle — set only by
    /// the flat Latest-activity list, which has no group headers to carry it.
    let projectCaption: String?
    let tokens: Tokens
    /// A session with no window (session tree): its subtitle names a root driven from outside Manta.
    var isVirtual = false
    var outside = false

    private var subtitleText: String? {
        isVirtual
            ? SessionRowSubtitle.virtualText(for: status, outside: outside, projectName: projectCaption)
            : SessionRowSubtitle.text(for: status, projectName: projectCaption)
    }

    var body: some View {
        HStack(spacing: Metrics.spacing.sp3) {
            SessionStatusDot(state: SessionDotState.forRow(status), tokens: tokens)
            VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
                HStack(spacing: Metrics.spacing.sp1) {
                    Text(title)
                        .font(.manta(size: Metrics.type.rowName, weight: .medium))
                        .kerning(Metrics.type.rowNameTracking * Metrics.type.rowName)
                        .foregroundColor(tokens.tx1)
                        .lineLimit(1)
                    if pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.tx3)
                    }
                }
                if let subtitle = subtitleText {
                    Text(subtitle)
                        .font(.manta(size: Metrics.type.xs, weight: .medium))
                        .foregroundColor(subtitleColor)
                        .lineLimit(1)
                }
            }
            Spacer()
            // Exactly one of the two, never both: the idle age chip, or the
            // chevron on a running / attention / no-activity row. The chip is
            // PLAIN — idle information, not a live signal — so it carries no
            // capsule chrome (BET-1084).
            if let age {
                Text(age)
                    .font(.manta(size: Metrics.type.twoXS, weight: .medium, design: .monospaced))
                    .foregroundColor(tokens.tx4)
                    .monospacedDigit()
            } else {
                Image(systemName: "chevron.right")
                    .font(.system(size: Metrics.type.twoXS))
                    .foregroundColor(tokens.tx4)
            }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
        .frame(maxWidth: .infinity, minHeight: Metrics.type.listRowMinH, alignment: .leading)
        .overlay(alignment: .top) {
            // Hairline on every row except the group's first, starting at the
            // text column (sp8 = sp3 row padding + sp2 dot + sp3 slot gap).
            if position.showsSeparator {
                Rectangle()
                    .fill(tokens.borderSubtle)
                    .frame(height: Metrics.spacing.spPx)
                    .padding(.leading, Metrics.spacing.sp8)
            }
        }
        .contentShape(Rectangle())
    }

    private var subtitleColor: Color {
        switch SessionDotState.forRow(status) {
        case .running: return tokens.tx3
        case .needsYou: return tokens.warn
        case .halted: return tokens.warn
        case .idle: return tokens.tx4
        }
    }
}

/// §7.1 status dot: running → accent, needs-you → warn, idle → tx4. A running
/// row additionally pulses a 1.5px accent ring (scaling + fading) unless the
/// user has reduced motion on, in which case it renders as a plain accent dot.
private struct SessionStatusDot: View {
    let state: SessionDotState
    let tokens: Tokens
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Circle()
            .fill(state == .halted ? Color.clear : color)
            // A hollow ring: stopped by a provider limit, waiting on a clock
            // rather than on you.
            .overlay { if state == .halted { Circle().strokeBorder(color, lineWidth: 1.5) } }
            .frame(width: Metrics.spacing.sp2, height: Metrics.spacing.sp2)
            .overlay {
                // Only while the app is active: leaving the foreground removes the ring (and its repeating
                // animation); coming back inserts a fresh one.
                if state == .running && !reduceMotion && scenePhase == .active {
                    PulsingRing(tokens: tokens)
                }
            }
    }

    private var color: Color {
        switch state {
        case .running: return tokens.accent
        case .needsYou: return tokens.warn
        case .halted: return tokens.warn
        case .idle: return tokens.tx4
        }
    }
}

/// The pulsing ring of a running row. Its own view so its animation state starts fresh each time it is inserted.
private struct PulsingRing: View {
    let tokens: Tokens
    @State private var animating = false

    var body: some View {
        Circle()
            .strokeBorder(tokens.accent, lineWidth: 1.5)
            .scaleEffect(animating ? 2.5 : 1.2)
            .opacity(animating ? 0 : 0.55)
            .animation(.easeOut(duration: 1.8).repeatForever(autoreverses: false), value: animating)
            .onAppear { animating = true }
    }
}

// MARK: - Haptics (§7.4)

@MainActor
enum SessionHaptics {
    static func fire(_ kind: SessionHapticKind, enabled: Bool) {
        guard enabled else { return }
        switch kind {
        case .impactLight:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case .selection:
            UISelectionFeedbackGenerator().selectionChanged()
        case .warning:
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case .success:
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
    }
}

// MARK: - Identifiable helpers

/// Every sheet this screen can present, so exactly one `.sheet` modifier is
/// attached to the view.
private enum SheetRoute: Identifiable {
    case create(project: String?, draft: NewSessionDraft?, startNew: Bool)
    case renameSession(project: String, index: Int, name: String)
    case renameProject(name: String)
    case confirmDelete(window: MantaWindow)
    case conversationSearch(seed: String)
    case more
    case reading(ArtifactReading)
    case review(sessionID: String)

    var id: String {
        switch self {
        case .create(let project, let draft, let startNew):
            return "create:\(project ?? ""):\(draft.map { String($0.hashValue) } ?? ""):\(startNew)"
        case .renameSession(let project, let index, _): return "rename:\(project):\(index)"
        case .renameProject(let name): return "rename-project:\(name)"
        case .confirmDelete(let window): return "delete:\(window.index)"
        case .conversationSearch(let seed): return "search:\(seed)"
        case .more: return "more"
        case .reading(let reading): return "reading:\(reading.id)"
        case .review(let sessionID): return "review:\(sessionID)"
        }
    }
}

/// The project close awaiting confirmation (spec 04 §7).
private struct CloseProjectPrompt: Equatable {
    let name: String
    let confirm: SessionCloseConfirm
}

/// A route value, so its identity must be stable and derived from what it
/// addresses — never a fresh UUID, which would make the same session push as a
/// different destination every time it is constructed.
///
/// Internal (not `private`) so the chat screen can push routes onto the same
/// NavigationStack path — fork lands on the new session.
struct SessionOpenTarget: Hashable {
    let project: String
    let windowIndex: Int
    let name: String
    let sessionId: String?
    /// "Quote in new session" fork composer seed (BET-1353). Deliberately NOT
    /// part of identity: two pushes to the same session are the same
    /// destination regardless of seed (a seed only ever travels with a fresh
    /// fork, which already has its own sessionId).
    var seed: String? = nil
    /// The "start a new session with this" draft that seeds the composer ONCE
    /// (D2). Not identity, like `seed`.
    var draft: NewSessionDraft? = nil
    /// Opened as a project's conversation, which has the short menu. Not identity, like `seed`.
    var isProjectConversation = false

    static func == (lhs: SessionOpenTarget, rhs: SessionOpenTarget) -> Bool {
        lhs.project == rhs.project && lhs.windowIndex == rhs.windowIndex
            && lhs.sessionId == rhs.sessionId
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(project)
        hasher.combine(windowIndex)
        hasher.combine(sessionId)
    }
}

/// A window with no conversation (a terminal), reached anyway: it is still running on the server and the app says
/// how to attach to it. No terminal is started. The loading state shows first, while the list is re-read, so a
/// conversation just created (its id not listed yet) never reads this.
private struct NoConversationView: View {
    let name: String
    let command: String
    let sessionStore: SessionListStore
    @State private var waited = false
    @Environment(\.colorScheme) private var colorScheme

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        VStack(spacing: Metrics.spacing.sp3) {
            if waited {
                Text("Manta no longer opens terminals. This one is still running on your server. To use it, connect over SSH and run:")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx2)
                    .multilineTextAlignment(.center)
                Text(command)
                    .font(.system(size: Metrics.type.small, design: .monospaced))
                    .foregroundColor(tokens.tx1)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
            } else {
                MantaLoader(caption: "Loading session…", tokens: tokens, size: .screen)
            }
        }
        .padding(.horizontal, Metrics.spacing.sp4)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(tokens.canvas.ignoresSafeArea())
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("no-conversation")
        .task {
            async let refreshed: Void = sessionStore.refresh()
            try? await Task.sleep(nanoseconds: SessionDestination.noConversationGraceSeconds * 1_000_000_000)
            waited = true
            await refreshed
        }
    }
}

/// The chat screen this row opens is S4's (chat wired to live data). This
/// placeholder marks the tap target so §7.2 "tap opens" is reachable and the
/// S4 seam is a single navigation destination, not a second navigation shell.
private struct SessionScreenPlaceholder: View {
    let name: String
    @Environment(\.colorScheme) private var colorScheme

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        VStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "text.bubble")
                .font(.system(size: Metrics.type.display))
                .foregroundColor(tokens.tx4)
            Text(name)
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx1)
            Text("Chat arrives in a later stage.")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(tokens.canvas.ignoresSafeArea())
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
    }
}
