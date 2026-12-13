import SwiftUI

// ===========================================================================
// Background messages — the native views (spec §4).
//
//  - `BackgroundDisclosureView`: ONE compact card beside the other chat cards,
//    only when the box has receipts. Collapsed it names the newest receipt and —
//    even collapsed — how many failed; opened it lists the history newest first
//    (older pages load as the end comes into view), each row opening its original
//    text. Native `DisclosureGroup`, the chat-card surface: no new component.
//  - `TranscriptBackgroundRow`: a prompt the box CONFIRMED came from a background
//    source, drawn in the transcript as one compact disclosure instead of a
//    speech bubble. Its "expanded" state lives in `TranscriptExpansionStore`
//    (a recycled cell would forget a `@State`), like the long-prompt toggle.
//
// Presentation only: every word is `BackgroundWords`, every decision the pure
// `BackgroundHistoryState`. The list is a bounded, lazily-built stack — never a
// nested transcript list.
// ===========================================================================

// MARK: - Disclosure card

struct BackgroundDisclosureView: View {
    @ObservedObject var store: BackgroundReceiptsStore
    let tokens: Tokens
    /// The session list's orphan section: rows are grouped under their project.
    var groupsByProject = false
    var identifier = "background-card"

    @State private var expanded = false

    var body: some View {
        let state = store.state
        if state.hasContent {
            card(state)
        } else if state.showsStandaloneError {
            standaloneError(state)
        }
    }

    // MARK: Card

    private func card(_ state: BackgroundHistoryState) -> some View {
        let header = BackgroundHeader(items: state.items, failed: state.failed)
        return DisclosureGroup(isExpanded: $expanded) {
            list(state)
                .padding(.top, Metrics.spacing.sp2)
        } label: {
            headerLabel(header)
        }
        .tint(tokens.tx3)
        .chatCardSurface(tokens, tint: header.failed > 0 ? tokens.danger : nil, identifier: identifier)
        // Opening is a moment the history may have moved without a hint reaching this device.
        .onChange(of: expanded) { _, open in
            if open { Task { await store.refresh() } }
        }
    }

    private func headerLabel(_ header: BackgroundHeader) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            HStack(spacing: Metrics.spacing.sp2) {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.system(size: Metrics.type.small, weight: .semibold))
                    .foregroundColor(header.failed > 0 ? tokens.danger : tokens.accent)
                Text("Background")
                    .font(.manta(size: Metrics.type.small, weight: .semibold))
                    .foregroundColor(tokens.tx1)
            }
            if let newest = header.newest, let summary = header.summaryLine {
                Text(withAge(summary, newest))
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(newest.isFailure ? tokens.danger : tokens.tx3)
                    .lineLimit(2)
            }
            if let failure = header.shownFailureLine {
                Text(failure)
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.danger)
                    .lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func withAge(_ text: String, _ receipt: BackgroundReceipt) -> String {
        guard let age = ArtifactFormat.relativeAge(receipt.date, now: Date()) else { return text }
        return "\(text) · \(age)"
    }

    // MARK: History

    /// A bounded, lazily-built list: its own small scroll region so a long history never pushes the composer
    /// off the screen. Rows are keyed by the receipt id.
    private func list(_ state: BackgroundHistoryState) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
                if let error = state.readError {
                    retryLine("Couldn't refresh — \(error)") { await store.refresh() }
                }
                if groupsByProject {
                    ForEach(BackgroundOrphans.group(state.items)) { group in
                        Text(group.title)
                            .font(.manta(size: Metrics.type.xs, weight: .semibold))
                            .foregroundColor(tokens.tx3)
                            .padding(.top, Metrics.spacing.sp1)
                        ForEach(group.items) { receipt in row(receipt, state: state) }
                    }
                } else {
                    ForEach(state.items) { receipt in row(receipt, state: state) }
                }
                footer(state)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 280)
        .accessibilityIdentifier("\(identifier)-list")
    }

    private func row(_ receipt: BackgroundReceipt, state: BackgroundHistoryState) -> some View {
        BackgroundReceiptRow(
            receipt: receipt,
            detail: state.details.values[receipt.id],
            tokens: tokens,
            onOpen: { Task { await store.loadDetail(receipt.id) } }
        )
    }

    /// The end of the loaded history: the next older page loads as it comes into view; a failed page says so
    /// and offers Retry (never a silent stop).
    @ViewBuilder
    private func footer(_ state: BackgroundHistoryState) -> some View {
        if state.loadingMore {
            ProgressView()
                .controlSize(.small)
                .frame(maxWidth: .infinity)
                .padding(.vertical, Metrics.spacing.sp2)
        } else if let error = state.moreError {
            retryLine("Couldn't load older — \(error)") { await store.loadMore() }
        } else if state.next != nil {
            Color.clear
                .frame(height: 1)
                .onAppear { Task { await store.loadMore() } }
        }
    }

    private func retryLine(_ text: String, retry: @escaping () async -> Void) -> some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Text(text)
                .font(.manta(size: Metrics.type.xs))
                .foregroundColor(tokens.tx3)
                .lineLimit(2)
            Spacer(minLength: 0)
            Button("Retry") { Task { await retry() } }
                .font(.manta(size: Metrics.type.xs, weight: .semibold))
                .foregroundColor(tokens.accentTx)
                .buttonStyle(.plain)
        }
    }

    // MARK: Nothing loaded, the read failed

    private func standaloneError(_ state: BackgroundHistoryState) -> some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
            Text("Couldn't load background activity — \(state.readError ?? BackgroundWords.unavailable)")
                .font(.manta(size: Metrics.type.xs))
                .foregroundColor(tokens.tx3)
                .lineLimit(2)
            Spacer(minLength: 0)
            Button("Retry") { Task { await store.refresh() } }
                .font(.manta(size: Metrics.type.xs, weight: .semibold))
                .foregroundColor(tokens.accentTx)
                .buttonStyle(.plain)
        }
        .chatCardSurface(tokens, identifier: "\(identifier)-error")
    }
}

// MARK: - One receipt

private struct BackgroundReceiptRow: View {
    let receipt: BackgroundReceipt
    let detail: BackgroundDetailState?
    let tokens: Tokens
    let onOpen: () -> Void

    @State private var open = false

    var body: some View {
        DisclosureGroup(isExpanded: $open) {
            original
                .padding(.top, Metrics.spacing.sp1)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: Metrics.spacing.sp2) {
                    Text(BackgroundWords.source(receipt.origin))
                        .font(.manta(size: Metrics.type.xs, weight: .semibold))
                        .foregroundColor(tokens.tx1)
                    if let age = ArtifactFormat.relativeAge(receipt.date, now: Date()) {
                        Text(age)
                            .font(.manta(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.tx4)
                    }
                }
                Text(BackgroundWords.outcome(receipt.state, receipt.reason))
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(receipt.isFailure ? tokens.danger : tokens.tx3)
                    .lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
        .tint(tokens.tx4)
        .onChange(of: open) { _, isOpen in
            if isOpen { onOpen() }
        }
        .accessibilityIdentifier("background-receipt-row")
    }

    @ViewBuilder
    private var original: some View {
        switch detail {
        case .text(let text):
            // Plain, inert text: never interpreted as links or markup.
            Text(verbatim: text)
                .textSelection(.enabled)
                .font(.manta(size: Metrics.type.xs, design: .monospaced))
                .foregroundColor(tokens.tx2)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .failed(let reason):
            HStack(spacing: Metrics.spacing.sp2) {
                Text("Couldn't load the original — \(reason)")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx3)
                Spacer(minLength: 0)
                Button("Retry") { onOpen() }
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.accentTx)
                    .buttonStyle(.plain)
            }
        case .gone:
            Text("The original is no longer available.")
                .font(.manta(size: Metrics.type.xs))
                .foregroundColor(tokens.tx3)
        case .loading, .none:
            HStack(spacing: Metrics.spacing.sp2) {
                ProgressView().controlSize(.small)
                Text("Loading…")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx3)
            }
        }
    }
}

// MARK: - Transcript source row

/// A confirmed background prompt in the transcript: "Scheduled check · Delivered", the original text one
/// tap away. Never drawn for a human message (the mapper only produces it for a prompt the box confirmed).
struct TranscriptBackgroundRow: View {
    let turn: TranscriptBackgroundTurn
    let tokens: Tokens

    @ObservedObject private var expansion = TranscriptExpansionStore.shared

    private var expanded: Binding<Bool> {
        let id = turn.rowID
        return Binding(
            get: { expansion.isExpanded(id) },
            set: { want in if want != expansion.isExpanded(id) { expansion.toggle(id) } }
        )
    }

    var body: some View {
        DisclosureGroup(isExpanded: expanded) {
            Text(verbatim: turn.expandedText)
                .textSelection(.enabled)
                .font(.manta(size: Metrics.type.small, design: .monospaced))
                .foregroundColor(tokens.tx2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, Metrics.spacing.sp2)
        } label: {
            HStack(spacing: Metrics.spacing.sp2) {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.system(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                Text(turn.source.summary)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                    .lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .tint(tokens.tx4)
        .padding(Metrics.spacing.sp3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.fill, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .padding(.horizontal, Metrics.spacing.sp3)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("transcript-background-row")
    }
}

// MARK: - Chat screen wiring

/// Everything the chat screen does for background receipts, as one modifier (the screen's modifier chain is
/// already long): listen on open, re-read when the app comes back, hand the transcript the prompts the box
/// confirmed, and tell the list how far back the transcript reaches.
struct BackgroundReceiptsWiring: ViewModifier {
    let background: BackgroundReceiptsStore
    let chat: ChatSessionStore
    let eventStore: MantaEventStore
    let scenePhase: ScenePhase

    func body(content: Content) -> some View {
        content
            .onAppear {
                background.bind(eventStore: eventStore)
                background.setTranscriptFloor(chat.messages.first?.info.time?.created)
                Task { await background.refresh() }
            }
            .onReceive(background.$sources) { chat.applyBackgroundSources($0) }
            .onChange(of: chat.messages.first?.info.time?.created) { _, floor in
                background.setTranscriptFloor(floor)
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await background.refresh() } }
            }
    }
}

// MARK: - Session list wiring

/// The session list's orphan failures: read on open, when the app comes back to the foreground, on a hint and on
/// every reconnect (`bind`).
struct OrphanBackgroundWiring: ViewModifier {
    let store: BackgroundReceiptsStore
    let eventStore: MantaEventStore
    let scenePhase: ScenePhase

    func body(content: Content) -> some View {
        content
            .task {
                store.bind(eventStore: eventStore)
                await store.refresh()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await store.refresh() } }
            }
    }
}
