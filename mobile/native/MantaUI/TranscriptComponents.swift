import Foundation
import SwiftUI
import MarkdownView

// Shared helper: map a generated font-weight metric (500 / 600 from
// --weight-medium / --weight-semibold) onto the nearest Font.Weight. The
// mapping is a renderer concern — the VALUE always comes from the generated
// token, never a hardcoded literal.
@MainActor
func mantaFontWeight(_ weight: CGFloat) -> Font.Weight {
    switch weight {
    case Metrics.type.semibold: return .semibold
    case Metrics.type.medium: return .medium
    default: return .regular
    }
}

// MARK: - User band (the full-bleed user turn)
//
// DECISIONS.md §8 (and transcript-mockup.html `.user`): a full-bleed band —
// edge to edge past the transcript's own padding, background `fill`, a 2px
// `accent` left edge, radius 0 on the leading side and `--r-md` on the
// trailing side, 15px/1.5 weight 500 `tx1`, padding `--sp-3`. No role caption.
@MainActor
struct UserBand: View {
    let text: String
    let tokens: Tokens
    /// The row's identity (`TranscriptBlock.stableScrollID`): where "expanded" is
    /// remembered, so it survives the cell being recycled.
    let expansionID: String

    @ObservedObject private var expansion = TranscriptExpansionStore.shared
    /// Heights measured in the cell: the text as shown, and the whole text.
    @State private var visibleHeight: CGFloat = 0
    @State private var fullHeight: CGFloat = 0

    private var expanded: Bool { expansion.isExpanded(expansionID) }
    private var overflows: Bool { UserPromptClamp.overflows(fullHeight: fullHeight, visibleHeight: visibleHeight) }

    private var promptFont: Font {
        .manta(size: Metrics.type.body, weight: mantaFontWeight(Metrics.type.medium))
    }

    private var promptLineSpacing: CGFloat {
        pointsFor(multiplier: 1.5, size: MantaDynamicType.scaled(Metrics.type.body))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            promptText
            if UserPromptClamp.showsToggle(expanded: expanded, overflows: overflows) {
                Button { expansion.toggle(expansionID) } label: {
                    Text(UserPromptClamp.toggleLabel(expanded: expanded))
                        .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                        .foregroundColor(tokens.accent)
                        .frame(minHeight: 32, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("user-band-toggle")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Metrics.spacing.sp3)
        .background(tokens.fill, in: bandShape)
        .overlay(alignment: .leading) {
            tokens.accent
                .frame(width: Metrics.spacing.spPx * 2)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("user-band")
    }

    private var promptText: some View {
        Text(TranscriptLinkify.attributed(text, linkColor: tokens.accent))
            .textSelection(.enabled)
            .font(promptFont)
            .foregroundColor(tokens.tx1)
            .lineSpacing(promptLineSpacing)
            .lineLimit(expanded ? nil : UserPromptClamp.lineLimit)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { proxy in
                proxy.size.height
            } action: { height in
                visibleHeight = height
            }
            // The whole text, laid out unclamped and never drawn: its height against the
            // clamped text's says whether anything is hidden (the toggle is offered only
            // then). A background takes no part in the row's own size.
            .background(alignment: .topLeading) {
                if UserPromptClamp.measuresFullHeight(expanded: expanded) {
                    Text(text)
                        .font(promptFont)
                        .lineSpacing(promptLineSpacing)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .onGeometryChange(for: CGFloat.self) { proxy in
                            proxy.size.height
                        } action: { height in
                            fullHeight = height
                        }
                        .hidden()
                        .accessibilityHidden(true)
                }
            }
    }

    private var bandShape: some Shape {
        UnevenRoundedRectangle(
            topLeadingRadius: 0,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: Metrics.radius.md,
            topTrailingRadius: Metrics.radius.md
        )
    }
}


// MARK: - Manta prose
//
// THE single wrapper seam for assistant prose. Every place that renders
// assistant text goes through this view, which delegates to the MarkdownView
// library (LiYanan2004/MarkdownView, built on swift-markdown) — so a future
// library swap touches exactly one file. Style is mapped from the generated
// tokens exactly as the hand-rolled renderer did: body text at the body
// size / tx1 colour / prose line-height, code in the mono face at the code
// size, links in the accent colour, headings kept near body size (a transcript
// turn is not a document — an h1 set at display size would shout over the user
// band).
struct MantaProse: View {
    let text: String
    let tokens: Tokens
    /// The Files viewer: the library's SwiftUI renderer, whose link taps go through `openURL`. The text view
    /// that draws a chat hands a tap straight to the system.
    var linksThroughOpenURL = false

    /// What is drawn fetches nothing by itself (`ProseSafety`).
    private var drawn: String {
        ProseSafety.cached(TranscriptMarkdownLinks.autolinked(text, server: KeychainCredentialStore.shared.serverURL))
    }

    @ViewBuilder
    private var renderer: some View {
        if linksThroughOpenURL {
            MarkdownView(drawn)
        } else {
            MarkdownText(drawn)
        }
    }

    var body: some View {
        renderer
            .font(.manta(size: Metrics.type.body), for: .body)
            .font(.manta(size: Metrics.type.body + 4, weight: .semibold), for: .h1)
            .font(.manta(size: Metrics.type.body + 2, weight: .semibold), for: .h2)
            .font(.manta(size: Metrics.type.body + 1, weight: .semibold), for: .h3)
            .font(.manta(size: Metrics.type.body, weight: .semibold), for: .h4)
            .font(.manta(size: Metrics.type.body, weight: .semibold), for: .h5)
            .font(.manta(size: Metrics.type.body, weight: .semibold), for: .h6)
            .font(.manta(size: Metrics.type.xs, design: .monospaced), for: .codeBlock)
            // Tables run at the small size, not body — on a phone column a
            // body-size table wraps every cell into a tower. Header gets the
            // semibold weight like desktop's th.
            .font(.manta(size: Metrics.type.small, weight: .semibold), for: .tableHeader)
            .font(.manta(size: Metrics.type.small), for: .tableBody)
            .foregroundColor(tokens.tx1)
            .lineSpacing(pointsFor(multiplier: Metrics.type.proseLineHeight, size: MantaDynamicType.scaled(Metrics.type.body)))
            .tint(tokens.accent, for: .link)
            // Inline code: the library renders `code` spans as tint-colored
            // text on tint@10% background (MarkdownView 3.0.0 exposes no
            // inline-code FONT slot, so mono isn't reachable here). Untinted it
            // used the loud system accent; tx2 gives the subtle grey-on-grey
            // treatment desktop uses.
            .tint(tokens.tx2, for: .inlineCodeBlock)
            // Blockquote bar in the border grey (desktop: 2px var(--border)),
            // not the default accent.
            .tint(tokens.border, for: .blockQuote)
            .markdownTableStyle(MantaMarkdownTableStyle(tokens: tokens))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp3)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("assistant-prose")
    }
}

// MARK: - Live prose (the streaming tail, BET-752 §4.4 task 1)
//
// The one `.prose` row that is NOT a completed canonical block: the LIVE
// streaming tail. Its text grows on every `stream:flush`, so rebuilding the
// full `MarkdownView(text)` from scratch each flush re-parses the whole
// accumulated turn — O(n²) markdown work that janks late in long answers.
//
// The live tail therefore renders as a lightweight plain `Text` (no markdown
// parse) at the same metrics/padding as `MantaProse`, so the transient stream
// stays visually continuous and the completed canonical block restores real
// markdown the moment the turn-boundary refetch replaces it (the refetch is the
// source of truth; this is only the live tail path, per the issue).
struct LiveProseTail: View {
    let text: String
    let tokens: Tokens

    var body: some View {
        Text(TranscriptLinkify.attributed(text, linkColor: tokens.accent))
            .textSelection(.enabled)
            .font(.system(size: Metrics.type.body))
            .foregroundColor(tokens.tx1)
            .lineSpacing(pointsFor(multiplier: Metrics.type.proseLineHeight, size: Metrics.type.body))
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp3)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("live-tail")
    }
}

// MARK: - Markdown table style
//
// Token-mapped GFM table, mirroring desktop's MarkdownBody table treatment:
// hairline `borderSubtle` rules between cells, a `border` outline, header row
// on `fill`, cell padding on the spacing grid (sp2 × sp1 ≈ desktop's px-3
// py-1 scaled for the phone column). The library's default style is what made
// tables read huge — body-size text inside 8pt cell padding inside a 12pt
// frame inside a 20pt-radius outline.
struct MantaMarkdownTableStyle: MarkdownTableStyle {
    let tokens: Tokens

    func makeBody(configuration: Configuration) -> some View {
        Grid(horizontalSpacing: 0, verticalSpacing: 0) {
            configuration.table.header
                .markdownTableRowBackgroundStyle(AnyShapeStyle(tokens.fill))
            ForEach(Array(configuration.table.rows.enumerated()), id: \.offset) { _, row in
                row
            }
        }
        .markdownTableCellOverlay {
            Rectangle().strokeBorder(tokens.borderSubtle)
        }
        .markdownTableCellPadding(.horizontal, Metrics.spacing.sp2)
        .markdownTableCellPadding(.vertical, Metrics.spacing.sp1)
        .overlay {
            Rectangle().strokeBorder(tokens.border)
        }
    }
}

// ===========================================================================
// Capture-harness scene (MANTA_SCENE=chat-markdown).
//
// A deterministic fixture that renders the REAL `MantaProse` wrapper against a
// sample assistant turn — bold/italic/inline code, a fenced code block, and a
// GFM table — the BET-671 acceptance fixtures. Reachable with no live paired
// box, mirroring the D2 `ChatLoadingScene` pattern. It exists to be driven by
// the capture harness, not shipped as app UI.
// ===========================================================================

struct MantaProseCaptureScene: View {
    private static let sample = """
    This turn has **bold**, *italic*, and `inline code`.

    ```swift
    let greeting = "hello"
    ```

    | Latency | On-device |
    |---|---|
    | record → upload | live partials |
    """

    @Environment(\.colorScheme) private var colorScheme

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        ZStack {
            tokens.canvas.ignoresSafeArea()
            ScrollView {
                MantaProse(text: Self.sample, tokens: tokens)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat-markdown-scene")
        }
    }
}

// MARK: - Step rows
//
// §8 step row: one line per tool call inside a grouped container —
// `[status dot] [verb] [target, mono, ellipsised] [duration]`, 13px,
// background `panel`, hairline `border-subtle` between rows, radius `--r-md`.
// Verb is 600 weight `tx2`; target is 12px mono `tx4`. Output is collapsed by
// default, revealed inline on `inset` in 12px mono when the row is tapped.

/// Capture-harness scene (MANTA_SCENE=step-rows).
///
/// A deterministic fixture that renders the REAL `StepGroupView`/`StepRowView`
/// against a sample run — running + completed steps, an expanded output well,
/// a roll-up summary, and a subagent row — reachable with no live paired box,
/// mirroring the `MantaProseCaptureScene` / `ChatLoadingScene` pattern. It is
/// what the simulator captures to visually verify the grouped-container
/// treatment of tool calls (BET-1212).
struct MantaStepRowsCaptureScene: View {
    @Environment(\.colorScheme) private var colorScheme

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        ZStack {
            tokens.canvas.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.spacing.sp8) {
                    // A 2-step run: one completed (output expanded) + one running.
                    StepGroupView(
                        content: .rows([
                            .step(ToolStep(
                                id: "cap-ran-1", verb: "Ran", target: "node scripts/deploy.mjs --env staging",
                                duration: "2.4s", status: .completed, output: "✓ build ok\n✓ uploaded\n— releasing…"
                            )),
                            .step(ToolStep(
                                id: "cap-read-1", verb: "Read", target: "src/server/index.mjs",
                                duration: "0.3s", status: .running, output: nil
                            )),
                        ]),
                        tokens: tokens
                    )
                    // A long path so middle-truncation is observable.
                    StepGroupView(
                        content: .rows([
                            .step(ToolStep(
                                id: "cap-read-2", verb: "Read",
                                target: "/Users/antoine/projects/very-long-project-root/src/renderer/ChatPanel.tsx",
                                duration: "0.2s", status: .completed, output: nil
                            )),
                            .step(ToolStep(
                                id: "cap-search-1", verb: "Search", target: "gh pr view 429 --json files",
                                duration: "0.9s", status: .completed, output: nil
                            )),
                        ]),
                        tokens: tokens
                    )
                    // A roll-up row inside the same container treatment.
                    StepGroupView(
                        content: .rollup(
                            summary: "▸ 4 steps · read 3 files, 1 search",
                            rows: (1...3).map { i in
                                .step(ToolStep(
                                    id: "cap-rollup-read-\(i)", verb: "Read", target: "src/rollup/file-\(i).ts",
                                    duration: "0.2s", status: .completed, output: nil
                                ))
                            } + [
                                .step(ToolStep(
                                    id: "cap-rollup-search-1", verb: "Search", target: "rollup target",
                                    duration: "0.8s", status: .completed, output: nil
                                ))
                            ]
                        ),
                        tokens: tokens
                    )
                    // A subagent row sharing the container.
                    StepGroupView(
                        content: .rows([
                            .subagent(SubagentSession(
                                taskName: "unstick sweep", status: .done, duration: nil, transcript: [],
                                childSessionId: "ses_cap_subagent"
                            )),
                        ]),
                        tokens: tokens
                    )
                }
                .padding(Metrics.spacing.sp3)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("step-rows-scene")
        }
    }
}

/// The Vercel AI Elements tool-step taxonomy, ported verbatim. `awaitingApproval`
/// (a tool blocked on a permission gate) and `denied` (permission refused) are
/// FIRST-CLASS states, not error variants — a coding agent with a permission
/// gate needs to tell "waiting for the user" from "failed", and folding either
/// into `.error` would lose that.
enum StepStatus: Hashable, Sendable {
    case pending           // queued, not started
    case awaitingApproval  // blocked on a permission request
    case running
    case completed
    case error
    case denied            // permission refused
}

struct ToolStep: Identifiable, Hashable, Sendable {
    /// STABLE across rebuilds — it was derived deterministically from the wire
    /// data (the tool callID), so a step's identity survived a canonical refetch.
    /// (Legacy: the mapper no longer builds steps — runs replaced them; only the
    /// capture fixtures construct `ToolStep` now.) It used to be a fresh random id
    /// minted on every mapping pass, which made the diffing list see every
    /// step as removed+reinserted at each turn boundary and made the rows
    /// flash/jump (same bug the subagent rows already fixed).
    let id: String
    let verb: String
    let target: String
    let duration: String
    let status: StepStatus
    let output: String?

    init(id: String, verb: String, target: String, duration: String, status: StepStatus, output: String?) {
        self.id = id
        self.verb = verb
        self.target = target
        self.duration = duration
        self.status = status
        self.output = output
    }
}

/// Fixed layout constants for step-group rows. Deliberately NOT design tokens:
/// the 44pt minimum row height is Apple's HIG tappable-target floor, and the
/// type scale intentionally caps far below it, so these are plain numbers.
private enum StepRowLayout {
    /// Apple HIG minimum tappable target height.
    static let minHeight: CGFloat = 44
    /// The leading inset shared by a row's text, its expanded output well and
    /// the 1pt separator between rows — it starts under the text (after the
    /// status glyph), the iOS Settings idiom, rather than at the container's
    /// own leading edge. `sp3` glyph leading + glyph + `sp2` inter-glyph gap.
    static let contentLeading: CGFloat =
        Metrics.spacing.sp3 + Metrics.type.stepDot + Metrics.spacing.sp2
}

struct StepRowView: View {
    let step: ToolStep
    let tokens: Tokens
    /// The user's own expand/collapse intent, nil until they tap. User intent
    /// always beats the state-driven default: a row they opened must never
    /// close under them, and one they closed must stay closed (StepDisclosure).
    @State private var userToggled: Bool?

    /// The expanded state is DECIDED in the pure `StepDisclosure` function, not
    /// inline here — so expansion-by-state is unit-testable without a view.
    private var expanded: Bool {
        StepDisclosure.expanded(status: step.status, userToggled: userToggled)
    }

    var body: some View {
        VStack(spacing: 0) {
            Button(action: { userToggled = !expanded }) {
                HStack(spacing: Metrics.spacing.sp2) {
                    statusGlyph
                    // §8: a step row is ONE line. The verb is normally a word
                    // ("Ran", "Read"), but a tool name can be long enough to
                    // wrap, which broke the row's fixed height and made the
                    // group read as ragged. It truncates rather than wraps, and
                    // never shrinks below its share of the row.
                    Text(step.verb)
                        .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                        .foregroundColor(tokens.tx2)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(1)
                    Text(step.target)
                        .font(.manta(size: Metrics.type.xs, design: .monospaced))
                        .foregroundColor(tokens.tx4)
                        .lineLimit(1)
                        // Middle-ellipsis: a long project-root prefix truncates
                        // at the tail and every path under it collapses to the
                        // same prefix, so the part that tells two paths apart
                        // survives. Middle keeps both ends readable.
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                    Text(step.duration)
                        .font(.manta(size: Metrics.type.twoXS))
                        .foregroundColor(tokens.tx4)
                    Image(systemName: "chevron.right")
                        .font(.manta(size: Metrics.type.xs))
                        .foregroundColor(tokens.tx4)
                        // The chevron points down (rotated 90°) while expanded.
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .padding(.vertical, Metrics.type.stepRowY)
                .padding(.leading, Metrics.spacing.sp3)
                .padding(.trailing, Metrics.spacing.sp3)
                // 44pt min so the whole row is a comfortably tappable target;
                // contentShape makes the entire row width respond, not just the
                // glyph and text.
                .frame(minHeight: StepRowLayout.minHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded, let output = step.output {
                Text(TranscriptLinkify.attributed(ToolOutputPreview.tail(output), linkColor: tokens.accent))
                    .textSelection(.enabled)
                    .font(.manta(size: Metrics.type.xs, design: .monospaced))
                    .foregroundColor(tokens.tx3)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, Metrics.spacing.sp2)
                    .padding(.leading, StepRowLayout.contentLeading)
                    .padding(.trailing, Metrics.spacing.sp3)
                    // Only an EXPANDED row's output well keeps a material of its
                    // own — Liquid Glass belongs to the navigation layer, never
                    // the content layer, so a tool step gets no background of
                    // its own (see StepGroupView; the panel is the container's).
                    .background(tokens.inset)
                    .accessibilityIdentifier("step-output")
                    // Only the OUTPUT WELL animates (expand/collapse); the
                    // header row must never move on tap. Keyed on the user's
                    // own toggle (not the derived `expanded`), so a status-driven
                    // change — a running step replaced by its completed sibling
                    // — collapses instantly with no animated height shift.
                    .animation(.smooth(duration: 0.22), value: userToggled)
            }
        }
    }

    /// One SF Symbol + one Tokens colour per state, in a SINGLE switch — the
    /// colour logic is not scattered across the view. `running` pulses.
    @ViewBuilder
    private var statusGlyph: some View {
        switch step.status {
        case .pending:
            glyph(systemName: "circle.dotted", color: tokens.tx4)
        case .awaitingApproval:
            glyph(systemName: "hand.raised.fill", color: tokens.warn)
        case .running:
            glyph(systemName: "circle.fill", color: tokens.accent)
                .symbolEffect(.pulse)
        case .completed:
            glyph(systemName: "checkmark.circle.fill", color: tokens.ok)
        case .error:
            glyph(systemName: "exclamationmark.circle.fill", color: tokens.danger)
        case .denied:
            glyph(systemName: "slash.circle.fill", color: tokens.tx4)
        }
    }

    private func glyph(systemName: String, color: Color) -> some View {
        Image(systemName: systemName)
            .font(.system(size: Metrics.type.stepDot))
            .foregroundColor(color)
            .frame(width: Metrics.type.stepDot, height: Metrics.type.stepDot)
    }
}

// A row inside a grouped container is either a one-action tool call or an
// agent session. §8a: "A subagent is not a tool call, and must not be styled
// as one" — it is a session, so it lives in the same grouped container as the
// step rows (so a turn reads as one sequence) but is rendered as a
// navigation row, not a step.
enum StepGroupRow: Identifiable, Equatable, Sendable {
    case step(ToolStep)
    case subagent(SubagentSession)

    var id: String {
        switch self {
        case .step(let step): return step.id
        case .subagent(let agent): return agent.id
        }
    }
}

enum StepGroupContent: Equatable, Sendable {
    case rows([StepGroupRow])
    case rollup(summary: String, rows: [StepGroupRow])
}

struct StepGroupView: View {
    let content: StepGroupContent
    let tokens: Tokens
    @State private var rollupExpanded = false

    var body: some View {
        Group {
            switch content {
            case .rows(let rows):
                rowsView(rows)
            case .rollup(let summary, let rows):
                VStack(spacing: 0) {
                    rollupHeader(summary)
                    if rollupExpanded {
                        // A row between the roll-up summary and the first
                        // expanded step, matching the between-rows separators.
                        stepSeparator
                        rowsView(rows)
                            // Only the COLLAPSING rows container animates; the
                            // summary header must never move (the StepRowView
                            // jitter fix, applied to the roll-up too).
                            .animation(.smooth(duration: 0.22), value: rollupExpanded)
                    }
                }
            }
        }
        // §8: one rounded grouped container per consecutive run of step rows —
        // `panel` background, `--r-md` radius, 1pt `border-subtle` stroke. The
        // rail is gone: no vertical connector, no leading gutter, no content
        // indented to dodge it. Liquid Glass still belongs to the navigation
        // layer only — a content row keeps no material of its own.
        .background(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .fill(tokens.panel)
                .overlay(
                    RoundedRectangle(cornerRadius: Metrics.radius.md)
                        .strokeBorder(tokens.borderSubtle, lineWidth: 1)
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: Metrics.radius.md))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("step-rows")
    }

    /// The roll-up summary rendered as a row of the same container: 44pt min
    /// height, full-width `contentShape` and a trailing chevron, so its tap
    /// affordance matches its expanded step siblings. The summary COPY (with
    /// its leading `▸`) is unchanged. (Legacy `.steps` surface: only the capture
    /// fixtures build it now — the transcript draws runs via `ActivityRunRowView`.)
    private func rollupHeader(_ summary: String) -> some View {
        Button(action: { rollupExpanded.toggle() }) {
            HStack(spacing: Metrics.spacing.sp2) {
                Text(summary)
                    .lineLimit(1)
                    .font(.manta(size: Metrics.type.xs, design: .monospaced))
                    .foregroundColor(tokens.tx4)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx4)
                    .rotationEffect(.degrees(rollupExpanded ? 90 : 0))
            }
            .padding(.vertical, Metrics.type.stepRowY)
            .padding(.leading, Metrics.spacing.sp3)
            .padding(.trailing, Metrics.spacing.sp3)
            .frame(minHeight: StepRowLayout.minHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// The 1pt `borderSubtle` separator between two rows: inset from the
    /// leading edge by the row's content inset (starts under the text, the iOS
    /// Settings idiom) and full-bleed to the trailing edge.
    private var stepSeparator: some View {
        Rectangle()
            .fill(tokens.borderSubtle)
            .frame(height: Metrics.spacing.spPx)
            .padding(.leading, StepRowLayout.contentLeading)
    }

    @ViewBuilder
    private func rowsView(_ rows: [StepGroupRow]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                rowView(row)
                if index < rows.count - 1 {
                    stepSeparator
                }
            }
        }
    }

    @ViewBuilder
    private func rowView(_ row: StepGroupRow) -> some View {
        switch row {
        case .step(let step):
            StepRowView(step: step, tokens: tokens)
        case .subagent(let agent):
            SubagentRowView(agent: agent, tokens: tokens)
        }
    }
}

// MARK: - Subagents (§8a) — a drill-in screen, not an inline expansion
//
// A subagent is a session, not a tool call: it streams, owns its own steps and
// tokens, and can still be running after the parent has moved on. §8a's row is
// `[agent glyph] [name] [live status] [chevron]` inside the same grouped
// container as the step rows; tapping PUSHES a screen (its own header + its own
// transcript, rendered with exactly the parent's components), never an inline
// expansion or a sheet. The child screen is read-only in v1.

enum SubagentStatus: Hashable, Sendable {
    case running
    case done
    /// The task's tool call errored. It used to read as `.running`.
    case failed

    /// A task part's wire `state.status`: `completed` is done, `error` is
    /// failed, everything else (pending, running, unknown) is still running.
    /// By the time a part reaches a row its status has already been resolved
    /// against the child session / job record (`TaskStatusResolver`).
    static func fromWire(_ raw: String?) -> SubagentStatus {
        switch (raw ?? "").lowercased() {
        case "completed": return .done
        case "error": return .failed
        default: return .running
        }
    }
}

struct SubagentSession: Identifiable, Hashable, Sendable {
    /// STABLE across rebuilds — the child opencode session id when there is
    /// one. It used to be a fresh `UUID()` minted in `init`, and the transcript
    /// is re-derived from scratch on every streamed event, so the value pushed
    /// onto the NavigationStack stopped matching anything in the current
    /// transcript within milliseconds. That is what made a tap on a subagent
    /// row land on the wrong screen and reveal the right one only after going
    /// back: navigation identity has to outlive a re-render.
    let id: String
    let taskName: String
    let status: SubagentStatus
    // Live duration (e.g. "1m12s") while running; nil when done.
    let duration: String?
    let transcript: [TranscriptBlock]
    /// The opencode child session this agent runs in, when known (S4). The
    /// chat screen pushes a LIVE child screen bound to this session id
    /// (BET-576); the S4b fixture leaves it nil (there is no child session).
    let childSessionId: String?
    /// A side chat's internal step: its screen says it is to read only.
    var isStep = false

    init(taskName: String, status: SubagentStatus, duration: String?, transcript: [TranscriptBlock], childSessionId: String? = nil, fallbackId: String? = nil) {
        // The id must be unique per task part and stable across rebuilds: the
        // child opencode session id when known, otherwise the explicitly
        // provided tool-call discriminator (`fallbackId`). It is NEVER invented
        // from the task name in production — two subagents run under the same
        // title would collide. A nil fallback only reaches the fixture-only
        // capture harness, whose single-row screens need no uniqueness.
        self.id = childSessionId ?? fallbackId ?? "task:\(taskName)"
        self.taskName = taskName
        self.status = status
        self.duration = duration
        self.transcript = transcript
        self.childSessionId = childSessionId
    }

    // Equality tracks the presentational fields that define the row — id,
    // taskName, status, duration, childSessionId — so a subagent's status,
    // title or duration changing registers as a change and the transcript diff
    // re-applies it. `transcript` is deliberately excluded: it is content the
    // destination screen reads, not something that defines the row, and
    // comparing it would recurse through the whole block tree on every streamed
    // event.
    static func == (lhs: SubagentSession, rhs: SubagentSession) -> Bool {
        lhs.id == rhs.id
            && lhs.taskName == rhs.taskName
            && lhs.status == rhs.status
            && lhs.duration == rhs.duration
            && lhs.childSessionId == rhs.childSessionId
    }
    func hash(into hasher: inout Hasher) {
        // A hash may be coarser than equality; combining only `id` keeps
        // navigation cheap while remaining consistent with a wider equality.
        hasher.combine(id)
    }

    /// The row's status text: a live duration while running, `done` otherwise.
    var statusText: String {
        switch status {
        case .running: return duration ?? ""
        case .done: return "done"
        case .failed: return "failed"
        }
    }

    /// The child header's subtitle (§8a): `subagent · running 1m12s` or
    /// `subagent · done`. Pure content, not a design literal.
    var subtitle: String {
        switch status {
        case .running: return "subagent · running \(duration ?? "")"
        case .done: return "subagent · done"
        case .failed: return "subagent · failed"
        }
    }
}

// The single transcript renderer shared by the parent and every child screen.
// A subagent's transcript renders through EXACTLY the same components as the
// parent (§8a) — the whole point of the drill-in is that a child is a session,
// not a different kind of thing. There is deliberately no second renderer.
struct TranscriptView: View {
    let blocks: [TranscriptBlock]
    let tokens: Tokens

    /// Live drag offset, negative (leftward) and clamped to the strip width.
    /// `@GestureState` resets itself the instant the finger lifts, which is what
    /// springs the transcript back with no release handler of our own.
    @GestureState private var gutterReveal: CGFloat = 0

    var body: some View {
        VStack(spacing: 0) {
            // Iterate over the ELEMENTS, never over indices. `ForEach(blocks
            // .indices, id: \.self)` re-subscripts the array inside the row
            // builder, and SwiftUI evaluates that builder against indices it
            // captured on a previous pass — so the moment the transcript SHRINKS
            // (which it does on every turn boundary, when the streamed prose
            // tail is absorbed into the refetched canonical transcript) a stale
            // index traps "Index out of range" and the app dies. That is the
            // crash on opening a session: the first refetch lands while the
            // first render is still in flight.
            ForEach(Array(blocks.enumerated()), id: \.offset) { pair in
                transcriptBlockView(pair.element, tokens: tokens)
                    // The timestamp rides WITH its own block rather than living
                    // in a parallel column, so it stays aligned to the thing it
                    // describes no matter how tall that thing is. An overlay
                    // takes no part in layout, and the offset parks it just
                    // outside the trailing edge, so nothing about the transcript
                    // at rest changes: it is off screen until the slide brings
                    // it in, and the scroll view clips it the rest of the time.
                    .overlay(alignment: .trailing) {
                        TimestampGutterLabel(
                            date: pair.element.timestamp,
                            width: TranscriptGutter.gutterWidth,
                            tokens: tokens
                        )
                        .offset(x: TranscriptGutter.gutterWidth)
                    }
            }
        }
        // The whole transcript slides as ONE piece, the way Messages does it —
        // per-row swiping would read as "act on this message" (reply/delete),
        // which is a different gesture with a different outcome.
        .offset(x: gutterReveal)
        .animation(.interactiveSpring(response: 0.28, dampingFraction: 0.86), value: gutterReveal)
        .simultaneousGesture(gutterGesture)
    }

    /// Horizontal-only drag that reveals the timestamps.
    ///
    /// Simultaneous with the scroll view's own pan, and deliberately inert
    /// unless the movement is clearly sideways and leftward: a vertical scroll
    /// (or a rightward drag, which is the navigation back-swipe) leaves the
    /// offset at zero, so neither gesture is stolen from the other.
    private var gutterGesture: some Gesture {
        DragGesture(minimumDistance: 16)
            .updating($gutterReveal) { value, state, _ in
                let dx = value.translation.width
                let dy = value.translation.height
                guard dx < 0, -dx > abs(dy) * 1.5 else {
                    state = 0
                    return
                }
                let progress = min(1, -dx / TranscriptGutter.gutterTravel)
                state = -TranscriptGutter.gutterWidth * progress
            }
    }
}

/// The wall-clock time shown in the strip a leftward slide opens up.
///
/// Fixed width so every timestamp lands on the same vertical line — a gutter
/// that ragged-edges as the values change reads as a glitch. Blocks with no
/// time (machinery) render an empty label of the same width rather than
/// collapsing, which keeps the rows they sit next to from shifting.
struct TimestampGutterLabel: View {
    let date: Date?
    let width: CGFloat
    let tokens: Tokens

    var body: some View {
        Text(ChatClock.time(date))
            .font(.manta(size: Metrics.type.twoXS))
            .foregroundColor(tokens.tx4)
            .monospacedDigit()
            .lineLimit(1)
            .frame(width: width, alignment: .center)
            .accessibilityHidden(true)
    }
}

/// A system notice (session error / truncation) rendered inline in the
/// transcript at the end of the turn it belongs to — NOT pinned above the
/// composer. `error` is a failed turn; `warn` is a truncation.
enum SystemNotice: Equatable, Sendable {
    case error
    case warn
}

enum TranscriptBlock: Equatable, Sendable {
    // The date is the block's wall-clock time, shown only in the swipe-to-reveal
    // gutter. Machinery (`.steps`) carries none: a step row already states how
    // long it took, and a second time reading next to it is noise, not detail.
    case user(String, at: Date?)
    /// `partID`: the assistant text PART this prose came from (`<msg>:text:<n>`), set by the canonical mapper and by the live
    /// tail (the box's ledger names the same part), so a live segment and its canonical twin share one row id. nil for prose
    /// that has no part (previews, fixtures) — its id is derived from its content as before.
    case prose(String, at: Date?, partID: String? = nil)
    case steps(StepGroupContent)
    /// A file/attachment reference rendered inline next to the message it belongs
    /// to: a voice note (BET-1029), a widget, the files attached to a user
    /// message, or an image/video the agent showed. GENERAL on purpose — every
    /// flavour reuses this case and its identity rules.
    case file(TranscriptAttachment)
    /// A terminal system notice (session error / truncation) at the end of the
    /// turn it belongs to.
    case notice(String, SystemNotice)
    /// A prompt the user committed that the box has not acknowledged. Renders as a
    /// dim ghost user bubble while waiting/sending, and as a retryable failure row
    /// once the send has failed.
    case queuedPrompt(PendingPrompt)
    /// A pending permission request rendered as a blocking card in the
    /// transcript tail (BET-1214). The card's callbacks come from the
    /// surface's `TranscriptCardActions`, never from the block — a block stays
    /// pure Equatable data so its identity survives a rebuild unchanged.
    case permission(PermissionRequest)
    /// The plan_exit question, upgraded into the dedicated plan card and
    /// rendered in the transcript tail (BET-1214). Excluded from `.question`
    /// — the two cards never coexist for the same question.
    case planExit(QuestionRequest)
    /// A generic pending question rendered as a card in the transcript tail
    /// (BET-1214).
    case question(QuestionRequest)
    /// One RUN of tool calls (and file-save patches), drawn as a single quiet
    /// line that opens the Activity sheet (spec §1). A run can span assistant
    /// messages; its `id` is its first part's id. The legacy `.steps` case is
    /// no longer produced by the mapper — only the capture fixtures build it.
    case activity(ToolRun)
    /// The todo checklist card — always the LAST row of the transcript, id
    /// `"todos"`, present at most once (spec §6).
    case todos(TodoCardContent)
    /// The row at the end of the thread: a suggestion, a handoff waiting or running, or one that failed.
    case handoff(HandoffThreadState)
    /// Where the conversation continued in a new session: the thin "Handoff" row, keyed by that session.
    case handoffRow(TranscriptHandoffRow)
    /// An earlier part of the conversation whose session no longer exists.
    case sessionDeleted(String)
    /// A user turn that was produced by a `/command` or skill: drawn as one
    /// collapsed `› /name args` band instead of the expanded template. Keyed by
    /// the user message id.
    case command(TranscriptCommandTurn)
    /// A user-role message that holds Manta's words (`info.askManta`): folded, closed until pressed.
    case passedOn(TranscriptPassedOn)
    /// One internal step of a side chat, folded to its plain line.
    case askRun(AskRun)
    /// A reasoning part, drawn only while "Show reasoning & full output" is on.
    /// Keyed by the PART id.
    case reasoning(TranscriptReasoning)
    /// The footer under a finished turn ("Pondered for 1m44s · 12.4k tokens"),
    /// and/or a truncation warning. Keyed by the message id it follows.
    case turnFooter(TranscriptTurnFooter)
    /// A background message (a scheduled check, a webhook, a message from another chat, a plugin result, a tracker question)
    /// with Manta's reply folded inside it — or a run of them folded into one block. Keyed `bg-<first message id>`.
    /// Only produced when the box recorded a sender (`info.origin`); on an older box the transcript never has one.
    case background(TranscriptBackgroundRow)
    /// An artifact this reply delivered (`ArtifactMatch`), keyed by the artifact.
    case artifact(ReadyArtifact)
    /// A routine this reply created or updated, keyed by the tool part.
    case routine(RoutineToolRef)
    /// The one line of a finished reply's tool calls. Made after the mapper, from its run blocks.
    case replySteps(ReplySteps)
    /// A task the agent started.
    case taskPill(TaskPill)

    /// The time shown in the gutter; nil for blocks that have none.
    var timestamp: Date? {
        switch self {
        case .user(_, let at), .prose(_, let at, _): return at
        case .command(let turn): return turn.at
        case .background(let row): return row.timestamp
        case .steps, .file, .notice, .queuedPrompt, .permission, .planExit, .question, .activity, .todos, .handoff,
             .handoffRow, .sessionDeleted, .passedOn, .askRun, .reasoning, .turnFooter, .artifact, .routine, .replySteps, .taskPill:
            return nil
        }
    }
}

/// A `/command` user turn: the command's name and arguments for the collapsed
/// band, and the full expanded prompt the sheet shows.
struct TranscriptCommandTurn: Equatable, Sendable {
    let messageID: String
    let name: String
    let arguments: String
    let expandedText: String
    let at: Date?
}

/// Manta's brief or a note of the box's, in the place of the user message that carried it.
struct TranscriptPassedOn: Equatable, Sendable {
    let messageID: String
    let text: String

    /// The row's id and the key its "open" is remembered under.
    var rowID: String { "ask-passed:\(messageID)" }
}

struct TranscriptPassedOnView: View {
    let passedOn: TranscriptPassedOn
    let tokens: Tokens

    var body: some View {
        BackgroundDisclosure(key: passedOn.rowID, tokens: tokens, headerMinHeight: StepRowLayout.minHeight) {
            Text("What Manta passed on")
                .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                .foregroundColor(tokens.tx3)
        } content: {
            Text(TranscriptLinkify.attributed(passedOn.text, linkColor: tokens.accent))
                .textSelection(.enabled)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Metrics.spacing.sp3)
                .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        }
        .accessibilityIdentifier("ask-passed-on")
    }
}

/// The files attached to ONE user message, drawn as a row of chips above the
/// prompt. Identified by the message id.
struct TranscriptUserFiles: Equatable, Sendable {
    let messageID: String
    let refs: [TranscriptFileRef]
}

/// A file/attachment reference carried by a `.file` transcript block: a voice
/// note, a widget, the files attached to a user message, or an image/video the
/// agent showed with `media_show`.
struct TranscriptAttachment: Equatable, Sendable {
    enum Kinds: Equatable, Sendable {
        case voiceNote(VoiceNote)
        /// A referenced, rendered-inline widget (BET-1326). A widget is an
        /// artifact referenced by the transcript, which is exactly what `.file`
        /// means — deliberately NOT a new `TranscriptBlock` case (a new case
        /// would fork the row-identity logic). Its `WidgetRef.id` is the
        /// deterministic row identity.
        case widget(WidgetRef)
        /// The files attached to a user message. Row id `ufiles:<messageID>`.
        case userFiles(TranscriptUserFiles)
        /// An image or video the agent displayed (`media_begin` / `media_show`).
        /// Row id is the media identity — the same for the pending placeholder,
        /// the ready card and its canonical twin, so the row updates in place.
        case media(TranscriptMediaEntry)
    }
    let kind: Kinds
}

// MARK: - "Load earlier messages"
//
// A session opens on a WINDOW of its most recent messages, not the whole
// history — pulling every message of a long session was most of the wait to
// open one, and nearly all of it lands far out of view. This row is how the
// user reaches back past the window; it appears only when the box says there
// is more (a full page came back).
struct LoadEarlierRow: View {
    let loading: Bool
    let tokens: Tokens
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Group {
                if loading {
                    ProgressView()
                } else {
                    Text("Load earlier messages")
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx3)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, Metrics.spacing.sp3)
        }
        .buttonStyle(.plain)
        .disabled(loading)
        .accessibilityIdentifier("load-earlier")
    }
}

// §8a agent-row treatment: `[agent glyph] [name] [live status] [chevron]`.
// The glyph is a 16px `accent-soft` tile; the name is 600 weight `tx1` — a task
// name, never a command; the status is a live duration while running; the
// chevron means "there is more here", not "expand this output". A tap pushes
// the child screen rather than expanding inline.
struct SubagentRowView: View {
    let agent: SubagentSession
    let tokens: Tokens

    var body: some View {
        NavigationLink(value: agent) {
            HStack(spacing: Metrics.spacing.sp2) {
                RoundedRectangle(cornerRadius: Metrics.radius.xs)
                    .fill(tokens.accentSoft)
                    .frame(width: Metrics.spacing.sp4, height: Metrics.spacing.sp4)
                Text(agent.taskName)
                    .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                    .foregroundColor(tokens.tx1)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(agent.statusText)
                    .font(.manta(size: Metrics.type.twoXS))
                    .foregroundColor(tokens.tx4)
                // Trailing chevron matches its step-row siblings inside the
                // container; a navigation push, so it is never rotated.
                Image(systemName: "chevron.right")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx4)
            }
            .padding(.vertical, Metrics.type.stepRowY)
            .padding(.horizontal, Metrics.spacing.sp3)
            .frame(minHeight: StepRowLayout.minHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-row")
    }
}

// The child drill-in screen (§8a). Its own header (task name + the
// `subagent · running 1m12s` / `subagent · done` subtitle) above its OWN
// transcript, rendered with the parent's components via TranscriptView.
// Read-only in v1: no composer, no prompt entry, no write affordance. Pushing
// it (not an inline expansion or a sheet) leaves the parent's scroll position
// untouched and keeps the child alive in the stack. NOTE: the transcript is a
// frozen `agent.transcript` value this fixture stage — live streaming while
// open is deferred until a real observable subagent store exists; this view's
// transcript input is the single seam to rewire to that source then (see
// mobile/native/FINDINGS.md).
struct SubagentScreen: View {
    let agent: SubagentSession
    let tokens: Tokens

    var body: some View {
        ScrollView {
            TranscriptView(blocks: agent.transcript, tokens: tokens)
        }
        .background(tokens.canvas.ignoresSafeArea())
        .navigationTitle(agent.taskName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .subtitle) {
                Text(agent.subtitle)
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.tx4)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("subagent-scene")
    }
}

// `line-height` in CSS is a multiplier over font size; SwiftUI's lineSpacing is
// additional points between lines. Approximate the multiplier by adding
// (multiplier - 1) * size points. Single-line text is unaffected (no extra
// line), which keeps the capture fixture's row heights deterministic.
@MainActor
private func pointsFor(multiplier: CGFloat, size: CGFloat) -> CGFloat {
    max(0, (multiplier - 1) * size)
}

// MARK: - Todo card (the transcript's last row — spec §6)

/// The todo checklist, drawn as the LAST row of the transcript so it scrolls
/// with the conversation instead of floating over it. Collapsed by default:
/// header ("Todo" · "3/7" · chevron), a two-colour progress rail, and one line
/// naming the current (else next) item. Tapping the header expands it to EVERY
/// item, each allowed three lines. The expanded state is data (`content.expanded`,
/// kept per session by the store), not view state: a transcript cell is recycled
/// on scroll and would forget a `@State`.
struct TodoCardView: View {
    let content: TodoCardContent
    let tokens: Tokens
    /// nil on a surface that cannot toggle: the header is then a plain, inert
    /// block rather than a button that does nothing.
    let onToggle: (() -> Void)?

    var body: some View {
        let progress = TodoCardLogic.progress(content.items)
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Group {
                if let onToggle {
                    Button(action: onToggle) { header(progress) }
                        .buttonStyle(.plain)
                        .accessibilityHint(content.expanded ? "Collapse the todo list" : "Expand the todo list")
                } else {
                    header(progress)
                }
            }
            .accessibilityLabel("Todo \(progress.label)")
            .accessibilityIdentifier("todos-card-header")

            if content.expanded {
                // The box's todo items carry NO id field, ever, so every item's
                // `id` is nil and keying on it gives every row the SAME identity —
                // SwiftUI then renders one row's content repeated N times. Key on
                // array POSITION instead: position IS the identity here, exactly
                // as the desktop card does (MessageRow.tsx, ActiveTodos).
                ForEach(Array(content.items.enumerated()), id: \.offset) { pair in
                    todoRow(pair.element, lineLimit: 3)
                }
            }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .stroke(tokens.borderSubtle, lineWidth: Metrics.spacing.spPx)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("todos-card")
    }

    @MainActor
    private func header(_ progress: TodoProgress) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            HStack(spacing: Metrics.spacing.sp2) {
                Text("Todo")
                    .font(.manta(size: Metrics.type.twoXS, weight: mantaFontWeight(Metrics.type.semibold)))
                    .foregroundColor(tokens.tx4)
                    .textCase(.uppercase)
                Spacer(minLength: 0)
                Text(progress.label)
                    .font(.manta(size: Metrics.type.xs))
                    .monospacedDigit()
                    .foregroundColor(progress.allSettled ? tokens.ok : tokens.tx4)
                if onToggle != nil {
                    Image(systemName: "chevron.right")
                        .font(.manta(size: Metrics.type.xs))
                        .foregroundColor(tokens.tx4)
                        .rotationEffect(.degrees(content.expanded ? 90 : 0))
                }
            }
            progressRail(progress)
            if !content.expanded, let current = TodoCardLogic.headline(content.items) {
                todoRow(current, lineLimit: 1)
            }
        }
        .frame(minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// Two-segment rail: settled runs green, the in-flight item runs amber, the
    /// rest is the track showing through.
    @MainActor
    private func progressRail(_ progress: TodoProgress) -> some View {
        GeometryReader { geo in
            HStack(spacing: 0) {
                Rectangle().fill(tokens.ok)
                    .frame(width: geo.size.width * progress.settledPct / 100)
                Rectangle().fill(tokens.warn)
                    .frame(width: geo.size.width * progress.activePct / 100)
                Spacer(minLength: 0)
            }
        }
        .frame(height: Metrics.spacing.spPx * 2)
        .background(tokens.borderSubtle)
        .clipShape(Capsule())
        .accessibilityHidden(true)
    }

    /// One todo row. `status` is compared case-INSENSITIVELY. The mark aligns to
    /// the FIRST line so a wrapping item keeps the icon beside its opening words.
    @MainActor
    @ViewBuilder
    private func todoRow(_ item: StreamTodoItem, lineLimit: Int) -> some View {
        let status = TodoCardLogic.status(item)
        HStack(alignment: .top, spacing: Metrics.spacing.sp2) {
            Image(systemName: markName(status))
                .font(.system(size: Metrics.type.xs))
                .foregroundColor(markColor(status))
            Text(item.content ?? "")
                .font(.manta(size: Metrics.type.small, weight: status == "in_progress" ? mantaFontWeight(Metrics.type.semibold) : .regular))
                .foregroundColor(textColor(status))
                .strikethrough(status == "cancelled")
                .lineLimit(lineLimit)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }

    private func markName(_ status: String) -> String {
        switch status {
        case "completed": return "checkmark.circle.fill"
        case "cancelled": return "xmark.circle"
        case "in_progress": return "circle.dotted"
        default: return "circle"
        }
    }

    private func markColor(_ status: String) -> Color {
        switch status {
        case "completed": return tokens.ok
        case "in_progress": return tokens.accent
        default: return tokens.tx4
        }
    }

    private func textColor(_ status: String) -> Color {
        switch status {
        case "completed", "cancelled": return tokens.tx4
        case "in_progress": return tokens.tx1
        default: return tokens.tx2
        }
    }
}
