import Foundation

// ===========================================================================
// The one steps line of a finished reply (iPhone parity P4): which runs belong
// to which reply, and what the line and its sheet say. The grouping rule and the
// words are in StepWords.swift.
// ===========================================================================

struct ReplySteps: Equatable, Sendable, Identifiable {
    /// `steps-<last run id>`: older messages loaded above can add runs to a reply, never after its last one.
    let id: String
    let runs: [ToolRun]
    let steps: Int
    let failed: Int
    let line: String

    /// nil when the reply ran nothing that counts.
    init?(runs: [ToolRun]) {
        let steps = runs.reduce(0) { $0 + $1.view.calls }
        guard steps > 0, let last = runs.last else { return nil }
        id = "steps-" + last.id
        self.runs = runs
        self.steps = steps
        failed = runs.reduce(0) { $0 + $1.view.failed }
        line = StepWords.line(steps: steps, calls: runs.flatMap(Self.calls))
    }

    /// The line's first phrase, and the others: the sheet's title and what is under it.
    var headline: (title: String, rest: String) {
        let phrases = line.components(separatedBy: " · ")
        return (phrases.first ?? line, phrases.dropFirst().joined(separator: " · "))
    }

    func row(for run: ToolRun) -> StepRow {
        StepWords.row(label: run.view.label, calls: Self.calls(run), fallback: run.isFallback)
    }

    static func calls(_ run: ToolRun) -> [StepCall] {
        run.parts.filter { $0.type == "tool" }.map { part in
            let state = ToolActivity.state(of: part)
            let input = ChatJSON.object(state["input"])
            let activity = TranscriptPartView.of(part)?.activity
            let output = ChatJSON.string(state["output"]) ?? ""
            var status = ChatJSON.string(state["status"]) ?? ""
            // A `delegate` call reads as running while its job runs (`TaskStatusResolver`); the call itself is done.
            if status == "running", !output.isEmpty, TaskStatusResolver.isDelegateTool(part) { status = "completed" }
            return StepCall(
                tool: ToolActivity.toolName(of: part), kind: activity?.kind.rawValue, status: status, output: output,
                label: activity?.label ?? "", title: ChatJSON.string(input?["title"]) ?? "",
                description: ChatJSON.string(input?["description"]) ?? "", agent: ChatJSON.string(input?["agent"]) ?? "")
        }
    }
}

/// The summaries already worked out, so a streamed frame doesn't read every finished reply's calls again. Owned by
/// one chat's store.
final class ReplyStepsCache {
    private var byID: [String: ReplySteps] = [:]

    func steps(for runs: [ToolRun]) -> ReplySteps? {
        guard let last = runs.last else { return nil }
        if let kept = byID["steps-" + last.id], kept.runs == runs { return kept }
        let made = ReplySteps(runs: runs)
        byID["steps-" + last.id] = made
        return made
    }
}

extension ReplySteps {
    /// The transcript as drawn: tool runs out, one steps line per finished reply (`ReplyTurns`). A reply folded into a
    /// background row gets its own line inside it.
    static func collapse(
        _ blocks: [TranscriptBlock], running: Bool,
        make: ([ToolRun]) -> ReplySteps?
    ) -> [TranscriptBlock] {
        let lastIndex = blocks.count - 1
        let folded = blocks.enumerated().map { index, block -> TranscriptBlock in
            guard case .background(let row) = block else { return block }
            return .background(row.mapMembers { replies, isLast in
                collapse(replies, running: running && index == lastIndex && isLast, make: make)
            })
        }
        return ReplyTurns.collapse(folded, running: running) { block -> TurnBlockRole<ToolRun> in
            switch block {
            case .activity(let run): return .run(run)
            case .user, .command, .passedOn, .background, .sessionDeleted, .queuedPrompt: return .boundary
            case .handoffRow(let row): return row.text == nil ? .content : .boundary
            case .file(let attachment):
                if case .userFiles = attachment.kind { return .boundary }
                return .content
            case .turnFooter: return .footer
            default: return .content
            }
        } line: { runs in
            make(runs).map(TranscriptBlock.replySteps)
        }
    }
}

extension ToolRun {
    /// When its first call started.
    var startDate: Date? {
        ChatClock.date(epochMs: parts.compactMap { ToolActivity.startMs(of: $0) }.min())
    }
}
