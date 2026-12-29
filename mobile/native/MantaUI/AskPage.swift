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
        Set(lines.compactMap(\.question?.id))
    }

    static func isLineQuestion(_ decision: Decision, _ ids: Set<String>) -> Bool {
        guard case .question(let question) = decision.source else { return false }
        return ids.contains(question.id)
    }

    /// The done rows on screen count only with their page in front and the app active.
    static func seenNow(onScreen: Set<String>, inFront: Bool, active: Bool) -> Set<String> {
        inFront && active ? onScreen : []
    }
}
