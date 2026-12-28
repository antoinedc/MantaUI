import SwiftUI

// ===========================================================================
// Tool activity UI (spec §1.3 and §1.5).
//
// A run of tool calls is ONE quiet line in the transcript (`ActivityRunRowView`):
// status dot · summary · "· N failed" · chevron. Tapping it — or the working
// line of a running turn — opens the Activity sheet (`ActivitySheet`): one row
// per call, each expandable in place.
//
// The wording and the grouping are the BOX's (`part.view`, `message.view.runs`,
// the `toolRuns` frame — WS11 D11); detail extraction is the pure, Foundation-only
// ToolActivity.swift. This file only draws them.
// ===========================================================================

/// Which run the Activity sheet is showing. The sheet is keyed by the run's id
/// (its first part's id), which stays stable while the run grows and when it
/// moves from the working line into the transcript — so the sheet survives the
/// transcript re-rendering underneath it.
struct ActivityTarget: Identifiable, Equatable {
    /// Opened from the working line: the sheet follows the running turn (its tail run, or none yet) instead of one run.
    static let workingID = "working"

    let runID: String
    var id: String { runID }
}

/// The row a transcript run draws. Fixed layout numbers, deliberately not design
/// tokens: 44pt is Apple's HIG tappable-target floor.
private enum ActivityLayout {
    static let minRowHeight: CGFloat = 44
}

// MARK: - Dot / glyph

/// The run's tone dot: accent + pulsing while running, warn when any call
/// failed, ok otherwise (desktop's `groupTone`).
struct ActivityStatusDot: View {
    let tone: GroupTone
    let tokens: Tokens

    var body: some View {
        switch tone {
        case .running:
            dot(tokens.accent).symbolEffect(.pulse)
        case .warn:
            dot(tokens.warn)
        case .ok:
            dot(tokens.ok)
        }
    }

    private func dot(_ color: Color) -> some View {
        Image(systemName: "circle.fill")
            .font(.system(size: Metrics.type.twoXS))
            .foregroundColor(color)
            .accessibilityHidden(true)
    }
}

/// One SF Symbol + one Tokens colour per call state.
private struct ActivityStatusGlyph: View {
    let status: ActivityStatus
    let tokens: Tokens

    var body: some View {
        Group {
            switch status {
            case .pending:
                glyph("circle.dotted", tokens.tx4)
            case .running:
                glyph("circle.fill", tokens.accent).symbolEffect(.pulse)
            case .completed:
                glyph("checkmark.circle.fill", tokens.ok)
            case .error:
                glyph("exclamationmark.circle.fill", tokens.danger)
            }
        }
        .frame(width: Metrics.type.stepDot, height: Metrics.type.stepDot)
        .accessibilityHidden(true)
    }

    private func glyph(_ name: String, _ color: Color) -> some View {
        Image(systemName: name)
            .font(.system(size: Metrics.type.stepDot))
            .foregroundColor(color)
    }
}

// MARK: - The collapsed run row

/// One run of tool calls as a single line. The whole line is the tap target —
/// when there is something to open it with. A surface that cannot present the
/// sheet passes `onOpen: nil` and gets a plain, inert line (never a button that
/// does nothing).
struct ActivityRunRowView: View {
    let run: ToolRun
    let tokens: Tokens
    let onOpen: (() -> Void)?

    var body: some View {
        let summary = run.view
        Group {
            if let onOpen {
                Button(action: onOpen) { line(summary) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Shows the tool calls")
            } else {
                line(summary)
            }
        }
        .accessibilityLabel(summary.failed > 0 ? "\(summary.label), \(summary.failed) failed" : summary.label)
        .accessibilityIdentifier("activity-run-row")
    }

    private func line(_ summary: TranscriptRunSummary) -> some View {
        HStack(spacing: Metrics.spacing.sp2) {
            ActivityStatusDot(tone: summary.tone, tokens: tokens)
            Text(summary.label)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
                .lineLimit(1)
                .truncationMode(.tail)
            if summary.failed > 0 {
                Text("· \(summary.failed) failed")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.danger)
                    .lineLimit(1)
                    .fixedSize()
            }
            if onOpen != nil {
                Image(systemName: "chevron.right")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx4)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .frame(minHeight: ActivityLayout.minRowHeight, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

// MARK: - A reply's steps line and a task's pill

/// "23 steps · read 4 sources · 3 tasks started". Wraps at large text sizes. No environment is read: the list measures
/// off-screen rows without it.
struct ReplyStepsLine: View {
    let reply: ReplySteps
    let tokens: Tokens
    let onOpen: (() -> Void)?

    var body: some View {
        Group {
            if let onOpen {
                Button(action: onOpen) { line }
                    .buttonStyle(.plain)
                    .accessibilityHint("Shows the steps")
            } else {
                line
            }
        }
        .accessibilityLabel(reply.failed > 0 ? "\(reply.line), \(reply.failed) failed" : reply.line)
        .accessibilityIdentifier("reply-steps-line")
    }

    private var line: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            if onOpen != nil {
                Image(systemName: "chevron.right")
                    .font(.manta(size: Metrics.type.xs))
                    .foregroundColor(tokens.tx4)
                    .accessibilityHidden(true)
            }
            text
                .font(.manta(size: Metrics.type.small))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .frame(minHeight: ActivityLayout.minRowHeight)
        .contentShape(Rectangle())
    }

    private var text: Text {
        let words = Text(reply.line).foregroundColor(tokens.tx3)
        guard reply.failed > 0 else { return words }
        return Text("\(words)\(Text(" · \(reply.failed) failed").foregroundColor(tokens.danger))")
    }
}

/// A task the agent started, always one line: the title gives way first.
struct TaskPillView: View {
    let pill: TaskPill
    let tokens: Tokens
    let onOpen: (() -> Void)?

    var body: some View {
        Group {
            if let onOpen {
                Button(action: onOpen) { content }.buttonStyle(.plain)
            } else {
                content
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(pill.spoken)
        .accessibilityAddTraits(onOpen == nil ? [] : .isButton)
        .accessibilityAction { onOpen?() }
        .accessibilityIdentifier("reply-task-pill")
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.bottom, Metrics.spacing.sp2)
    }

    private var content: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Circle()
                .fill(color)
                .frame(width: 8, height: 8)
            Text(pill.title)
                .foregroundColor(tokens.tx1)
                .lineLimit(1)
                .truncationMode(.tail)
            Text("· \(pill.words)")
                .foregroundColor(tokens.tx2)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: 0)
            if let date = ChatClock.date(epochMs: pill.at) {
                Text(ChatClock.time(date))
                    .foregroundColor(tokens.tx3)
                    .lineLimit(1)
            }
        }
        .font(.manta(size: Metrics.type.small))
        .padding(.horizontal, Metrics.spacing.sp3)
        .frame(minHeight: ActivityLayout.minRowHeight)
        .background(tokens.panel, in: Capsule())
        .overlay(Capsule().stroke(tokens.borderSubtle, lineWidth: Metrics.spacing.spPx))
        .contentShape(Capsule())
    }

    private var color: Color {
        switch pill.tone {
        case "run", "ok": return tokens.ok
        case "you": return tokens.accent
        case "wait": return tokens.warn
        case "bad": return tokens.danger
        default: return tokens.tx4
        }
    }
}

// MARK: - The Activity sheet

/// The detail sheet for one run. Follows the live run: it reads the run from the
/// store on every render, so new calls append and running rows flip to done
/// without the sheet closing.
struct ActivitySheet: View {
    @ObservedObject var store: ChatSessionStore
    let runID: String
    let tokens: Tokens
    /// A task row was tapped. The CALLER dismisses this sheet and pushes the
    /// subagent screen full-screen — a subagent transcript is content
    /// navigation, which does not belong inside a sheet (spec §1.5).
    let onOpenSubagent: (SubagentSession) -> Void

    @Environment(\.dismiss) private var dismiss
    /// The user's own expand/collapse intent per call (part id). User intent
    /// always beats the state-driven default.
    @State private var userToggled: [String: Bool] = [:]
    /// The same for the runs of a whole reply's list (run id).
    @State private var openRuns: [String: Bool] = [:]
    /// Opened from the working line: the last run the turn's tail showed, kept once it settles into the transcript.
    @State private var lastRunID: String?
    /// "Show reasoning & full output" (desktop Ctrl+O): app-wide, persisted.
    @AppStorage(TranscriptDisplayOptions.defaultsKey) private var showDetails = false

    var body: some View {
        // The id names a whole reply (its steps line) or one run (the working line, a run of the reply).
        let working = runID == ActivityTarget.workingID
        let reply = working ? nil : store.replySteps(id: runID)
        let run = working
            ? store.trailingRun ?? lastRunID.flatMap { store.activityRun(id: $0) }
            : reply == nil ? store.activityRun(id: runID) : nil
        NavigationStack {
            Group {
                if let reply {
                    replyList(reply)
                } else if let run {
                    callList(run)
                } else if working {
                    // Nothing to list yet: the title says so.
                    Color.clear
                } else {
                    unavailable
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { displayOptionsMenu }
                ToolbarItem(placement: .principal) {
                    if let reply {
                        headline(reply.headline.title, reply.headline.rest)
                    } else if working && store.running {
                        workingTitle(run)
                    } else {
                        titleBlock(run)
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .onChange(of: store.trailingRun?.id, initial: true) { _, id in
            if let id { lastRunID = id }
        }
        .onChange(of: store.running) { _, running in
            guard working else { return }
            if running {
                lastRunID = store.trailingRun?.id
            } else if lastRunID == nil {
                // The turn ended without a command to show: the sheet goes with its line.
                dismiss()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("activity-sheet")
    }

    /// The display switch. It goes through `setShowDetails` so an open transcript
    /// re-maps (reasoning rows appear) as well as this sheet's own output.
    private var displayOptionsMenu: some View {
        Menu {
            Toggle(
                "Show reasoning & full output",
                isOn: Binding(
                    get: { showDetails },
                    set: { TranscriptDisplayOptions.setShowDetails($0) }
                )
            )
        } label: {
            Image(systemName: "ellipsis.circle")
        }
        .accessibilityLabel("Display options")
        .accessibilityIdentifier("activity-display-options")
    }

    /// The run summary over "running" or the total duration.
    private func titleBlock(_ run: ToolRun?) -> some View {
        let summary = run?.view
        let status: String
        if summary?.running == true {
            status = "running"
        } else {
            status = ChatDuration.text(seconds: run?.totalDurationSeconds) ?? ""
        }
        return headline(summary?.label ?? "Activity", status)
    }

    /// The running turn's title: what ran over "running · elapsed · tokens", failures in red.
    private func workingTitle(_ run: ToolRun?) -> some View {
        let title = run?.view.label ?? (store.turnRan ? "Activity" : "No commands yet")
        let failed = run?.view.failed ?? 0
        let start = store.runningStart
        let turnTokens = store.liveTurnTokens
        return TimelineView(.periodic(from: .now, by: 1)) { context in
            let elapsed = start.map { SessionTimerFormat.elapsed(context.date.timeIntervalSince($0)) }
            let status = WorkingLine.status(elapsed: elapsed, tokens: turnTokens)
            VStack(spacing: 1) {
                Text(title)
                    .font(.headline)
                    .lineLimit(1)
                Group {
                    if failed > 0 {
                        Text("\(status)\(Text(" · \(failed) failed").foregroundColor(tokens.danger))")
                    } else {
                        Text(status)
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func headline(_ title: String, _ status: String) -> some View {
        VStack(spacing: 1) {
            Text(title)
                .font(.headline)
                .lineLimit(1)
            if !status.isEmpty {
                Text(status)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// One line per run, in the box's words, with the tasks it started by name; a tap shows its calls.
    private func replyList(_ reply: ReplySteps) -> some View {
        List {
            fallbackNote(reply.runs.contains(where: \.isFallback))
            ForEach(reply.runs) { run in
                let row = reply.row(for: run)
                let open = openRuns[run.id] ?? (reply.runs.count == 1)
                Button { openRuns[run.id] = !open } label: {
                    stepRow(row, failed: run.view.failed, at: run.startDate, open: open)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("activity-step-row")
                if open {
                    ForEach(run.parts, id: \.id) { callRow($0, calls: run.view.calls) }
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    private func stepRow(_ row: StepRow, failed: Int, at: Date?, open: Bool) -> some View {
        HStack(alignment: .top, spacing: Metrics.spacing.sp2) {
            Image(systemName: Self.icon(row.kind))
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
                .frame(width: 20)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Metrics.spacing.spPx) {
                Text(row.title)
                    .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                    .foregroundColor(tokens.tx1)
                if failed > 0 {
                    Text("\(failed) failed")
                        .font(.manta(size: Metrics.type.xs))
                        .foregroundColor(tokens.danger)
                }
                if !row.detail.isEmpty {
                    Text(row.detail)
                        .font(.manta(size: Metrics.type.xs))
                        .foregroundColor(tokens.tx3)
                }
                ForEach(Array(row.tasks.enumerated()), id: \.offset) { _, task in
                    let who = task.jobId.flatMap { store.taskJobs[$0]?.agentName }
                    Text(who.map { "\($0) · \(task.title)" } ?? task.title)
                        .font(.manta(size: Metrics.type.xs))
                        .foregroundColor(tokens.tx2)
                }
            }
            Spacer(minLength: 0)
            if let at {
                Text(ChatClock.time(at))
                    .font(.manta(size: Metrics.type.twoXS))
                    .foregroundColor(tokens.tx4)
            }
            Image(systemName: "chevron.right")
                .font(.manta(size: Metrics.type.xs))
                .foregroundColor(tokens.tx4)
                .rotationEffect(.degrees(open ? 90 : 0))
                .accessibilityHidden(true)
        }
        .frame(minHeight: ActivityLayout.minRowHeight)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
    }

    private static func icon(_ kind: String) -> String {
        switch kind {
        case "read": return "doc.text"
        case "list": return "list.bullet"
        case "search": return "magnifyingglass"
        case "fetch", "websearch": return "globe"
        case "edit", "write": return "pencil"
        case "bash": return "terminal"
        case "delegate": return "paperplane"
        default: return "wrench.and.screwdriver"
        }
    }

    // A box that predates the run view groups nothing and words nothing: the calls are listed raw, with this note.
    // On a current box a neutral line is transient (a rebuild's repair, a read made before the capabilities
    // resolved), so the note only says "update" when the capability is verifiably absent.
    @ViewBuilder
    private func fallbackNote(_ isFallback: Bool) -> some View {
        if let note = ActivityFallbackNote.text(isFallback: isFallback, hasRuns: store.transcriptRunsAvailable) {
            Text(note)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("activity-update-note")
        }
    }

    private func callRow(_ part: OpencodePart, calls: Int) -> some View {
        ActivityCallRow(
            part: part,
            callCount: calls,
            userToggled: userToggled[part.id],
            tokens: tokens,
            onToggle: { userToggled[part.id] = $0 },
            onOpenSubagent: onOpenSubagent
        )
    }

    private func callList(_ run: ToolRun) -> some View {
        let calls = run.view.calls
        return List {
            fallbackNote(run.isFallback)
            ForEach(run.parts, id: \.id) { callRow($0, calls: calls) }
        }
        .listStyle(.insetGrouped)
    }

    /// The run is no longer anywhere in the transcript (for example the
    /// transcript was replaced under the sheet). Say so instead of showing an
    /// empty list.
    private var unavailable: some View {
        Text("This activity is no longer in the transcript.")
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(tokens.tx3)
            .multilineTextAlignment(.center)
            .padding(Metrics.spacing.sp3)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - One call

/// One call row: status glyph · label · duration, the target under it in mono
/// (middle-truncated), and — tapped — its detail inline.
struct ActivityCallRow: View {
    let part: OpencodePart
    let callCount: Int
    let userToggled: Bool?
    let tokens: Tokens
    let onToggle: (Bool) -> Void
    let onOpenSubagent: (SubagentSession) -> Void

    @AppStorage(TranscriptDisplayOptions.defaultsKey) private var showDetails = false

    /// The box's wording for this call; a call it did not describe reads by its raw tool id.
    private var activity: TranscriptActivityView { TranscriptPartView.of(part)?.activity ?? ToolActivity.neutralActivity(of: part) }
    /// The call's CURRENT status: a task or `delegate` call is resolved against its child session / job record (the status
    /// half of `TaskStatusResolver`), which the box's wording does not know.
    private var status: ActivityStatus { ToolActivity.status(of: part) }
    private var detail: ToolActivity.Detail { ToolActivity.detail(of: part) }

    /// A task is a SESSION, not a tool call: it navigates, it never expands.
    private var subagent: SubagentSession? {
        activity.kind == .task ? ChatSubagentMapper.session(from: part) : nil
    }

    /// A task row is tappable only when its child session is known — a task not
    /// yet stamped with one has nothing to open (no dead tap).
    private var canOpenSubagent: Bool {
        subagent?.childSessionId?.isEmpty == false
    }

    private var expandable: Bool {
        activity.kind != .task && !detail.isEmpty
    }

    private var expanded: Bool {
        expandable && ActivityDisclosure.expanded(
            callCount: callCount,
            status: status,
            isTool: part.type == "tool",
            userToggled: userToggled,
            kind: activity.kind,
            verbose: showDetails
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            if expandable || canOpenSubagent {
                Button(action: tap) { header }
                    .buttonStyle(.plain)
            } else {
                header
            }
            if expanded {
                detailView
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("activity-call-row")
    }

    private func tap() {
        if let subagent, canOpenSubagent {
            onOpenSubagent(subagent)
        } else if expandable {
            onToggle(!expanded)
        }
    }

    @MainActor
    private var header: some View {
        let target = activity.target
        return VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            HStack(spacing: Metrics.spacing.sp2) {
                ActivityStatusGlyph(status: status, tokens: tokens)
                Text(activity.label)
                    .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                    .foregroundColor(tokens.tx1)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
                durationView
                if expandable {
                    Image(systemName: "chevron.right")
                        .font(.manta(size: Metrics.type.xs))
                        .foregroundColor(tokens.tx4)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                } else if canOpenSubagent {
                    // A navigation push, so it is never rotated.
                    Image(systemName: "chevron.right")
                        .font(.manta(size: Metrics.type.xs))
                        .foregroundColor(tokens.tx4)
                }
            }
            if !target.isEmpty {
                Text(target)
                    .font(.manta(size: Metrics.type.xs, design: .monospaced))
                    .foregroundColor(tokens.tx4)
                    .lineLimit(1)
                    // Middle-ellipsis: a long project-root prefix truncates at the
                    // tail and every path under it collapses to the same prefix,
                    // so the part that tells two paths apart survives.
                    .truncationMode(.middle)
                    .padding(.leading, Metrics.type.stepDot + Metrics.spacing.sp2)
            }
        }
        .frame(minHeight: ActivityLayout.minRowHeight, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var durationView: some View {
        if let text = ChatDuration.text(seconds: ToolActivity.durationSeconds(of: part)) {
            durationText(text)
        } else if status == .running, let start = ToolActivity.startMs(of: part) {
            // A running call ticks, so it reads as alive rather than stuck.
            TimelineView(.periodic(from: .now, by: 1)) { context in
                durationText(ChatDuration.text(seconds: max(0, context.date.timeIntervalSince1970 - start / 1000)) ?? "")
            }
        }
    }

    private func durationText(_ text: String) -> some View {
        Text(text)
            .font(.manta(size: Metrics.type.twoXS))
            .monospacedDigit()
            .foregroundColor(tokens.tx4)
    }

    // MARK: Detail

    @ViewBuilder
    private var detailView: some View {
        let d = detail
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            // Copy gives the FULL text, whatever the wells below trim.
            if let copyText = ToolActivity.copyText(of: part) {
                HStack {
                    Spacer(minLength: 0)
                    TranscriptCopyButton(text: copyText, tokens: tokens)
                }
            }
            if let command = d.command {
                codeWell(command, lineLimit: 12)
            }
            if let path = d.path {
                codeWell(path, lineLimit: 6)
            }
            if let arguments = d.arguments {
                codeWell(arguments, lineLimit: 8)
            }
            if let diff = d.diff {
                diffWell(diff)
            }
            // An edit's or write's output only ever echoes "applied
            // successfully"; its diff (above) is the record.
            if let output = d.output, activity.kind != .edit, activity.kind != .write {
                outputWell(output)
            }
            if let error = d.error {
                Text(error)
                    .textSelection(.enabled)
                    .font(.manta(size: Metrics.type.xs, design: .monospaced))
                    .foregroundColor(tokens.danger)
                    .lineLimit(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityIdentifier("activity-call-detail")
    }

    /// The call's output (see `ActivityOutputWell`).
    private func outputWell(_ output: String) -> some View {
        ActivityOutputWell(partID: part.id, output: output, verbose: showDetails, tokens: tokens)
    }

    private func codeWell(_ text: String, lineLimit: Int?) -> some View {
        Text(text)
            .textSelection(.enabled)
            .font(.manta(size: Metrics.type.xs, design: .monospaced))
            .foregroundColor(tokens.tx3)
            .lineLimit(lineLimit)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Metrics.spacing.sp2)
            .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.xs))
    }

    private func diffWell(_ diff: String) -> some View {
        Text(ActivityDiff.attributed(diff, tokens: tokens))
            .textSelection(.enabled)
            .font(.manta(size: Metrics.type.xs, design: .monospaced))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Metrics.spacing.sp2)
            .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.xs))
    }
}

// MARK: - Output well

/// A call's output: the tailed preview, or — with "Show reasoning & full
/// output" on — the last 2,000 lines in a scroll well with an EXPLICIT height
/// (a vertical `ScrollView` inside a self-sizing `List` row collapses without
/// one), plus a note when it was trimmed.
///
/// The trimmed text is computed ONCE per `(part id, output length, verbose)` in
/// a `.task`, not in `body`: splitting a 50,000-line output on every re-render
/// (the sheet re-renders on every store change while a run is live) is what
/// would freeze it.
private struct ActivityOutputWell: View {
    let partID: String
    let output: String
    let verbose: Bool
    let tokens: Tokens

    @State private var shown: (text: String, trimmed: Bool)?

    private var key: String { "\(partID)|\(output.utf8.count)|\(verbose)" }

    var body: some View {
        Group {
            if let shown {
                if verbose { verboseWell(shown) } else { plainWell(shown.text) }
            } else {
                // Reserve a row's height until the first computation lands.
                Color.clear.frame(height: 44)
            }
        }
        .task(id: key) {
            shown = ToolActivity.outputForDisplay(output, verbose: verbose)
        }
    }

    private func plainWell(_ text: String) -> some View {
        Text(TranscriptLinkify.attributed(text, linkColor: tokens.accent))
            .textSelection(.enabled)
            .font(.manta(size: Metrics.type.xs, design: .monospaced))
            .foregroundColor(tokens.tx3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Metrics.spacing.sp2)
            .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.xs))
    }

    private func verboseWell(_ shown: (text: String, trimmed: Bool)) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            ScrollView(.vertical) {
                Text(TranscriptLinkify.attributed(shown.text, linkColor: tokens.accent))
                    .textSelection(.enabled)
                    .font(.manta(size: Metrics.type.xs, design: .monospaced))
                    .foregroundColor(tokens.tx3)
                    .lineLimit(nil)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Metrics.spacing.sp2)
            }
            .frame(height: Self.wellHeight(for: shown.text))
            .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.xs))
            if shown.trimmed {
                Text("Showing the last \(ToolOutputPreview.verboseMaxLines.formatted()) lines \u{2014} Copy gets the full output")
                    .font(.manta(size: Metrics.type.twoXS))
                    .foregroundColor(tokens.tx4)
            }
        }
    }

    /// `min(480, estimated content height)`. The estimate counts a long line as
    /// several (about 60 characters per line on a phone), so a single huge line
    /// is not squeezed into one row — it scrolls inside the well either way.
    private static let maxHeight: CGFloat = 480

    private static func wellHeight(for text: String) -> CGFloat {
        var lines = 1
        for byte in text.utf8 where byte == UInt8(ascii: "\n") { lines += 1 }
        let estimated = max(lines, text.utf8.count / 60)
        let lineHeight = MantaDynamicType.scaled(Metrics.type.xs) * 1.4
        let height = CGFloat(estimated) * lineHeight + 2 * Metrics.spacing.sp2
        return min(maxHeight, height)
    }
}

// MARK: - Diff colouring

/// A unified diff with added lines green, removed lines red, headers quiet.
/// Capped so a huge diff cannot make a self-sizing row enormous.
enum ActivityDiff {
    static let maxLines = 60

    enum LineKind: Equatable {
        case added, removed, header, context
    }

    static func kind(of line: String) -> LineKind {
        if line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("@@") || line.hasPrefix("diff ") || line.hasPrefix("index ") {
            return .header
        }
        if line.hasPrefix("+") { return .added }
        if line.hasPrefix("-") { return .removed }
        return .context
    }

    /// The lines to draw (capped) and whether any were cut.
    static func visibleLines(_ diff: String) -> (lines: [String], truncated: Bool) {
        let all = diff.components(separatedBy: "\n")
        guard all.count > maxLines else { return (all, false) }
        return (Array(all.prefix(maxLines)), true)
    }

    static func attributed(_ diff: String, tokens: Tokens) -> AttributedString {
        let (lines, truncated) = visibleLines(diff)
        var out = AttributedString()
        for (index, line) in lines.enumerated() {
            var piece = AttributedString(index < lines.count - 1 || truncated ? line + "\n" : line)
            switch kind(of: line) {
            case .added: piece.foregroundColor = tokens.ok
            case .removed: piece.foregroundColor = tokens.danger
            case .header: piece.foregroundColor = tokens.tx4
            case .context: piece.foregroundColor = tokens.tx3
            }
            out += piece
        }
        if truncated {
            var more = AttributedString("…")
            more.foregroundColor = tokens.tx4
            out += more
        }
        return out
    }
}
