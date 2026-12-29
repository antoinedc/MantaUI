import Combine
import SwiftUI
import UIKit

// ===========================================================================
// The cards under a reply (iPhone parity P5): an artifact that was delivered
// (Home's own row and its one button) and a routine that was created or updated,
// with the routine's read-only sheet. The words and the matching are in
// RoutineCardModels.swift and ArtifactMatch.swift.
// ===========================================================================

/// The artifacts of the project whose conversation is on screen, read again on the box's `artifacts.changed` hint.
/// A failed read keeps the rows already shown: the cards are a second way to what Ready and Artifacts list.
@MainActor
final class ReplyArtifactsStore: ObservableObject {
    @Published private(set) var rows: [ReadyArtifact] = []
    private var slug: String?
    private var registration: MantaRawFrameRegistration?

    func watch(slug: String?, eventStore: MantaEventStore) {
        guard slug != self.slug else { return }
        self.slug = slug
        rows = []
        if registration == nil {
            registration = eventStore.addRawFrameHandler(kinds: ["artifacts.changed"]) { [weak self] _ in
                Task { @MainActor in await self?.refresh() }
            }
        }
        Task { await refresh() }
    }

    func refresh() async {
        guard let slug else { return }
        guard let page = try? await MantaAPIClient.live().artifactsAll(project: slug, before: nil),
              slug == self.slug else { return }
        if page.rows != rows { rows = page.rows }
    }
}

/// The routines the transcript's cards name: what the box says of each, and what a press of Run now did.
@MainActor
final class RoutineCardStore: ObservableObject {
    struct Opened: Identifiable, Equatable {
        let ref: RoutineToolRef
        let id: String
    }

    @Published private(set) var details: [String: RoutineDetailInfo] = [:]
    @Published private(set) var gone: Set<String> = []
    @Published private(set) var loadErrors: [String: String] = [:]
    @Published private(set) var notes: [String: String] = [:]
    @Published private(set) var errors: [String: String] = [:]
    @Published private(set) var busy: Set<String> = []
    /// The routine whose sheet is up.
    @Published var opened: Opened?
    /// Sent just before a routine's details are first drawn, which makes its card taller.
    let firstLoads = PassthroughSubject<Void, Never>()
    private var registration: MantaRawFrameRegistration?

    func watch(eventStore: MantaEventStore) {
        guard registration == nil else { return }
        registration = eventStore.addRawFrameHandler(kinds: ["routines.updated"]) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                for id in Array(self.details.keys) { await self.load(id) }
            }
        }
    }

    func load(_ id: String) async {
        do {
            let detail = try await MantaAPIClient.live().routineDetail(id: id)
            if details[id] == nil { firstLoads.send() }
            details[id] = detail
            loadErrors[id] = nil
            gone.remove(id)
        } catch {
            if RoutineWords.isGone(error) {
                gone.insert(id)
                loadErrors[id] = RoutineWords.goneMessage
            } else {
                loadErrors[id] = HomeErrors.words(error)
            }
        }
    }

    func runNow(_ id: String, name: String) async {
        if busy.contains(id) { return }
        busy.insert(id)
        defer { busy.remove(id) }
        notes[id] = nil
        errors[id] = nil
        do {
            let result = try await MantaAPIClient.live().routineRunNow(id: id)
            let words = RoutineWords.queued(name: name, alreadyQueued: result.alreadyQueued == true)
            notes[id] = words
            UIAccessibility.post(notification: .announcement, argument: words)
            await load(id)
        } catch {
            if RoutineWords.isGone(error) { gone.insert(id) }
            let words = RoutineWords.runNowFailed(HomeErrors.words(error))
            errors[id] = words
            UIAccessibility.post(notification: .announcement, argument: words)
        }
    }
}

/// What the cards in a chat's transcript act through. One per chat screen, so it outlives recycled cells; unset on a
/// read-only surface, whose cards then have no buttons.
@MainActor
final class ReplyCardsContext: ObservableObject {
    let artifacts = ArtifactPresser()
    let routines = RoutineCardStore()
    let delivered = ReplyArtifactsStore()
}

private struct ReplyCardsKey: EnvironmentKey {
    static let defaultValue: ReplyCardsContext? = nil
}

extension EnvironmentValues {
    var replyCards: ReplyCardsContext? {
        get { self[ReplyCardsKey.self] }
        set { self[ReplyCardsKey.self] = newValue }
    }
}

/// The chat screen's side of the cards: which project's artifacts to read, and the screens their buttons open.
struct ReplyCardsHost: ViewModifier {
    let context: ReplyCardsContext
    let eventStore: MantaEventStore
    /// The chat's tmux window, once found.
    let tmuxSession: String?
    let windowIndex: Int?
    /// The project the box names this session the conversation of; wins over what was opened from a project.
    let boxSlug: String?
    let modelNames: [String: String]
    let tokens: Tokens
    let onArtifacts: @MainActor ([ReadyArtifact]) -> Void

    func body(content: Content) -> some View {
        content
            .onChange(of: windowIndex, initial: true) { _, _ in watch() }
            .onChange(of: boxSlug) { _, _ in watch() }
            .onReceive(context.delivered.$rows) { onArtifacts($0) }
            .modifier(ArtifactPresentations(actions: context.artifacts, tokens: tokens))
            .modifier(RoutineSheetHost(routines: context.routines, modelNames: modelNames, tokens: tokens))
    }

    /// Only the conversation opened as a project's own draws that project's artifacts.
    private func watch() {
        context.routines.watch(eventStore: eventStore)
        var slug = boxSlug
        if slug == nil, let tmuxSession, let windowIndex {
            slug = ProjectConversations.shared.slug(box: KeychainCredentialStore.shared.boxId ?? "",
                                                    tmuxSession: tmuxSession, windowIndex: windowIndex)
        }
        context.delivered.watch(slug: slug, eventStore: eventStore)
    }
}

private struct RoutineSheetHost: ViewModifier {
    @ObservedObject var routines: RoutineCardStore
    let modelNames: [String: String]
    let tokens: Tokens

    func body(content: Content) -> some View {
        content.sheet(item: $routines.opened) { opened in
            RoutineSheet(opened: opened, modelNames: modelNames, routines: routines, tokens: tokens) {
                routines.opened = nil
            }
        }
    }
}

struct ArtifactReplyCard: View {
    let row: ReadyArtifact
    let tokens: Tokens
    @Environment(\.replyCards) private var context

    var body: some View {
        if let context {
            HomeCard(tokens: tokens) {
                ArtifactRowView(row: row, showProject: false, actions: context.artifacts, tokens: tokens,
                                onSeen: { await context.delivered.refresh() }, stacksWhenLarge: true)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("reply-artifact-card")
        }
    }
}

struct RoutineReplyCard: View {
    let ref: RoutineToolRef
    let tokens: Tokens
    @Environment(\.replyCards) private var context

    var body: some View {
        if let context {
            RoutineCardLive(ref: ref, tokens: tokens, routines: context.routines)
        } else {
            RoutineCardBody(ref: ref, routine: nil, tokens: tokens) { EmptyView() }
        }
    }
}

private struct RoutineCardLive: View {
    let ref: RoutineToolRef
    let tokens: Tokens
    @ObservedObject var routines: RoutineCardStore
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let id = ref.routineId
        let routine = id.flatMap { routines.details[$0]?.routine }
        RoutineCardBody(ref: ref, routine: routine, tokens: tokens) {
            // A deleted routine keeps its card and loses its buttons.
            if let id, !routines.gone.contains(id) {
                buttons(id: id, name: routine?.name ?? ref.name ?? "Routine")
            }
            if let id {
                if let note = routines.notes[id] { line(note, tokens.tx3) }
                if let error = routines.errors[id] { line(error, tokens.danger) }
            }
        }
        .task(id: id) {
            if let id { await routines.load(id) }
        }
    }

    private func buttons(id: String, name: String) -> some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: Metrics.spacing.sp2))
            : AnyLayout(HStackLayout(spacing: Metrics.spacing.sp2))
        return layout {
            HomeSecondaryButton(title: "Open routine", tokens: tokens) {
                routines.opened = RoutineCardStore.Opened(ref: ref, id: id)
            }
            HomeSecondaryButton(title: "Run now", icon: "play.fill", tokens: tokens, disabled: routines.busy.contains(id)) {
                Task { await routines.runNow(id, name: name) }
            }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.bottom, Metrics.spacing.sp3)
    }

    private func line(_ text: String, _ color: Color) -> some View {
        Text(text)
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(color)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp2)
    }
}

private struct RoutineCardBody<Actions: View>: View {
    let ref: RoutineToolRef
    let routine: RoutineInfo?
    let tokens: Tokens
    @ViewBuilder var actions: Actions

    var body: some View {
        let content = RoutineCardContent(ref: ref, routine: routine, now: Date().timeIntervalSince1970 * 1000)
        HomeCard(tokens: tokens) {
            HStack(spacing: Metrics.spacing.sp3) {
                Image(systemName: "calendar.badge.clock")
                    .foregroundColor(tokens.accent)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: Metrics.spacing.spPx) {
                    Text(content.kicker)
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx3)
                    Text(content.title)
                        .font(.manta(size: Metrics.type.body, weight: .semibold))
                        .foregroundColor(tokens.tx1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(Metrics.spacing.sp3)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)

            RoutineFacts(facts: [
                ("When", content.when), ("Folder", content.folder), ("Tell you", content.tellYou),
                ("Starts knowing", content.startsKnowing),
            ], tokens: tokens)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp3)

            actions
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("reply-routine-card")
    }
}

/// Label and value pairs; a fact with no value is not drawn.
private struct RoutineFacts: View {
    let facts: [(String, String?)]
    let tokens: Tokens
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric private var labelWidth: CGFloat = 84

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            ForEach(facts.filter { $0.1 != nil }, id: \.0) { label, value in
                let layout = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Metrics.spacing.sp2))
                layout {
                    Text(label)
                        .foregroundColor(tokens.tx3)
                        .frame(width: typeSize.isAccessibilitySize ? nil : labelWidth, alignment: .leading)
                    Text(value ?? "")
                        .foregroundColor(tokens.tx2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .font(.manta(size: Metrics.type.small))
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// The routine to read and run. Changing it is Manta's or the desktop's.
struct RoutineSheet: View {
    let opened: RoutineCardStore.Opened
    /// Model key → the name it is shown under.
    let modelNames: [String: String]
    @ObservedObject var routines: RoutineCardStore
    let tokens: Tokens
    let onClose: () -> Void

    var body: some View {
        let id = opened.id
        let detail = routines.details[id]
        let now = Date().timeIntervalSince1970 * 1000
        let content = RoutineCardContent(ref: opened.ref, routine: detail?.routine, now: now)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.spacing.sp3) {
                    if routines.gone.contains(id) {
                        Text(RoutineWords.goneMessage).foregroundColor(tokens.danger)
                    } else if let detail {
                        loaded(detail, content: content, now: now)
                    } else if let error = routines.loadErrors[id] {
                        Text(error).foregroundColor(tokens.danger)
                        HomeSecondaryButton(title: "Try again", tokens: tokens) {
                            Task { await routines.load(id) }
                        }
                    } else {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                }
                .font(.manta(size: Metrics.type.small))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Metrics.spacing.sp4)
            }
            .background(tokens.canvas)
            .navigationTitle(content.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onClose)
                }
            }
        }
        .task { await routines.load(id) }
    }

    @ViewBuilder
    private func loaded(_ detail: RoutineDetailInfo, content: RoutineCardContent, now: Double) -> some View {
        let routine = detail.routine
        Text(content.when).foregroundColor(tokens.tx3)
        if let error = routines.loadErrors[routine.id] {
            Text(error).foregroundColor(tokens.danger)
            HomeSecondaryButton(title: "Try again", tokens: tokens) {
                Task { await routines.load(routine.id) }
            }
        }
        HomeCard(tokens: tokens) {
            RoutineFacts(facts: [
                ("Folder", content.folder), ("Tell you", content.tellYou), ("Model", modelName(routine.model)),
            ], tokens: tokens)
            .padding(Metrics.spacing.sp3)
        }
        HomeSectionTitle(text: "Instructions", tokens: tokens)
        HomeCard(tokens: tokens) {
            Text(routine.prompt ?? "")
                .foregroundColor(tokens.tx1)
                .textSelection(.enabled)
                .padding(Metrics.spacing.sp3)
        }
        HomeSectionTitle(text: "Runs", tokens: tokens)
        HomeCard(tokens: tokens) {
            if detail.runs.isEmpty {
                Text("No runs yet.").foregroundColor(tokens.tx3).padding(Metrics.spacing.sp3)
            }
            ForEach(Array(detail.runs.enumerated()), id: \.element.id) { index, run in
                if index > 0 { Divider() }
                VStack(alignment: .leading, spacing: Metrics.spacing.spPx) {
                    Text(RoutineWords.runLine(run, now: now)).foregroundColor(tokens.tx1)
                    let note = RoutineWords.runDetail(run)
                    if !note.isEmpty { Text(note).foregroundColor(tokens.tx3) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Metrics.spacing.sp3)
                .accessibilityElement(children: .combine)
            }
        }
        HomeSecondaryButton(title: "Run now", icon: "play.fill", tokens: tokens,
                            disabled: routines.busy.contains(routine.id)) {
            Task { await routines.runNow(routine.id, name: routine.name) }
        }
        .frame(maxWidth: .infinity)
        if let note = routines.notes[routine.id] { Text(note).foregroundColor(tokens.tx3) }
        if let error = routines.errors[routine.id] { Text(error).foregroundColor(tokens.danger) }
    }

    /// The model's name and variant, or "Model not set" when the routine names none.
    private func modelName(_ model: RoutineInfo.Model?) -> String {
        guard let model else { return WorkWords.modelLabel(nil) }
        let key = "\(model.providerID)/\(model.modelID)"
        let name = WorkWords.modelLabel(key, catalogue: modelNames)
        return model.variant.map { "\(name) · \($0)" } ?? name
    }
}
