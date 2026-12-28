import SwiftUI

// ===========================================================================
// Harness-only capture scene (MANTA_SCENE=side-chat): a side chat's header in
// every state, and the screen without a conversation. Invented data, no box.
// ===========================================================================

struct LineCaptureScene: View {
    @Environment(\.colorScheme) private var colorScheme

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    private func line(_ title: String, _ state: AskState?, dropped: Bool = false, problem: String? = nil) -> ChatLine {
        ChatLine(ask: "ask_demo", project: "harbor", title: title, state: state, dropped: dropped, cwd: "",
                 problem: problem, draft: LineDraft())
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.spacing.sp4) {
                LineHeader(line: line("Blocking berths for repairs", .needs), tokens: tokens)
                LineHeader(line: line("Slow calendar on phones", .running), tokens: tokens)
                LineHeader(line: line("Import of last year’s bookings, every boat and every owner included", .stopped),
                           tokens: tokens)
                LineHeader(line: line("Reviews from past guests", .waiting), tokens: tokens)
                LineHeader(line: line("Shorter sign-up", .done), tokens: tokens)
                LineHeader(line: line("Text messages to guests", .earlier, dropped: true), tokens: tokens)
                LineHeader(line: line("Side chats switched off", nil), tokens: tokens)
                LineUnavailable(text: "Can’t reach your box.", retry: nil, tokens: tokens)
            }
            .padding(Metrics.spacing.sp4)
        }
        .background(tokens.canvas.ignoresSafeArea())
    }
}
