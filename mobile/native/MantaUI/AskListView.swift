import SwiftUI

// ===========================================================================
// A project's lines, one per thing the person asked for, grouped as on the
// desktop. The words come from `AskWords`.
// ===========================================================================

/// The groups in order. `cards` is the page's "Needs you" part for questions with no line, which shares that
/// heading with the lines that need the person.
struct AskListView<Cards: View>: View {
    let groups: AskGroups
    let tokens: Tokens
    /// The cards already say "Needs you".
    let cardsTitled: Bool
    let onOpen: @MainActor (AskLine) -> Void
    /// A finished line came on screen, or left it.
    let onDoneVisible: @MainActor (_ ask: String, _ visible: Bool) -> Void
    @ViewBuilder var cards: Cards

    /// The folded groups the person opened (true) or closed; `earlier` is "Done earlier". The others follow `openByDefault`.
    @State private var pressed: [AskState: Bool] = [:]

    var body: some View {
        VStack(spacing: Metrics.spacing.sp3) {
            ForEach(groups.groups.filter { $0.state == .done }, id: \.state) { section($0) }
            cards
            ForEach(groups.groups.filter { $0.state != .done }, id: \.state) { section($0) }
            if !groups.earlier.isEmpty {
                fold(.earlier, title: groups.earlierTitle, lines: groups.earlier)
            }
        }
    }

    @ViewBuilder
    private func section(_ group: AskGroup) -> some View {
        if group.folded {
            fold(group.state, title: group.title, lines: group.lines)
        } else {
            if group.state != .needs || !cardsTitled {
                HomeSectionTitle(text: group.title, tokens: tokens)
            }
            card(group.lines)
        }
    }

    @ViewBuilder
    private func fold(_ state: AskState, title: String, lines: [AskLine]) -> some View {
        let open = pressed[state] ?? (groups.openByDefault == state)
        Button {
            pressed[state] = !open
        } label: {
            HomeSectionTitle(text: title, tokens: tokens, open: open)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        if open { card(lines) }
    }

    private func card(_ lines: [AskLine]) -> some View {
        HomeCard(tokens: tokens) {
            ForEach(Array(lines.enumerated()), id: \.element.id) { index, line in
                if index > 0 { Divider() }
                row(line)
            }
        }
    }

    private func row(_ line: AskLine) -> some View {
        let sentence = AskWords.lineText(line, now: Date().timeIntervalSince1970 * 1000)
        let done = line.state == .done
        return Button { onOpen(line) } label: {
            HomeRow(title: line.title, subtitle: sentence, subtitleColor: subtitleColor(line.state), tokens: tokens) {
                AskMarkLogo(mark: AskWords.mark(line.state), tokens: tokens)
            } trailing: {
                HomeChevron(tokens: tokens)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(AskWords.stateWords(line.state, dropped: line.dropped)), \(line.title), \(sentence)")
        }
        .buttonStyle(.plain)
        .onScrollVisibilityChange(threshold: 0.5) { visible in
            if done { onDoneVisible(line.id, visible) }
        }
        .onDisappear {
            if done { onDoneVisible(line.id, false) }
        }
    }

    private func subtitleColor(_ state: AskState) -> Color? {
        switch state {
        case .needs: return tokens.accentTx
        case .stopped: return tokens.danger
        case .running, .waiting, .done, .earlier: return nil
        }
    }
}

/// The logo with a line's state; running pulses, as the desktop's blue dot does. The row says the state aloud.
struct AskMarkLogo: View {
    let mark: AskMark
    let tokens: Tokens

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var color: Color {
        switch mark {
        case .you, .run: return tokens.accent
        case .bad: return tokens.danger
        case .ok: return tokens.ok
        case .idle: return tokens.tx3
        }
    }

    var body: some View {
        MantaLogoMark(size: 22)
            .overlay(alignment: .bottomTrailing) {
                Image(systemName: "circle.fill")
                    .font(.system(size: 8))
                    .foregroundColor(color)
                    .symbolEffect(.pulse, isActive: mark == .run && !reduceMotion)
            }
            .accessibilityHidden(true)
    }
}

// MARK: - Capture scene

/// Harness-only (`MANTA_SCENE=asks-list`): the list over invented lines, one per state, with no box.
struct AskListCaptureScene: View {
    @Environment(\.colorScheme) private var colorScheme

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    private static let lines: [AskLine] = [
        AskLine(id: "mail", title: "New-price email to owners", state: .done, line: "Sent to every owner"),
        AskLine(id: "berth", title: "Blocking berths for repairs", state: .needs,
                line: "What about berths that are already booked?"),
        AskLine(id: "imp", title: "Import of last year’s bookings", state: .stopped,
                line: "214 bookings have no email address"),
        AskLine(id: "cal", title: "Let owners change their own opening days without calling us", state: .running,
                line: "Waiting for the harbor office to confirm which days the crane is out of use this spring"),
        AskLine(id: "rev", title: "Reviews from past guests", state: .waiting,
                line: "Waiting for the first guest reviews"),
        AskLine(id: "sign", title: "Shorter sign-up", state: .earlier, line: "Four questions instead of nine"),
    ]

    var body: some View {
        ScrollView {
            AskListView(groups: AskWords.group(Self.lines), tokens: tokens, cardsTitled: false,
                        onOpen: { _ in }, onDoneVisible: { _, _ in }) { EmptyView() }
                .padding(Metrics.spacing.sp4)
        }
        .background(tokens.canvas)
    }
}
