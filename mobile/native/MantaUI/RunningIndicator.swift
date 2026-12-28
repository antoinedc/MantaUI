import SwiftUI

// ===========================================================================
// BET-630 — the running-state working row (D1, build-order row 5).
//
// The app's own loader, one word and the turn's tokens, shown while a turn
// runs; always the same size and colour. Tapping it opens the Activity sheet,
// which says the elapsed time, the failures and the commands. It draws the
// inline MantaLoader rather than a system ProgressView, so a running turn looks
// like the same "waiting on the box" object as a session load, just smaller.
//
// It sits in the screen's bottom safe-area inset, on its own line directly
// above the composer — it no longer floats over the transcript (that was the
// old overlay chrome; the inset reserves real space instead). It is
// deliberately distinct from the ambient refetch sweep on the composer's top
// divider (the transcript-syncing indicator) — the two mean different things
// and never share an indicator. The header subtitle (`running · 2m · 8%`)
// stays the at-a-glance status; this row is the wait affordance the user is
// actually looking at.
//
// Mounted by ChatScreen only while `store.running`, so the @State verb
// reinitializes fresh each time a turn starts; the view leaves the hierarchy
// when the turn ends.
// ===========================================================================

struct RunningIndicator: View {
    @ObservedObject var store: ChatSessionStore
    /// Open the Activity sheet on the running turn. nil on a surface that cannot
    /// present it: the line is then plain text, not a button.
    var onOpenActivity: ((String) -> Void)? = nil
    @Environment(\.colorScheme) private var colorScheme

    /// The rotation the working row cycles, mirroring the desktop SPINNER_VERBS.
    private static let verbs = [
        "Cogitating", "Ruminating", "Pondering", "Reflecting",
        "Considering", "Deliberating", "Musing", "Contemplating",
    ]

    /// Picked once per mount so the verb doesn't shuffle between renders.
    @State private var verb = RunningIndicator.verbs[Int.random(in: RunningIndicator.verbs.indices)]

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    /// Apple's HIG tappable-target floor.
    private static let minRowHeight: CGFloat = 44

    var body: some View {
        Group {
            if let onOpenActivity {
                Button { onOpenActivity(ActivityTarget.workingID) } label: { line }
                    .buttonStyle(.plain)
                    .accessibilityHint("Shows the tool calls")
            } else {
                line
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("running-indicator")
    }

    @MainActor
    private var line: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            MantaLoader(tokens: tokens, size: .inline)
            Text(WorkingLine.text(verb: verb, tokens: store.liveTurnTokens))
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
                .lineLimit(1)
            if onOpenActivity != nil {
                Image(systemName: "chevron.right")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx4)
            }
            Spacer(minLength: 0)
        }
        // Plain text, deliberately no glass / material backdrop: this row is
        // pinned to the bottom of the transcript as ordinary content, not a
        // floating chrome element.
        .padding(.horizontal, Metrics.spacing.sp3)
        .frame(minHeight: Self.minRowHeight)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}
