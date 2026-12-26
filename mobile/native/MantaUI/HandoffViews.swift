import SwiftUI
import MessagingUI

// ===========================================================================
// Handoff — the iOS surfaces (one-conversation spec 2026-12-25 §4; mockup
// docs/screens/handoff/proposal.html).
//
//   HandoffStateRow         the row at the end of the thread: suggested (with
//                           "Hand off"), waiting, running, failed
//   HandoffCarriedContextCard  the armed "carried-over context" (older box)
//   HandoffThreadRow        "Handoff · Show message" where the conversation
//                           continued
//   HandoffNoticeRow        "Continued from …" at the top of a successor
//   HandoffModeRow          the auto / suggest / off control (overflow sheet)
//   HandoffPreviousSection  "Previous sessions" (overflow sheet)
//   PreviousSessionScreen   a predecessor opened read-only, with a
//                           "Back to current" bar in place of the composer
//
// What a row says comes from the box; this file only draws it.
// ===========================================================================

// MARK: - The row at the end of the thread

struct HandoffStateRow: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let state: HandoffThreadState
    let tokens: Tokens
    /// "Hand off" on a suggestion. nil only in a cell that is measured, never tapped: a surface without it has no
    /// suggestion to show.
    var onHandOff: ((String) -> Void)? = nil

    var body: some View {
        Group {
            switch state.state {
            case .suggested: suggested
            case .waiting: working(HandoffWords.waiting)
            case .running: working(HandoffWords.running)
            case .failed: failed
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("handoff-state-\(state.state.rawValue)")
    }

    private var suggested: some View {
        ThreadLine(tokens: tokens) {
            HStack(spacing: Metrics.spacing.sp2) {
                Text(HandoffWords.suggestion)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx2)
                Button { onHandOff?(state.id) } label: {
                    Text(HandoffWords.handOff)
                        .font(.manta(size: Metrics.type.xs, weight: .semibold))
                        .foregroundColor(tokens.tx1)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, Metrics.spacing.sp2)
                        .padding(.vertical, Metrics.spacing.sp1)
                        .background(tokens.card, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
                        .overlay(RoundedRectangle(cornerRadius: Metrics.radius.md).strokeBorder(tokens.borderSubtle))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("handoff-hand-off")
            }
        }
    }

    private func working(_ words: String) -> some View {
        ThreadLine(tokens: tokens, rule: tokens.accent.opacity(0.55)) {
            HStack(spacing: Metrics.spacing.sp2) {
                logo
                Text(words)
                    .font(.manta(size: Metrics.type.small, weight: .medium))
                    .foregroundColor(tokens.tx2)
            }
        }
    }

    /// The logo breathes while the handoff is on its way; still under Reduce Motion.
    @ViewBuilder
    private var logo: some View {
        if reduceMotion {
            MantaLogoMark(size: 16).accessibilityHidden(true)
        } else {
            MantaLogoMark(size: 16)
                .phaseAnimator([false, true]) { mark, dim in
                    mark.opacity(dim ? 0.4 : 1).scaleEffect(dim ? 0.9 : 1)
                } animation: { _ in .easeInOut(duration: 0.9) }
                .accessibilityHidden(true)
        }
    }

    private var failed: some View {
        ThreadLine(tokens: tokens) {
            Text("\(Text(HandoffWords.failedLead).foregroundStyle(tokens.danger).fontWeight(.medium))\(HandoffWords.failedRest(state.reason))")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx2)
        }
    }
}

// MARK: - Carried-over context (older box)

/// The armed successor's held handoff text: delivered together with the next
/// message the chat accepts, so the user sees what is about to ride along.
struct HandoffCarriedContextCard: View {
    @ObservedObject var store: HandoffStore
    let text: String
    let tokens: Tokens

    private var key: String { "armed:" + store.sessionId }

    var body: some View {
        let expanded = store.isExpanded(key)
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Carried-over context")
                    .font(.manta(size: Metrics.type.small, weight: .semibold))
                    .foregroundColor(tokens.tx1)
                Text("Sent with the next message.")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx4)
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            MantaProse(text: HandoffCardLogic.visibleText(text, expanded: expanded), tokens: tokens)
            if HandoffCardLogic.isCollapsible(text) {
                Button { store.toggleExpanded(key) } label: {
                    Text(expanded ? "Show less" : "Show more")
                        .font(.manta(size: Metrics.type.xs, weight: .semibold))
                        .foregroundColor(tokens.accentTx)
                        .padding(.horizontal, Metrics.spacing.sp3)
                        .frame(minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.vertical, Metrics.spacing.sp2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .stroke(tokens.borderSubtle, lineWidth: Metrics.spacing.spPx)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("handoff-carried-context")
    }
}

// MARK: - In the thread

/// A thin centred line across the transcript, with `label` in the middle.
struct ThreadLine<Middle: View>: View {
    let tokens: Tokens
    /// nil: the thread's quiet line.
    var rule: Color? = nil
    @ViewBuilder let label: Middle

    var body: some View {
        HStack(spacing: Metrics.spacing.sp3) {
            line
            label
                .font(.manta(size: Metrics.type.xs))
                .foregroundColor(tokens.tx3)
                .fixedSize(horizontal: false, vertical: true)
                .multilineTextAlignment(.center)
                .layoutPriority(1)
            line
        }
        .frame(maxWidth: .infinity, minHeight: 28)
    }

    private var line: some View {
        Rectangle().fill(rule ?? tokens.borderSubtle).frame(height: Metrics.spacing.spPx)
    }
}

/// "Handoff · Show message": the text the conversation continued with, in a sheet. Plain "Handoff" when no
/// message holds it.
struct HandoffThreadRow: View {
    let row: TranscriptHandoffRow
    let tokens: Tokens
    @State private var showMessage = false

    var body: some View {
        if let text = row.text {
            Button { showMessage = true } label: {
                ThreadLine(tokens: tokens) { Text("Handoff · \(Text("Show message").underline())") }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("handoff-row")
            .sheet(isPresented: $showMessage) {
                HandoffMessageSheet(text: text, tokens: tokens)
            }
        } else {
            ThreadLine(tokens: tokens) { Text("Handoff") }
                .accessibilityIdentifier("handoff-row")
        }
    }
}

struct HandoffMessageSheet: View {
    let text: String
    let tokens: Tokens

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                MantaProse(text: text, tokens: tokens)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, Metrics.spacing.sp3)
            }
            .background(tokens.canvas.ignoresSafeArea())
            .navigationTitle("Handoff message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("Close")
                }
            }
        }
        .presentationDetents([.fraction(0.78), .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("handoff-message-sheet")
    }
}

// MARK: - Notice

struct HandoffNoticeRow: View {
    let notice: HandoffPrevious.Notice
    let tokens: Tokens
    let onView: () -> Void

    var body: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "arrow.turn.down.right")
                .font(.system(size: Metrics.type.xs, weight: .semibold))
                .foregroundColor(tokens.tx4)
            Text(notice.text)
                .font(.manta(size: Metrics.type.xs))
                .foregroundColor(tokens.tx3)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 0)
            Button(action: onView) {
                Text("View previous")
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.accentTx)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("handoff-view-previous")
        }
        .frame(height: 28)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("handoff-notice")
    }
}

// MARK: - Overflow-sheet rows

/// The auto / suggest / off control. Hidden until the box has answered
/// `config:get` — a control with no value to show is not drawn.
struct HandoffModeRow: View {
    @ObservedObject var store: HandoffStore

    var body: some View {
        if let mode = store.mode {
            VStack(alignment: .leading, spacing: 6) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Handoff")
                    Text(mode.caption)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Picker("Handoff mode", selection: Binding(get: { mode }, set: { store.setMode($0) })) {
                    ForEach(HandoffMode.allCases) { option in
                        Text(option.label).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("handoff-mode-picker")
                if let error = store.modeError {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("handoff-mode-error")
                }
            }
            .accessibilityIdentifier("handoff-mode")
        }
    }
}

/// "Previous sessions": the predecessor chain plus a branch origin, newest first.
struct HandoffPreviousSection: View {
    @ObservedObject var store: HandoffStore
    let onOpen: (HandoffPreviousEntry) -> Void

    var body: some View {
        if !store.listedPrevious.isEmpty {
            Section("Previous sessions") {
                ForEach(store.listedPrevious) { entry in
                    Button { onOpen(entry) } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(store.label(for: entry))
                                    .lineLimit(1)
                                if entry.deleted {
                                    Text("Deleted")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("handoff-previous-row")
                }
            }
        }
    }
}

// MARK: - A previous session, read-only

/// A navigation value for opening a predecessor (or a branch origin) read-only.
struct PreviousSessionRoute: Hashable {
    let sessionId: String
    let title: String
}

/// A predecessor's transcript with no composer: a "Back to current" bar sits
/// where the composer is. Read-only by construction (a read-only store, inert
/// cards), and a session that no longer exists says so instead of showing a
/// blank screen.
struct PreviousSessionScreen: View {
    let route: PreviousSessionRoute
    let tokens: Tokens
    @Binding var path: NavigationPath
    @StateObject private var store: ChatSessionStore
    /// False until `start()` has run: the store reports `loading == false` before
    /// it has begun, which would flash the "nothing to show" state first.
    @State private var didStart = false
    @State private var scrollPosition = TiledScrollPosition(
        autoScrollsToBottomOnAppend: true,
        scrollsToBottomOnReplace: true
    )

    init(route: PreviousSessionRoute, eventStore: MantaEventStore, capabilities: BoxCapabilitiesStore, api: MantaAPIClient, tokens: Tokens, path: Binding<NavigationPath>) {
        self.route = route
        self.tokens = tokens
        self._path = path
        _store = StateObject(wrappedValue: ChatSessionStore(
            sessionId: route.sessionId,
            eventStore: eventStore,
            api: api,
            isReadOnly: true,
            capabilities: capabilities
        ))
    }

    var body: some View {
        content
            .background(tokens.canvas.ignoresSafeArea())
            .navigationTitle(route.title)
            .navigationBarTitleDisplayMode(.inline)
            .mantaNavigationBarBackground(tokens)
            .safeAreaInset(edge: .bottom, spacing: 0) { backBar }
            .onAppear {
                store.start()
                didStart = true
            }
            .onDisappear { store.stop() }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("previous-session-scene")
    }

    @ViewBuilder
    private var content: some View {
        if !didStart || store.loading {
            ChatLoadingSkeleton()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if store.loadFailed || store.rows.isEmpty {
            VStack(spacing: Metrics.spacing.sp2) {
                Image(systemName: "tray")
                    .font(.system(size: Metrics.type.display))
                    .foregroundColor(tokens.tx4)
                Text("Nothing to show")
                    .font(.manta(size: Metrics.type.body, weight: .semibold))
                    .foregroundColor(tokens.tx1)
                Text("This session was deleted, or the box can't be reached.")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx4)
                    .multilineTextAlignment(.center)
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityIdentifier("previous-session-deleted")
        } else {
            TranscriptListView(
                store: store,
                tokens: tokens,
                bottomInset: 0,
                scrollPosition: $scrollPosition,
                onPointsFromBottom: nil,
                header: { Color.clear.frame(height: 0.5) }
            )
            .environment(\.transcriptCardActions, TranscriptCardActions.readOnly())
        }
    }

    private var backBar: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "lock")
                .font(.system(size: Metrics.type.xs, weight: .semibold))
                .foregroundColor(tokens.tx4)
            Text("Previous session — read-only")
                .font(.manta(size: Metrics.type.xs))
                .foregroundColor(tokens.tx3)
                .lineLimit(1)
            Spacer(minLength: 0)
            Button {
                if !path.isEmpty { path.removeLast() }
            } label: {
                Text("Back to current")
                    .font(.manta(size: Metrics.type.small, weight: .semibold))
                    .foregroundColor(tokens.onAccent)
                    .padding(.horizontal, Metrics.spacing.sp3)
                    .padding(.vertical, Metrics.spacing.sp2)
                    .background(tokens.accentSolid, in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("handoff-back-to-current")
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
        .background(tokens.panel)
        .overlay(alignment: .top) {
            Rectangle().fill(tokens.borderSubtle).frame(height: Metrics.spacing.spPx)
        }
    }
}
