import Foundation

// ===========================================================================
// The rules of a project's page where side chats are on: what the list of
// lines takes over from today's page, and what counts as seen.
// ===========================================================================

enum AskPage {
    /// The page keeps its spinner until the box has said whether there is a list, or can't.
    static func isReading(answered: Bool, offline: Bool, error: String?) -> Bool {
        !answered && !offline && error == nil
    }

    /// "Now" under the list: the running work that no line has among its steps.
    static func untied(_ now: [WorkNowRow], lines: [AskLine]) -> [WorkNowRow] {
        let tied = Set(lines.flatMap(\.runs).map(\.id))
        return now.filter { row in row.jobId.map { !tied.contains($0) } ?? true }
    }

    /// The questions that are a line's: their row stands for them.
    static func questions(_ lines: [AskLine]) -> Set<String> {
        lines.reduce(into: []) { $0.formUnion(lineCards($1)) }
    }

    /// The cards a side chat shows: its question, and those held on its work items.
    static func lineCards(_ line: AskLine) -> Set<String> {
        Set([line.question?.id].compactMap { $0 } + (line.held ?? []))
    }

    /// The cards the main conversation shows, as the desktop's: its lines' questions, but none held on a work item.
    static func mainCards(_ lines: [AskLine]) -> Set<String> {
        Set(lines.compactMap(\.question).filter { $0.held != true }.map(\.id))
    }

    /// Is this card one of `ids`: a question's own id, or the item a held question is on.
    static func isLineQuestion(_ decision: Decision, _ ids: Set<String>) -> Bool {
        switch decision.source {
        case .question(let question): return ids.contains(question.id)
        case .wait(let wait): return wait.waitId.map(ids.contains) ?? false
        }
    }

    /// The done rows on screen count only with their page in front and the app active.
    static func seenNow(onScreen: Set<String>, inFront: Bool, active: Bool) -> Set<String> {
        inFront && active ? onScreen : []
    }
}
