import SwiftUI

// ===========================================================================
// Background messages in the transcript (docs/screens/background-messages/proposals.html — A, then B).
//
// A background user message (a scheduled check, a webhook, a message from another chat, a plugin result, a tracker
// question) is not drawn as the person's own band. It is ONE quiet source row naming where it came from, with Manta's
// reply folded under it, first line visible. Opening the row shows what was sent and the whole reply. A reply that asks
// the user something is never folded: the row stays and the reply follows it in full, as any reply does.
// Consecutive background events nothing interrupts fold into one "N background updates" block (proposal B).
//
// The planning (which messages fold into which row) is `BackgroundMessages.swift` (Foundation-only, tested on Linux); the
// mapper puts the result in the transcript as `TranscriptBlock.background`. This file draws it.
//
// Native `DisclosureGroup`. Open state is remembered in `TranscriptExpansionStore` keyed by the row, NOT in the cell: a
// transcript cell is recycled on scroll and a `@State` would forget the choice (mobile/native/AGENTS.md §6). The opened
// body is only built while open, so a day of "nothing changed" replies costs no markdown work. A row's identity is
// `bg-<first message id>` whether it is one row or a block, so a check joining it updates the row in place.
// ===========================================================================

/// A background row as the transcript carries it: the plan's row with each message's blocks folded inside.
struct TranscriptBackgroundRow: Equatable, Sendable {
    struct Member: Equatable, Sendable {
        let unit: BackgroundUnit
        /// The blocks of Manta's reply, drawn only while the row is open.
        let replies: [TranscriptBlock]
    }

    enum Content: Equatable, Sendable {
        /// One source row, its reply folded inside (proposal A).
        case source(Member)
        /// A source row whose reply asks the user: the reply follows as ordinary rows, nothing is folded.
        case asking(BackgroundUnit)
        /// Two or more consecutive source rows, closed into one block (proposal B).
        case group(summary: BackgroundGroupSummary, members: [Member])
    }

    let id: String
    let content: Content

    init(id: String, content: Content) {
        self.id = id
        self.content = content
    }

    init(_ draft: BackgroundRowDraft<TranscriptBlock>) {
        switch draft.content {
        case .source(let member):
            self.init(id: draft.id, content: .source(Member(unit: member.unit, replies: member.replies)))
        case .asking(let unit):
            self.init(id: draft.id, content: .asking(unit))
        case .group(let members):
            let mapped = members.map { Member(unit: $0.unit, replies: $0.replies) }
            self.init(id: draft.id, content: .group(summary: BackgroundGroupSummary.digest(mapped.map(\.unit)), members: mapped))
        }
    }

    /// The gutter time: a row's own, a block's last event.
    var timestamp: Date? {
        switch content {
        case .source(let member): return member.unit.at
        case .asking(let unit): return unit.at
        case .group(_, let members): return members.last?.unit.at
        }
    }

    /// Every block folded inside this row, in order.
    var nested: [TranscriptBlock] {
        switch content {
        case .source(let member): return member.replies
        case .asking: return []
        case .group(_, let members): return members.flatMap(\.replies)
        }
    }

    /// This row with each reply's blocks replaced; `isLast` marks the last reply in the row.
    func mapMembers(_ transform: (_ replies: [TranscriptBlock], _ isLast: Bool) -> [TranscriptBlock]) -> TranscriptBackgroundRow {
        func map(_ member: Member, _ isLast: Bool) -> Member {
            Member(unit: member.unit, replies: transform(member.replies, isLast))
        }
        switch content {
        case .source(let member): return TranscriptBackgroundRow(id: id, content: .source(map(member, true)))
        case .asking: return self
        case .group(let summary, let members):
            return TranscriptBackgroundRow(id: id, content: .group(summary: summary, members: members.enumerated().map {
                map($0.element, $0.offset == members.count - 1)
            }))
        }
    }

    /// This row with `transform` applied to every block folded inside it.
    func mapNested(_ transform: (TranscriptBlock) -> TranscriptBlock) -> TranscriptBackgroundRow {
        func map(_ member: Member) -> Member { Member(unit: member.unit, replies: member.replies.map(transform)) }
        switch content {
        case .source(let member): return TranscriptBackgroundRow(id: id, content: .source(map(member)))
        case .asking: return self
        case .group(let summary, let members): return TranscriptBackgroundRow(id: id, content: .group(summary: summary, members: members.map(map)))
        }
    }
}

extension TranscriptBlock {
    /// This block followed by every block folded inside it (a background row's replies), depth first. What the live tail and
    /// the Activity sheet look through: a run or a prose part inside a folded reply is still on the transcript.
    var flattened: [TranscriptBlock] {
        guard case .background(let row) = self else { return [self] }
        return [self] + row.nested.flatMap(\.flattened)
    }

    /// The block with `transform` applied to it and, for a background row, to every block folded inside it.
    func deepMapped(_ transform: (TranscriptBlock) -> TranscriptBlock) -> TranscriptBlock {
        if case .background(let row) = self {
            return .background(row.mapNested { $0.deepMapped(transform) })
        }
        return transform(self)
    }
}

extension Array where Element == TranscriptBlock {
    var flattened: [TranscriptBlock] { flatMap(\.flattened) }
}

// MARK: - The disclosure

/// The chevron-first disclosure the rows share. The state is the shared expansion store's (never the cell's).
struct BackgroundDisclosureStyle: DisclosureGroupStyle {
    let tokens: Tokens
    var headerMinHeight: CGFloat? = nil

    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Button {
                configuration.isExpanded.toggle()
            } label: {
                HStack(alignment: .top, spacing: Metrics.spacing.sp2) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: Metrics.type.twoXS, weight: .semibold))
                        .foregroundColor(tokens.tx4)
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                        .frame(width: 14, height: 18)
                        .accessibilityHidden(true)
                    configuration.label
                }
                .frame(maxWidth: .infinity, minHeight: headerMinHeight, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(BackgroundDisclosureAccessibility.value(isExpanded: configuration.isExpanded))
            if configuration.isExpanded {
                configuration.content
            }
        }
    }
}

struct BackgroundDisclosure<Label: View, Content: View>: View {
    let key: String
    let tokens: Tokens
    var headerMinHeight: CGFloat? = nil
    @ViewBuilder let label: () -> Label
    @ViewBuilder let content: () -> Content

    @ObservedObject private var expansion = TranscriptExpansionStore.shared

    var body: some View {
        DisclosureGroup(isExpanded: isExpanded, content: content, label: label)
            .disclosureGroupStyle(BackgroundDisclosureStyle(tokens: tokens, headerMinHeight: headerMinHeight))
    }

    private var isExpanded: Binding<Bool> {
        Binding(
            get: { expansion.isExpanded(key) },
            set: { open in
                if open != expansion.isExpanded(key) { expansion.toggle(key) }
            }
        )
    }
}

// MARK: - Words and symbols

private extension BackgroundKind {
    var symbol: String {
        switch self {
        case .schedule: return "clock"
        case .webhook: return "curlybraces"
        case .peer: return "bubble.left.and.bubble.right"
        case .plugin: return "puzzlepiece.extension"
        case .tracker: return "flag"
        }
    }
}

/// One row's closed face: `label · name · cadence` and the time over a single preview line.
private struct BackgroundSourceLabel: View {
    enum Preview {
        /// Manta's first line (a source row), or "hasn't replied yet".
        case reply
        /// What was sent (an asking row: the question is the point, not a summary of it).
        case sent
    }

    let unit: BackgroundUnit
    let preview: Preview
    let tokens: Tokens

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            HStack(alignment: .firstTextBaseline, spacing: Metrics.spacing.sp2) {
                Image(systemName: unit.kind.symbol)
                    .font(.system(size: Metrics.type.xs))
                    .foregroundColor(unit.failed ? tokens.danger : tokens.tx4)
                    .accessibilityHidden(true)
                Text(heading)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: Metrics.spacing.sp2)
                if !unit.time.isEmpty {
                    Text(unit.time)
                        .font(.manta(size: Metrics.type.twoXS))
                        .monospacedDigit()
                        .foregroundColor(tokens.tx4)
                        .fixedSize()
                }
            }
            Text(previewText)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 20)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func piece(_ text: String, _ color: Color, bold: Bool = false) -> AttributedString {
        var out = AttributedString(text)
        out.foregroundColor = color
        out.font = .manta(size: Metrics.type.small, weight: bold ? mantaFontWeight(Metrics.type.semibold) : .regular)
        return out
    }

    private var heading: AttributedString {
        var out = piece(unit.label, unit.failed ? tokens.danger : tokens.tx1, bold: true)
        if let name = unit.name {
            out += piece(" \u{00B7} ", tokens.tx4)
            out += piece(name, tokens.tx2)
        }
        if let cadence = unit.cadence { out += piece(" \u{00B7} \(cadence)", tokens.tx4) }
        return out
    }

    private var previewText: AttributedString {
        let tone = unit.failed ? tokens.danger : tokens.tx3
        switch preview {
        case .sent:
            return piece(unit.sentLine, tone)
        case .reply:
            var out = AttributedString()
            if let lead = unit.lead { out += piece(lead, tone) }
            if unit.waiting {
                if unit.lead != nil { out += piece(" \u{00B7} ", tokens.tx4) }
                out += piece("Manta hasn\u{2019}t replied yet", tokens.tx4)
            } else if let reply = unit.reply {
                if unit.lead != nil { out += piece(" \u{00B7} ", tokens.tx4) }
                out += piece("Manta: ", tokens.tx4)
                out += piece(reply, tone)
            }
            return out
        }
    }
}

// MARK: - Rows

/// What the transcript draws for a `.background` block.
struct BackgroundRowView: View {
    let row: TranscriptBackgroundRow
    let tokens: Tokens
    let cards: TranscriptCardActions?
    let onRetry: @MainActor (String) -> Void

    var body: some View {
        switch row.content {
        case .source(let member):
            BackgroundSourceRow(member: member, tokens: tokens, cards: cards, onRetry: onRetry)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.bottom, Metrics.spacing.sp3)
        case .asking(let unit):
            BackgroundAskingRow(unit: unit, tokens: tokens)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.bottom, Metrics.spacing.sp3)
        case .group(let summary, let members):
            BackgroundGroupView(
                firstUnitID: members.first?.unit.id ?? row.id, summary: summary, members: members,
                tokens: tokens, cards: cards, onRetry: onRetry
            )
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp3)
        }
    }
}

/// What was sent to Manta, exactly as the box wrote it.
private struct BackgroundSentText: View {
    let text: String
    let tokens: Tokens

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            Text("WHAT WAS SENT TO MANTA")
                .font(.manta(size: Metrics.type.twoXS, weight: mantaFontWeight(Metrics.type.semibold)))
                .foregroundColor(tokens.tx4)
            Text(TranscriptLinkify.attributed(text, linkColor: tokens.accent))
                .textSelection(.enabled)
                .font(.manta(size: Metrics.type.xs, design: .monospaced))
                .foregroundColor(tokens.tx3)
                // The whole text, last line included: it is the one place a person can read exactly what the box sent, and an
                // opened row has no other control to reach the rest. `fixedSize` makes the transcript cell grow to fit it.
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Metrics.spacing.sp3)
                .background(tokens.fill, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        }
        .accessibilityIdentifier("background-sent")
    }
}

/// One source row. Closed: label · name · cadence · time over Manta's first line. Open: what was sent, then the whole reply.
private struct BackgroundSourceRow: View {
    let member: TranscriptBackgroundRow.Member
    let tokens: Tokens
    let cards: TranscriptCardActions?
    let onRetry: @MainActor (String) -> Void

    var body: some View {
        BackgroundDisclosure(key: BackgroundExpansionKey.source(member.unit.id), tokens: tokens) {
            BackgroundSourceLabel(unit: member.unit, preview: .reply, tokens: tokens)
        } content: {
            VStack(alignment: .leading, spacing: Metrics.spacing.sp3) {
                BackgroundSentText(text: member.unit.sent, tokens: tokens)
                if !member.replies.isEmpty {
                    Text("MANTA\u{2019}S REPLY")
                        .font(.manta(size: Metrics.type.twoXS, weight: mantaFontWeight(Metrics.type.semibold)))
                        .foregroundColor(tokens.tx4)
                    ForEach(uniqueTranscriptRows(member.replies)) { reply in
                        transcriptBlockView(reply.block, tokens: tokens, cards: cards, onRetry: onRetry)
                    }
                }
            }
            .padding(.leading, 20)
        }
        .accessibilityIdentifier("background-source-row")
    }
}

/// A source row whose reply asks the user something: the row stays (closed on what was sent — the question is the point) and
/// the reply is drawn in full right after it, as ordinary rows. The question card itself is the transcript tail's.
private struct BackgroundAskingRow: View {
    let unit: BackgroundUnit
    let tokens: Tokens

    var body: some View {
        BackgroundDisclosure(key: BackgroundExpansionKey.source(unit.id), tokens: tokens) {
            BackgroundSourceLabel(unit: unit, preview: .sent, tokens: tokens)
        } content: {
            BackgroundSentText(text: unit.sent, tokens: tokens)
                .padding(.leading, 20)
        }
        .accessibilityIdentifier("background-asking-row")
    }
}

/// A run of background messages nothing interrupted: ONE block. Closed, it says how many and over what time, then one line
/// per source ("App Store review check ×3 — latest: …"; failures first and always listed). Open, it lists each message as an
/// ordinary source row, in order.
private struct BackgroundGroupView: View {
    let firstUnitID: String
    let summary: BackgroundGroupSummary
    let members: [TranscriptBackgroundRow.Member]
    let tokens: Tokens
    let cards: TranscriptCardActions?
    let onRetry: @MainActor (String) -> Void

    @ObservedObject private var expansion = TranscriptExpansionStore.shared

    private var isOpen: Bool { expansion.isExpanded(BackgroundExpansionKey.group(firstUnitID)) }

    var body: some View {
        BackgroundDisclosure(key: BackgroundExpansionKey.group(firstUnitID), tokens: tokens) {
            header
        } content: {
            VStack(alignment: .leading, spacing: Metrics.spacing.sp3) {
                // Newest first: the latest update is the one a person opens the group for.
                ForEach(members.reversed(), id: \.unit.id) { member in
                    BackgroundSourceRow(member: member, tokens: tokens, cards: cards, onRetry: onRetry)
                }
            }
            .padding(.top, Metrics.spacing.sp1)
        }
        .padding(Metrics.spacing.sp3)
        .background(tokens.card, in: RoundedRectangle(cornerRadius: Metrics.radius.lg))
        .overlay(RoundedRectangle(cornerRadius: Metrics.radius.lg).stroke(tokens.border, lineWidth: Metrics.spacing.spPx))
        .accessibilityIdentifier("background-group")
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            HStack(spacing: Metrics.spacing.sp2) {
                Text(summary.title)
                    .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                    .foregroundColor(tokens.tx1)
                    .lineLimit(1)
                Text("\u{00B7} \(summary.timeSpan)")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx4)
                    .lineLimit(1)
                if summary.failedCount > 0 {
                    Text("\u{00B7} \(summary.failedCount) failed")
                        .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                        .foregroundColor(tokens.danger)
                        .lineLimit(1)
                        .fixedSize()
                }
                Spacer(minLength: 0)
            }
            if !isOpen {
                digest
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var digest: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            ForEach(summary.lines) { line in
                HStack(alignment: .firstTextBaseline, spacing: Metrics.spacing.sp2) {
                    Image(systemName: line.kind.symbol)
                        .font(.system(size: Metrics.type.xs))
                        .foregroundColor(line.failed ? tokens.danger : tokens.tx4)
                        .accessibilityHidden(true)
                    Text(digestText(line))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .accessibilityElement(children: .combine)
            }
            if summary.more > 0 {
                Text("+\(summary.more) more")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx4)
                    .padding(.leading, 20)
            }
        }
        .padding(.leading, 20)
        .accessibilityIdentifier("background-digest")
    }

    private func digestText(_ line: BackgroundDigestLine) -> AttributedString {
        func piece(_ text: String, _ color: Color, bold: Bool = false) -> AttributedString {
            var out = AttributedString(text)
            out.foregroundColor = color
            out.font = .manta(size: Metrics.type.small, weight: bold ? mantaFontWeight(Metrics.type.semibold) : .regular)
            return out
        }
        let tone = line.failed ? tokens.danger : tokens.tx3
        var out = piece(line.name, line.failed ? tokens.danger : tokens.tx1, bold: true)
        if line.failed { out += piece(" failed", tokens.danger) }
        if line.count > 1 { out += piece(" \u{00D7}\(line.count)", tone) }
        if !line.text.isEmpty { out += piece(" \u{2014} \(line.count > 1 ? "latest: " : "")\(line.text)", tone) }
        return out
    }
}
