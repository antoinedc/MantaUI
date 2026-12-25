import SwiftUI

// ===========================================================================
// §8 chat overflow sheet (BET-626 shell; items land in BET-627/628/629).
//
// The chat header is specced as exactly TWO controls — back and overflow
// (DECISIONS.md:619) — because three 36px targets 2px apart failed every
// touch-target guideline, and the answer was fewer controls rather than bigger
// ones (DECISIONS.md:770-775). Everything else lives here.
//
// The sheet header carries the session name and its project (decision D4).
//
// Rows are stock `Button`s in a `List`, so the system supplies the row height,
// the separator inset, the pressed state and VoiceOver. Destructive rows use
// `.destructive` roles, and a confirmation is a NATIVE action sheet — never a
// web dialog, which stamps the box hostname on itself (DECISIONS.md:709-715).
// ===========================================================================

/// The compact confirm gate (BET-747 task 1): a blind tap on the overflow
/// "Compact session" row must NOT reach the store — it only arms the confirm
/// sheet. A compact proceeds solely from the confirm-sheet's destructive action.
/// Extracted at file scope so the gate's before/after decision is unit-testable
/// without rendering the SwiftUI hierarchy.
enum CompactConfirmGate {
    /// Whether a compact action is allowed to proceed. `confirmed` is `true`
    /// only after the user taps the confirm sheet's destructive "Compact
    /// session" button; a plain row tap (`false`) withholds the store call.
    static func shouldProceed(confirmed: Bool) -> Bool { confirmed }
}

/// One row of the chat menu.
enum ChatMenuItem: Equatable, Sendable {
    case fork, compact, clear, delete
    case summarize
    case schedules, secrets, webhooks
    case trust, handoffMode
}

/// Which rows the chat menu shows, in groups, in order. Manta's and a project's own conversation follow the
/// desktop's short menu; every other chat starts with the desktop's four actions.
enum ChatMenu {
    /// Is this session Manta's own conversation or a project's, as the box names it for a workspace?
    /// `openedAsProjectConversation`: what a project's Conversation opened (`ProjectConversation`), which with no
    /// designated thread is a chat the payload doesn't name.
    static func isOwnConversation(sessionId: String, project: MantaProject, window: MantaWindow,
                                  openedAsProjectConversation: Bool = false) -> Bool {
        if openedAsProjectConversation { return true }
        if MantaOwnChat.matches(project: project.tmuxSession, window: window) { return true }
        guard let conversation = project.conversation, conversation.sessionId == sessionId else { return false }
        return conversation.kind == "manta" || conversation.kind == "project"
    }

    /// `scheduleCount` / `webhookCount`: nil when the box couldn't be asked — the row is then shown, and its
    /// sheet says what went wrong.
    static func groups(ownConversation: Bool, readOnlyJob: Bool, canDelete: Bool,
                       scheduleCount: Int?, webhookCount: Int?) -> [[ChatMenuItem]] {
        if ownConversation {
            var tools: [ChatMenuItem] = []
            if scheduleCount != 0 { tools.append(.schedules) }
            if webhookCount != 0 { tools.append(.webhooks) }
            return [[.summarize], tools].filter { !$0.isEmpty }
        }
        let tools: [ChatMenuItem] = [.schedules, .secrets, .webhooks]
        // A read-only background job: nothing that changes the chat.
        if readOnlyJob { return [tools, [.handoffMode]] }
        var actions: [ChatMenuItem] = [.fork, .compact, .clear]
        if canDelete { actions.append(.delete) }
        return [actions, tools, [.trust, .handoffMode]]
    }
}

struct ChatOverflowSheet: View {
    let sessionTitle: String
    let projectName: String

    var onSchedules: () -> Void
    var onSecrets: () -> Void
    var onWebhooks: () -> Void
    var onCompact: () -> Void
    var onClear: () -> Void
    var onFork: () -> Void
    var onDelete: () -> Void
    /// false hides "Delete session" (Manta's own conversation). Required, so no caller offers it by omission.
    let canDelete: Bool

    /// Observed so the trust toggle below reflects the live `chatAutoAllow`
    /// value (and reverts on a failed update) without the sheet holding its
    /// own copy of the setting.
    @ObservedObject var settingsStore: MantaSettingsStore
    /// Flip the `chatAutoAllow` setting. Called with the requested value; the
    /// chat screen awaits the `config:update` and reverts on failure.
    var onToggleTrust: (Bool) -> Void

    /// Live counts (nil: the box couldn't be asked). The scheduled-tasks row shows its own.
    var scheduleCount: Int? = 0
    var webhookCount: Int? = 0
    /// Manta's or a project's own conversation: the short menu.
    var ownConversation = false

    /// Auto-handoff (spec §9): the three-way mode control under "Trust mode" and
    /// the "Previous sessions" list (older boxes only). nil hides both — a control with nothing to
    /// drive is not drawn (the capture scene has no chat to hand off).
    var handoff: HandoffStore? = nil
    /// Open a previous session read-only. Required for the list to be shown: a
    /// row that could not open anything must not exist.
    var onOpenPrevious: ((HandoffPreviousEntry) -> Void)? = nil

    // MARK: Received mounts (WS07). Declared LAST: argument order at a call site is
    // declaration order, so a caller appends these after `onOpenPrevious:` in the order below.
    /// A read-only background-job chat (M-02-2): Compact, Clear, Fork, Delete and the Trust toggle are hidden.
    var isReadOnlyJob: Bool = false

    /// Clear/Delete/Compact confirmations. Presented as a compact native
    /// bottom sheet (`ConfirmActionSheet`) from within this sheet, so it layers
    /// over the overflow sheet (sheet-on-sheet). No system primitive renders a
    /// detached Cancel on iOS 26 — see `ConfirmActionSheet` (DECISIONS.md:709-715).
    ///
    /// Compact is confirm-gated too (BET-747): compacting summarizes/drops the
    /// transcript's context, so a blind tap must not destroy it without consent
    /// — the same reason Clear and Delete confirm.
    @State private var confirmingClear = false
    @State private var confirmingDelete = false
    @State private var confirmingCompact = false

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                let groups = ChatMenu.groups(
                    ownConversation: ownConversation, readOnlyJob: isReadOnlyJob, canDelete: canDelete,
                    scheduleCount: scheduleCount, webhookCount: webhookCount)
                ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                    Section {
                        ForEach(Array(group.enumerated()), id: \.offset) { _, item in
                            menuRow(item)
                        }
                    }
                }
                if let handoff, let onOpenPrevious {
                    HandoffPreviousSection(store: handoff) { entry in
                        dismiss()
                        onOpenPrevious(entry)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle(sessionTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) { titleBlock }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        // Clear/Delete confirm in a native action sheet — never a web dialog
        // (DECISIONS.md:709-715). No system primitive on iOS 26 renders a
        // detached Cancel, so these present a compact SwiftUI bottom sheet
        // (`ConfirmActionSheet`) from within this sheet: destructive item first,
        // Cancel separated at the bottom.
        .confirmActionSheet(
            isPresented: $confirmingClear,
            copy: SessionConfirmCopy.clear,
            destructiveAction: { dismiss(); onClear() }
        )
        .confirmActionSheet(
            isPresented: $confirmingDelete,
            copy: SessionConfirmCopy.delete,
            destructiveAction: { dismiss(); onDelete() }
        )
        .confirmActionSheet(
            isPresented: $confirmingCompact,
            copy: ownConversation ? SessionConfirmCopy.summarize : SessionConfirmCopy.compact,
            destructiveAction: { dismiss(); onCompact() }
        )
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder
    private func menuRow(_ item: ChatMenuItem) -> some View {
        switch item {
        case .fork:
            row("Fork session", systemImage: "arrow.triangle.branch", action: onFork)
        case .compact:
            compactRow("Compact context")
        case .summarize:
            compactRow("Summarize earlier messages now")
        case .clear:
            // Clear is the consequence of something the user just chose, so it confirms in an action sheet,
            // not an alert — with the destructive item at the top (DECISIONS.md:709-715).
            Button { confirmingClear = true } label: { rowLabel("Clear session", systemImage: "eraser") }
                .buttonStyle(.plain)
        case .delete:
            Button(role: .destructive) { confirmingDelete = true } label: {
                Label("Delete session", systemImage: "trash")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
        case .schedules:
            row("Scheduled tasks", systemImage: "clock", badge: scheduleCount ?? 0, action: onSchedules)
        case .secrets:
            row("Secrets", systemImage: "key", action: onSecrets)
        case .webhooks:
            row("Webhooks", systemImage: "point.3.connected.trianglepath.dotted", action: onWebhooks)
        case .trust:
            // Trust mode — the on/off autonomy switch (BET-748 gap #14). This is the ONLY trust control in
            // chat (no permission allow-lists); it flips the `chatAutoAllow` config key over `config:update`.
            if let entry = SettingsSchema.entries.first(where: { $0.id == "chatAutoAllow" }) {
                Toggle(isOn: Binding(
                    get: { settingsStore.current(entry) == .bool(true) },
                    set: { onToggleTrust($0) }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Trust mode")
                        Text("Auto-allow tool permissions")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("trust-mode-toggle")
            }
        case .handoffMode:
            // Handoff mode — auto / suggest / off, directly under Trust mode.
            if let handoff {
                HandoffModeRow(store: handoff)
            }
        }
    }

    private func rowLabel(_ title: String, systemImage: String) -> some View {
        Label(title, systemImage: systemImage)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
    }

    private func compactRow(_ title: String) -> some View {
        Button { onCompactTap() } label: { rowLabel(title, systemImage: "arrow.down.right.and.arrow.up.left") }
            .buttonStyle(.plain)
    }

    /// Session name over the project name — the reference block (D4).
    private var titleBlock: some View {
        VStack(spacing: 1) {
            Text(sessionTitle)
                .font(.headline)
                .lineLimit(1)
            Text(projectName)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }

    private func row(
        _ title: String,
        systemImage: String,
        badge: Int = 0,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            dismiss()
            action()
        } label: {
            HStack {
                Label(title, systemImage: systemImage)
                Spacer(minLength: 8)
                if badge > 0 {
                    Text("\(badge)")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .buttonStyle(.plain)
    }

    /// A tap on the "Compact session" row. Conceived as a destructive control
    /// (compacting summarizes/drops the transcript's context), it must not fire
    /// the store on a blind tap — `CompactConfirmGate.shouldProceed(confirmed: false)`
    /// withholds it and arms the confirm sheet instead; the store runs only from
    /// the confirm sheet's destructive action.
    private func onCompactTap() {
        if CompactConfirmGate.shouldProceed(confirmed: false) {
            onCompact()
        } else {
            confirmingCompact = true
        }
    }
}
