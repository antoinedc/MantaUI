import SwiftUI

// ===========================================================================
// The project page's Waiting, Next and Earlier lines, the sheet each opens, and
// the task sheet every task row opens.
// ===========================================================================

enum ProjectLine: String, Sendable {
    case waiting, next, earlier
}

struct OpenTask: Identifiable, Equatable {
    var item: String
    var id: String { item }
    /// Shown while the task loads.
    var title: String
}

/// What the project page's one sheet shows.
enum ProjectSheet: Identifiable, Equatable {
    case line(ProjectLine)
    case task(OpenTask)

    var id: String {
        switch self {
        case .line(let line): return line.rawValue
        case .task(let task): return task.item
        }
    }
}

@MainActor
final class ProjectSheets: ObservableObject {
    @Published var sheet: ProjectSheet?
    /// A task opened from a list, over it.
    @Published var nested: OpenTask?
    /// The rows to give VoiceOver back to.
    private(set) var from: String?
    @Published private(set) var nestedFrom: String?
    /// Where the person is going once the sheets are gone: a screen can't be put up over a closing sheet.
    private var after: (@MainActor () -> Void)?

    func open(_ line: ProjectLine) {
        from = "line:\(line.rawValue)"
        sheet = .line(line)
    }

    func open(_ task: OpenTask, from row: String) {
        if case .line = sheet {
            nestedFrom = row
            nested = task
        } else {
            from = row
            sheet = .task(task)
        }
    }

    func leave(_ go: @escaping @MainActor () -> Void) {
        after = go
        sheet = nil
    }

    /// The row VoiceOver goes back to; nil when the person is on their way elsewhere.
    func closed() -> String? {
        nested = nil
        guard let go = after else { return from }
        after = nil
        go()
        return nil
    }
}

struct ProjectSheetPresentation: ViewModifier {
    let slug: String
    @ObservedObject var sheets: ProjectSheets
    let model: HomeModel
    let eventStore: MantaEventStore
    let actions: HomeActions
    let onClose: @MainActor (String?) -> Void

    func body(content: Content) -> some View {
        content.sheet(item: $sheets.sheet, onDismiss: { onClose(sheets.closed()) }) { sheet in
            switch sheet {
            case .line(let line):
                WorkListSheet(line: line, slug: slug, model: model, sheets: sheets,
                              eventStore: eventStore, actions: actions)
            case .task(let task):
                TaskSheet(slug: slug, task: task, sheets: sheets, eventStore: eventStore,
                          openSession: actions.openSession)
            }
        }
    }
}

/// The task sheet a pill in a chat opens: the same one the project page's rows open.
struct PillTaskSheet: ViewModifier {
    @ObservedObject var sheets: ProjectSheets
    let project: String
    let eventStore: MantaEventStore
    let openSession: @MainActor (_ sessionId: String, _ title: String) -> Void
    let onClosed: @MainActor () -> Void

    func body(content: Content) -> some View {
        content.sheet(item: $sheets.sheet, onDismiss: {
            _ = sheets.closed()
            onClosed()
        }) { sheet in
            if case .task(let task) = sheet {
                TaskSheet(slug: project, task: task, sheets: sheets, eventStore: eventStore,
                          openSession: { openSession($0, task.title) })
            }
        }
    }
}

@MainActor
private func modelNames() -> [String: String] {
    Dictionary(ChatModelCatalog.shared.models.map { ("\($0.providerID)/\($0.id)", $0.name) },
               uniquingKeysWith: { first, _ in first })
}

private func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

@MainActor
private var recoveryOn: Bool { BoxCapabilitiesStore.shared.has(.failureRecovery) == true }

private struct WorkLogoMark: View {
    let logo: WorkLogo
    let tokens: Tokens

    private var color: Color {
        switch logo {
        case .run, .ok: return tokens.ok
        case .you: return tokens.accent
        case .wait: return tokens.warn
        case .bad: return tokens.danger
        case .queued: return tokens.tx4
        }
    }

    var body: some View {
        MantaLogoMark(size: 22)
            .overlay(alignment: .bottomTrailing) { Circle().fill(color).frame(width: 8, height: 8) }
            .accessibilityHidden(true)
    }
}

/// One row, one VoiceOver element. At accessibility sizes the time goes under the words.
private struct WorkLineRow: View {
    let row: WorkRowView
    let tokens: Tokens
    var chevron = false

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let under = typeSize.isAccessibilitySize
        HomeRow(title: row.heading,
                subtitle: [row.sub, under && !row.time.isEmpty ? row.time : nil].compactMap { $0 }.joined(separator: "\n"),
                tokens: tokens) {
            WorkLogoMark(logo: row.logo, tokens: tokens)
        } trailing: {
            if !under && !row.time.isEmpty {
                Text(row.time).font(.manta(size: Metrics.type.small)).foregroundColor(tokens.tx3)
            }
            if chevron { HomeChevron(tokens: tokens) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(row.spoken)
    }
}

/// Rows in a card; one with a task behind it opens the task sheet.
private struct WorkRowsCard: View {
    let rows: [WorkRowView]
    let sheets: ProjectSheets
    let focus: AccessibilityFocusState<String?>.Binding
    let tokens: Tokens
    var more = 0

    var body: some View {
        if !rows.isEmpty || more > 0 { card }
    }

    /// Lazy: seven days can be well over a thousand rows. Drawn as `HomeCard` is.
    private var card: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                if index > 0 { Divider() }
                if let item = row.item {
                    Button { sheets.open(OpenTask(item: item, title: row.heading), from: row.id) } label: {
                        WorkLineRow(row: row, tokens: tokens, chevron: true)
                    }
                    .buttonStyle(.plain)
                    .accessibilityFocused(focus, equals: row.id)
                } else {
                    WorkLineRow(row: row, tokens: tokens)
                }
            }
            if more > 0 {
                if !rows.isEmpty { Divider() }
                Text("and \(more) more")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                    .padding(Metrics.spacing.sp3)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.card, in: RoundedRectangle(cornerRadius: Metrics.radius.xl))
        .overlay(RoundedRectangle(cornerRadius: Metrics.radius.xl).strokeBorder(tokens.borderSubtle))
    }
}

/// A sheet's frame: title, a line under it, Done, and what scrolls.
private struct WorkSheetFrame<Content: View>: View {
    let title: String
    var note: String? = nil
    let tokens: Tokens
    @ViewBuilder var content: Content

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.spacing.sp3) {
                Text(title)
                    .font(.manta(size: Metrics.type.body, weight: .semibold))
                    .foregroundColor(tokens.tx1)
                    .accessibilityAddTraits(.isHeader)
                if let note {
                    Text(note).font(.manta(size: Metrics.type.small)).foregroundColor(tokens.tx3)
                }
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Metrics.spacing.sp4)
        }
        .background(tokens.canvas)
        .safeAreaInset(edge: .top) {
            HStack {
                Spacer()
                Button("Done") { dismiss() }.frame(minHeight: 44)
            }
            .padding(.horizontal, Metrics.spacing.sp4)
            .background(tokens.canvas)
        }
        .presentationDetents([.medium, .large])
    }
}

/// An error in one sentence, and Try again.
private struct WorkReadError: View {
    let message: String
    let tokens: Tokens
    let retry: @MainActor () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Text(message).font(.manta(size: Metrics.type.small)).foregroundColor(tokens.danger)
            HomeSecondaryButton(title: "Try again", tokens: tokens, action: retry)
        }
    }
}

struct ProjectWorkLines: View {
    let project: WorkProject
    /// Earlier as the visit began.
    let earlier: WorkEarlier?
    let sheets: ProjectSheets
    let focus: AccessibilityFocusState<String?>.Binding
    let tokens: Tokens

    var body: some View {
        let waiting = TaskWords.waiting(project.next, facts: project.facts, catalogue: [:])
        let next = TaskWords.nextLine(TaskWords.next(project.next, now: nowMs(), catalogue: [:]))
        let summary = TaskWords.earlierLine(earlier, recovery: recoveryOn)
        if waiting.count > 0 || next != nil || summary != nil {
            HomeCard(tokens: tokens) {
                if waiting.count > 0 {
                    line(.waiting, .wait, "Waiting for a free slot", TaskWords.waitingLine(waiting.count))
                }
                if let next {
                    if waiting.count > 0 { Divider() }
                    line(.next, .queued, "Next", next)
                }
                if let summary {
                    if waiting.count > 0 || next != nil { Divider() }
                    line(.earlier, .ok, "Earlier", summary)
                }
            }
        }
    }

    private func line(_ which: ProjectLine, _ logo: WorkLogo, _ title: String, _ detail: String) -> some View {
        Button { sheets.open(which) } label: {
            HomeRow(title: title, subtitle: detail, tokens: tokens) {
                WorkLogoMark(logo: logo, tokens: tokens)
            } trailing: {
                HomeChevron(tokens: tokens)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(title), \(detail)")
        }
        .buttonStyle(.plain)
        .accessibilityFocused(focus, equals: "line:\(which.rawValue)")
    }
}

private struct WorkListSheet: View {
    let line: ProjectLine
    let slug: String
    @ObservedObject var model: HomeModel
    @ObservedObject var sheets: ProjectSheets
    let eventStore: MantaEventStore
    let actions: HomeActions

    @Environment(\.colorScheme) private var colorScheme
    @ObservedObject private var catalogue = ChatModelCatalog.shared
    @AccessibilityFocusState private var focus: String?
    @State private var range = ActivityRange.look
    @State private var rows: [WorkRowView]?
    @State private var error: String?
    @State private var reads = OneReadAtATime<ActivityRange, [WorkActivityRow]>()

    private var tokens: Tokens { Tokens.scheme(colorScheme) }
    private var since: Double? { model.earlier?.since }

    var body: some View {
        frame
            .sheet(item: $sheets.nested, onDismiss: { focus = sheets.nestedFrom }) { task in
                TaskSheet(slug: slug, task: task, sheets: sheets, eventStore: eventStore,
                          openSession: actions.openSession)
            }
            .task { catalogue.loadIfNeeded() }
    }

    @ViewBuilder
    private var frame: some View {
        let next = model.project?.next
        switch line {
        case .waiting:
            let waiting = TaskWords.waiting(next, facts: model.project?.facts ?? SentenceFacts(), catalogue: modelNames())
            WorkSheetFrame(title: "Waiting for a free slot", note: TaskWords.waitingNote(waiting.count), tokens: tokens) {
                WorkRowsCard(rows: waiting.rows, sheets: sheets, focus: $focus, tokens: tokens,
                             more: waiting.count - waiting.rows.count)
            }
        case .next:
            WorkSheetFrame(title: "Next", tokens: tokens) {
                WorkRowsCard(rows: TaskWords.next(next, now: nowMs(), catalogue: modelNames()),
                             sheets: sheets, focus: $focus, tokens: tokens)
            }
        case .earlier:
            WorkSheetFrame(title: "Earlier", tokens: tokens) {
                Picker("Show activity since", selection: $range) {
                    ForEach(ActivityRange.allCases) { r in
                        Text(TaskWords.rangeLabel(r, lastLookedAt: model.project?.lastLookedAt, since: since)).tag(r)
                    }
                }
                .pickerStyle(.menu)
                if let error {
                    WorkReadError(message: error, tokens: tokens) {
                        self.error = nil
                        load()
                    }
                }
                if let rows {
                    WorkRowsCard(rows: rows, sheets: sheets, focus: $focus, tokens: tokens)
                } else if error == nil {
                    ProgressView().accessibilityLabel("Loading").frame(maxWidth: .infinity)
                }
            }
            .modifier(ProjectChanges(eventStore: eventStore, slug: slug) { load() })
            .task(id: range) {
                rows = nil
                error = nil
                load()
            }
        }
    }

    private func load() {
        reads.ask(range, read: { asked in
            let after = TaskWords.rangeStart(asked, since: since, now: nowMs())
            return try await MantaAPIClient.live().workActivity(slug, after: after)
        }, deliver: { result in
            switch result {
            case .success(let read):
                rows = TaskWords.earlier(read, now: nowMs(), recovery: recoveryOn)
                error = nil
            case .failure(let failure):
                error = "Couldn’t load earlier activity: \(HomeErrors.words(failure))"
            }
        })
    }
}

/// Calls `changed` when this project's work changed, or events may have been missed: a second after the last
/// such hint, as the desktop does.
private struct ProjectChanges: ViewModifier {
    let eventStore: MantaEventStore
    let slug: String
    let changed: @MainActor () -> Void

    @Environment(\.scenePhase) private var scenePhase
    @State private var registration: MantaRawFrameRegistration?
    @State private var waiting: Task<Void, Never>?

    func body(content: Content) -> some View {
        content
            .onAppear {
                guard registration == nil else { return }
                registration = eventStore.addRawFrameHandler(kinds: ["work.changed"]) { frame in
                    // A hint that can't be read may be about this project.
                    let hint = (try? frame.decodedPayload(WorkHint.self)) ?? WorkHint()
                    if hint.concerns(slug) { soon() }
                }
            }
            .onDisappear {
                if let registration { eventStore.removeRawFrameHandler(registration) }
                registration = nil
                waiting?.cancel()
            }
            .onReceive(eventStore.$connectionState.dropFirst()) { state in
                if state == .connected { soon() }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { soon() }
            }
    }

    private func soon() {
        waiting?.cancel()
        waiting = Task {
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            changed()
        }
    }
}

struct TaskSheet: View {
    let slug: String
    let task: OpenTask
    let sheets: ProjectSheets
    let eventStore: MantaEventStore
    let openSession: @MainActor (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @EnvironmentObject private var navigator: MantaNavigator
    @ObservedObject private var catalogue = ChatModelCatalog.shared
    @State private var data: WorkItem?
    @State private var readError: String?
    @State private var actionError: String?
    @State private var done: String?
    @State private var busy = false
    @State private var confirmingDrop = false

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        WorkSheetFrame(title: data.map { TaskWords.heading($0.item.number, $0.item.title) } ?? task.title,
                       note: data.flatMap { TaskWords.startedLine($0, now: nowMs()) }, tokens: tokens) {
            if let readError {
                WorkReadError(message: readError, tokens: tokens) {
                    self.readError = nil
                    Task { await load() }
                }
            }
            if let data {
                details(data)
            } else if readError == nil {
                ProgressView().accessibilityLabel("Loading").frame(maxWidth: .infinity)
            }
        }
        .modifier(WorkRefresh(eventStore: eventStore) { await load() })
        .task {
            catalogue.loadIfNeeded()
            await load()
        }
        // A system alert: it grows with the text size.
        .alert("Drop this task?", isPresented: $confirmingDrop) {
            Button("Drop", role: .destructive) { act(.drop) }
            Button("Cancel", role: .cancel) {}
        } message: {
            if let item = data?.item {
                Text("\(TaskWords.heading(item.number, item.title)) is closed and won’t run again.")
            }
        }
    }

    @ViewBuilder
    private func details(_ data: WorkItem) -> some View {
        let pill = TaskWords.pill(data)
        HStack(spacing: Metrics.spacing.sp2) {
            WorkLogoMark(logo: pill.logo, tokens: tokens)
            Text(pill.label).font(.manta(size: Metrics.type.body, weight: .semibold)).foregroundColor(tokens.tx1)
        }
        .accessibilityElement(children: .combine)
        ForEach(TaskWords.facts(data, now: nowMs(), catalogue: modelNames()), id: \.label) { fact in
            VStack(alignment: .leading, spacing: Metrics.spacing.spPx) {
                Text(fact.label).font(.manta(size: Metrics.type.small)).foregroundColor(tokens.tx3)
                Text(fact.note.map { "\(fact.value) (\($0))" } ?? fact.value)
                    .font(.manta(size: Metrics.type.body)).foregroundColor(tokens.tx1)
            }
            .accessibilityElement(children: .combine)
        }
        if let failure = data.failure {
            Text(WorkWords.failureReason(failure.endReason, durationMs: failure.durationMs) ?? "Didn’t finish")
                .font(.manta(size: Metrics.type.small)).foregroundColor(tokens.danger)
            ForEach(TaskWords.failureActions(failure), id: \.self) { action in
                HomeSecondaryButton(title: action.title, tokens: tokens,
                                    disabled: action != .reconnect && (busy || done != nil)) {
                    switch action {
                    case .drop: confirmingDrop = true
                    case .reconnect:
                        sheets.leave { navigator.open(.settings(section: "accounts")) }
                    case .resume, .runAgain: act(action)
                    }
                }
            }
        }
        if let done {
            Text(done).font(.manta(size: Metrics.type.small)).foregroundColor(tokens.tx2)
        }
        if let actionError {
            Text(actionError).font(.manta(size: Metrics.type.small)).foregroundColor(tokens.danger)
        }
        HomeSectionTitle(text: "History", tokens: tokens)
        HomeCard(tokens: tokens) {
            ForEach(Array(TaskWords.history(data, now: nowMs(), catalogue: modelNames(), recovery: recoveryOn).enumerated()),
                    id: \.element.id) { index, row in
                if index > 0 { Divider() }
                WorkLineRow(row: row, tokens: tokens)
            }
        }
        if let run = TaskWords.sessionRun(data) {
            HomeSecondaryButton(title: "Open \(TaskWords.agent(of: data)?.name ?? "the agent")’s session",
                                tokens: tokens, disabled: busy) { open(run) }
        }
        if let from = data.header.startedFrom {
            HomeSecondaryButton(title: "Show where it started", tokens: tokens) {
                sheets.leave {
                    navigator.open(.message(sessionID: from.sessionId, messageID: from.messageId, partID: nil))
                }
            }
        }
    }

    private func load() async {
        do {
            data = try await MantaAPIClient.live().workItem(task.item, project: slug)
            readError = nil
        } catch {
            if Task.isCancelled { return }
            readError = "Couldn’t load this task: \(HomeErrors.words(error))"
        }
    }

    private func act(_ action: FailureAction) {
        guard let item = data?.item, !busy else { return }
        busy = true
        actionError = nil
        Task {
            do {
                let queued = try await MantaAPIClient.live().workAct(action, item: item.id, project: slug)
                let name = "#\(item.number)"
                switch action {
                case .resume:
                    done = queued ? "\(name) is queued to pick up where it left off."
                        : "\(name) is picking up where it left off."
                case .drop: done = "\(name) was dropped."
                default: done = "\(name) is queued to run again."
                }
                await load()
            } catch {
                actionError = HomeErrors.words(error)
            }
            busy = false
        }
    }

    private func open(_ run: (jobId: String, sessionId: String)) {
        busy = true
        actionError = nil
        Task {
            do {
                try await MantaAPIClient.live().openRunSession(jobId: run.jobId)
                sheets.leave { openSession(run.sessionId) }
            } catch {
                actionError = HomeErrors.words(error)
            }
            busy = false
        }
    }
}
