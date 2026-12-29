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

    /// Where the links and steps go. `owners` is, for each transcript row before them, the message it draws (nil:
    /// none). A link goes on its message's last row, the steps after it, and those with no row go at the end.
    static func placement(messages: [OpencodeMessage], owners: [String?], asks: TranscriptAsks)
        -> (links: [Int: [AskRowLink]], steps: [Int: [AskRun]], atEnd: [AskRun]) {
        var last: [String: Int] = [:]
        for (index, owner) in owners.enumerated() {
            if let owner { last[owner] = index }
        }
        let drawn = Set(last.keys)
        var links: [Int: [AskRowLink]] = [:]
        func add(_ link: AskRowLink, under message: String) {
            if let index = last[message], links[index]?.contains(link) != true { links[index, default: []].append(link) }
        }
        if let line = asks.line {
            for m in messages where m.info.role.rawValue == "user" && m.info.askManta == nil {
                if let from = m.info.askFrom { add(.show(sessionId: from.sessionId, messageId: from.messageId), under: m.info.id) }
            }
            let placed = AskWords.runsByRow(messages, drawn: drawn, runs: line.runs)
            var steps: [Int: [AskRun]] = [:]
            for (message, runs) in placed.byRow {
                if let index = last[message] { steps[index, default: []] += runs }
            }
            return (links, steps, placed.atEnd)
        }
        let byID = Dictionary(asks.lines.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        // A line the list doesn't hold has no title to say and nothing to open: it is left out.
        func link(_ ask: String, _ prefix: String?) -> AskRowLink? {
            byID[ask].map { .line(ask: $0.id, prefix: prefix, title: $0.title, state: $0.state, dropped: $0.dropped) }
        }
        for m in messages {
            if let done = m.info.askDone, let named = link(done.ask, nil) { add(named, under: m.info.id) }
        }
        let filed = AskWords.filedByRow(messages, drawn: drawn, filed: asks.filed)
        for m in messages {
            for f in filed[m.info.id] ?? [] {
                if let named = link(f.ask, AskWords.filedWord(f.how)) { add(named, under: m.info.id) }
            }
        }
        return (links, [:], [])
    }

    /// The done rows on screen count only with their page in front and the app active.
    static func seenNow(onScreen: Set<String>, inFront: Bool, active: Bool) -> Set<String> {
        inFront && active ? onScreen : []
    }
}
