import SwiftUI

// ===========================================================================
// Harness-only capture scene (MANTA_SCENE=side-chat): a side chat's header in
// every state, a waiting question's card, and the screen without a conversation.
// Invented data, no box.
// ===========================================================================

struct LineCaptureScene: View {
    @Environment(\.colorScheme) private var colorScheme
    @State private var model: HomeModel?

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
                if let model {
                    ConversationCardList(model: model, tokens: tokens)
                }
                LineUnavailable(text: "Can’t reach your box.", retry: nil, tokens: tokens)
            }
            .padding(Metrics.spacing.sp4)
        }
        .background(tokens.canvas.ignoresSafeArea())
        .task { await demoQuestion() }
    }

    private func demoQuestion() async {
        let question = TaskQuestionView(
            id: "sq_demo", project: "harbor", agentName: "Manta", taskName: nil,
            questions: [TaskQuestionView.Question(
                question: "What should happen when a berth is already booked on those days?",
                options: [TaskQuestionView.Option(label: "Ask the owner first (Recommended)", description: nil),
                          TaskQuestionView.Option(label: "Move the booking", description: nil)],
                multiple: false)],
            state: "open", askedAt: Date().timeIntervalSince1970 * 1000 - 300_000, act: nil)
        let sender = AnswerSender(
            outbox: VoiceOutbox(root: FileManager.default.temporaryDirectory.appendingPathComponent("side-chat-scene")),
            pairedBox: { "demo" }, connect: { _ in Self.demoBox(question) })
        let model = HomeModel(scope: "harbor", sender: sender)
        model.showCards([question.id])
        await model.load()
        self.model = model
    }

    private static func demoBox(_ question: TaskQuestionView) -> HomeAPI {
        HomeAPI(
            home: { throw MantaError.server("Demo") },
            project: { WorkProject(project: $0, facts: SentenceFacts(), earlier: nil, now: []) },
            needs: { NeedsYouRead(questions: [question]) },
            ready: { _ in [] },
            send: { _ in nil },
            dismiss: { _ in nil },
            looked: { _, _ in },
            question: { _ in throw MantaError.server("Demo") })
    }
}
