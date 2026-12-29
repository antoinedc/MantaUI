import SwiftUI

// ===========================================================================
// The pieces Home, a project's page and Artifacts are drawn with: section
// titles, grouped cards, rows, the decision cards and their done rows.
// ===========================================================================

struct HomeSectionTitle: View {
    let text: String
    let tokens: Tokens
    /// A folding group's heading: whether it is open.
    var open: Bool? = nil

    var body: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Text(text)
            if let open {
                Image(systemName: "chevron.right")
                    .rotationEffect(.degrees(open ? 90 : 0))
                    .accessibilityHidden(true)
            }
        }
        .font(.manta(size: Metrics.type.small, weight: .semibold))
        .foregroundColor(tokens.tx3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, Metrics.spacing.sp2)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A rounded card whose rows are separated by hairlines.
struct HomeCard<Content: View>: View {
    let tokens: Tokens
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tokens.card, in: RoundedRectangle(cornerRadius: Metrics.radius.xl))
            .overlay(RoundedRectangle(cornerRadius: Metrics.radius.xl).strokeBorder(tokens.borderSubtle))
    }
}

/// The logo with its state; the state is also said aloud.
struct HomeStatusLogo: View {
    let status: String
    let tokens: Tokens

    private var color: Color? {
        switch status {
        case "needs-you": return tokens.accent
        case "failed": return tokens.danger
        case "blocked": return tokens.warn
        case "on-track": return tokens.ok
        case "done": return tokens.ok
        default: return nil
        }
    }

    private var words: String {
        switch status {
        case "needs-you": return "Needs you"
        case "failed": return "Failed"
        case "blocked": return "Waiting"
        case "on-track": return "Running"
        case "done": return "Done"
        case "quiet": return "Idle"
        // A state this app doesn't know yet is not given a name of its own.
        default: return ""
        }
    }

    var body: some View {
        MantaLogoMark(size: 22)
            .opacity(color == nil ? 0.4 : 1)
            .overlay(alignment: .bottomTrailing) {
                if let color {
                    Circle().fill(color).frame(width: 8, height: 8)
                }
            }
            .accessibilityElement()
            .accessibilityLabel(words)
    }
}

/// A row: state or icon, a title over an optional second line, then what is at its end.
struct HomeRow<Leading: View, Trailing: View>: View {
    let title: String
    var subtitle: String? = nil
    var subtitleColor: Color? = nil
    let tokens: Tokens
    @ViewBuilder var leading: Leading
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: Metrics.spacing.sp3) {
            leading
            VStack(alignment: .leading, spacing: Metrics.spacing.spPx) {
                Text(title)
                    .font(.manta(size: Metrics.type.body, weight: .medium))
                    .foregroundColor(tokens.tx1)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(subtitleColor ?? tokens.tx3)
                }
            }
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing
        }
        .padding(Metrics.spacing.sp3)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
}

struct HomeChevron: View {
    let tokens: Tokens

    var body: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: Metrics.type.small, weight: .semibold))
            .foregroundColor(tokens.tx4)
            .accessibilityHidden(true)
    }
}

struct HomeDoneRow: View {
    let settled: Settled
    let tokens: Tokens
    var icon = "checkmark.circle.fill"

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Metrics.spacing.sp2) {
            Image(systemName: icon).foregroundColor(icon == "checkmark.circle.fill" ? tokens.ok : tokens.tx3).accessibilityHidden(true)
            (Text(settled.lead).bold() + Text(" \(settled.rest)"))
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx2)
        }
        .padding(Metrics.spacing.sp3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

struct HomePrimaryButton: View {
    let title: String
    let tokens: Tokens
    var disabled = false
    let action: @MainActor () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.onAccent)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity, minHeight: 44)
                .padding(.horizontal, Metrics.spacing.sp3)
                .background(tokens.accentSolid, in: RoundedRectangle(cornerRadius: Metrics.radius.lg))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }
}

struct HomeSecondaryButton: View {
    let title: String
    var icon: String? = nil
    let tokens: Tokens
    var disabled = false
    let action: @MainActor () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Metrics.spacing.sp2) {
                if let icon { Image(systemName: icon).accessibilityHidden(true) }
                Text(title).multilineTextAlignment(.center)
            }
            .font(.manta(size: Metrics.type.small, weight: .semibold))
            .foregroundColor(tokens.tx1)
            .padding(.horizontal, Metrics.spacing.sp3)
            .frame(minHeight: 44)
            .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.lg))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }
}

/// The "Needs you" part, gone when there is nothing: one question open at a time.
struct HomeNeedsSection: View {
    @ObservedObject var model: HomeModel
    let tokens: Tokens
    let projectName: @MainActor (String?) -> String?
    let onSayElse: @MainActor (Decision) -> Void
    let onOpen: @MainActor (OtherAction) -> Void
    /// Home names each question's side chat; a project's page lists those questions as their side chats.
    var lineLinks: HomeLineLinks? = nil

    var body: some View {
        if model.hasNeeds {
            // In a conversation the cards stand alone.
            if model.conversationCards == nil {
                HomeSectionTitle(text: model.allAnswered ? "Answered" : "Needs you", tokens: tokens)
            }
            if model.offline && !model.allAnswered {
                Text("You can answer now. It sends later.")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let failure = model.queueError {
                Text(failure)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onAppear { model.lineShown() }
                    .onDisappear { model.lineHidden() }
            }
            if !model.shownDecisions.isEmpty || !model.shownOthers.isEmpty {
                HomeCard(tokens: tokens) {
                    ForEach(Array(model.shownDecisions.enumerated()), id: \.element.key) { index, decision in
                        if index > 0 { Divider() }
                        DecisionRow(model: model, decision: decision, tokens: tokens,
                                    project: projectName(decision.project), onSayElse: onSayElse,
                                    lineLinks: lineLinks)
                    }
                    ForEach(Array(model.shownOthers.enumerated()), id: \.element.key) { index, other in
                        if index > 0 || !model.shownDecisions.isEmpty { Divider() }
                        otherRow(other)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func otherRow(_ other: OtherNeed) -> some View {
        let row = HomeRow(title: other.title, subtitle: projectName(other.project), tokens: tokens) {
            HomeStatusLogo(status: "needs-you", tokens: tokens)
        } trailing: {
            if other.open != nil { HomeChevron(tokens: tokens) }
        }
        if let action = other.open {
            Button { onOpen(action) } label: { row }.buttonStyle(.plain)
        } else {
            row
        }
    }
}

private struct DecisionRow: View {
    @ObservedObject var model: HomeModel
    let decision: Decision
    let tokens: Tokens
    let project: String?
    let onSayElse: @MainActor (Decision) -> Void
    let lineLinks: HomeLineLinks?

    @State private var picked: String?

    private var state: CardState? { model.states[decision.key] }

    private var sending: Bool { state == .sending }

    private var caption: String {
        [project, decision.asked].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        if case .settled(let settled) = state {
            HomeDoneRow(settled: settled, tokens: tokens)
                .onAppear { model.rowShown(decision.key) }
                .onDisappear { model.rowHidden(decision) }
        } else if case .waiting(let settled) = state {
            HomeDoneRow(settled: settled, tokens: tokens, icon: "clock")
        } else if case .accepted(let settled) = state {
            HomeDoneRow(settled: settled, tokens: tokens, icon: "arrow.up.circle")
        } else if case .confirm(let words) = state {
            confirm(words)
        } else if model.expanded == decision.key {
            card
        } else {
            Button { model.open(decision.key) } label: {
                HomeRow(title: decision.title, subtitle: caption, tokens: tokens) {
                    EmptyView()
                } trailing: {
                    HomeChevron(tokens: tokens)
                }
            }
            .buttonStyle(.plain)
            .id(decision.key)
        }
    }

    /// The side chat the link below names: said once.
    private var linkedLine: String? { lineLinks?.found[decision.key]?.title }

    private var card: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Text(caption)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
            Text(decision.title)
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx1)
                .accessibilityAddTraits(.isHeader)
            if let about = decision.about, about != linkedLine.map({ "on “\($0)”" }) {
                Text(about)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
            }
            if let lineLinks, let place = lineLinks.found[decision.key] {
                HomeLineName(place: place, tokens: tokens, open: lineLinks.open)
            }
            if showsForm {
                // Several questions, a multiple choice or "Type instead": the chat's own answer form.
                QuestionCard(
                    question: decision.request,
                    tokens: tokens,
                    onSubmit: { answers in
                        guard let typed = NeedsCards.typedReply(decision, answers: answers) else { return }
                        Task { await model.answer(decision, reply: typed.reply, shown: typed.shown) }
                    },
                    onReject: { Task { await model.dismiss(decision) } })
                    .disabled(sending)
            } else {
                options
                actions
            }
            if let kept, showsForm || !decision.options.contains(where: { $0.value == kept.reply.answers.first?.first }) {
                // The answer that didn't arrive, when no option holds it.
                HomePrimaryButton(title: "Send “\(kept.shown)”", tokens: tokens) {
                    Task { await model.answer(decision, reply: kept.reply, shown: kept.shown) }
                }
            }
            if case .failed(let message) = state {
                Text(message)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.danger)
            }
        }
        .padding(Metrics.spacing.sp3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .id(decision.key)
        .task(id: decision.key) { await lineLinks?.look(decision) }
    }

    /// Several questions, a typed answer, or a question held on a work item inside a side chat: its text box can't
    /// answer that one, so the card takes the user's own words itself.
    private var showsForm: Bool {
        if decision.form || model.typing == decision.key { return true }
        guard case .wait = decision.source else { return false }
        return decision.allowOwn && model.conversationCards != nil
    }

    /// The answer of a card that failed.
    private var kept: OutgoingAnswer? {
        if case .failed = state { return model.kept(decision.key) }
        return nil
    }

    private var chosen: DecisionOption? {
        decision.options.first { $0.value == picked }
            ?? decision.options.first { $0.value == kept?.reply.answers.first?.first }
            ?? decision.options.first { $0.recommended }
            ?? decision.options.first
    }

    private var options: some View {
        ForEach(decision.options, id: \.value) { option in
            let selected = option.value == chosen?.value
            Button { picked = option.value } label: {
                HStack(alignment: .top, spacing: Metrics.spacing.sp2) {
                    Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                        .foregroundColor(selected ? tokens.accent : tokens.tx4)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: Metrics.spacing.spPx) {
                        Text(option.label)
                            .font(.manta(size: Metrics.type.body, weight: .medium))
                            .foregroundColor(tokens.tx1)
                        if option.recommended {
                            Text("Recommended")
                                .font(.manta(size: Metrics.type.xs, weight: .semibold))
                                .foregroundColor(tokens.accentTx)
                        }
                        if let description = option.description {
                            Text(description)
                                .font(.manta(size: Metrics.type.small))
                                .foregroundColor(tokens.tx3)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .padding(Metrics.spacing.sp2)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(selected ? tokens.accentSoft.opacity(0.5) : tokens.inset,
                            in: RoundedRectangle(cornerRadius: Metrics.radius.lg))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(sending)
            .accessibilityAddTraits(selected ? [.isSelected] : [])
        }
    }

    @ViewBuilder
    private var actions: some View {
        if let option = chosen {
            HomePrimaryButton(
                title: option.recommended ? "Go with “\(option.label)”" : "Send “\(option.label)”",
                tokens: tokens, disabled: sending
            ) { send(option) }
        }
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Metrics.spacing.sp2) { secondary }
            VStack(alignment: .leading, spacing: Metrics.spacing.sp2) { secondary }
        }
    }

    @ViewBuilder
    private var secondary: some View {
        // In a conversation the text box is below the card.
        if decision.allowOwn && model.conversationCards == nil {
            HomeSecondaryButton(title: "Say something else", icon: "mic", tokens: tokens, disabled: sending) {
                onSayElse(decision)
            }
        }
        Button("Dismiss") { Task { await model.dismiss(decision) } }
            .font(.manta(size: Metrics.type.small, weight: .semibold))
            .foregroundColor(tokens.tx3)
            .frame(minHeight: 44)
            .disabled(sending)
    }

    private func send(_ option: DecisionOption) {
        guard let reply = DecisionReply.of(decision, value: option.value, isChoice: true) else { return }
        Task { await model.answer(decision, reply: reply, shown: option.label) }
    }

    /// A spoken answer the box won't act on without a tap.
    private func confirm(_ words: String) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Text([project, "You said"].compactMap { $0 }.joined(separator: " · "))
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
            Text("“\(words)”")
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx1)
            Text("This needs a tap.")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx2)
            HomePrimaryButton(title: "Go with “\(words)”", tokens: tokens) {
                guard var reply = DecisionReply.of(decision, value: words, isChoice: false) else { return }
                reply.spoken = true
                reply.confirmed = true
                Task { await model.answer(decision, reply: reply, shown: words) }
            }
            HomeSecondaryButton(title: "Not yet", tokens: tokens) { model.unconfirm(decision) }
        }
        .padding(Metrics.spacing.sp3)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension Decision {
    /// The shape the chat's question card takes.
    var request: QuestionRequest {
        switch source {
        case .question(let question):
            return QuestionRequest(
                id: question.id, sessionID: "",
                questions: question.questions.map { q in
                    QuestionInfo(
                        question: q.question, header: "",
                        options: q.options.map { QuestionOption(label: $0.label, description: $0.description ?? "") },
                        multiple: q.multiple)
                })
        case .wait:
            return QuestionRequest(
                id: key, sessionID: "",
                questions: [QuestionInfo(
                    question: title, header: "",
                    options: options.map { QuestionOption(label: $0.label, description: $0.description ?? "") },
                    multiple: false)])
        }
    }
}
