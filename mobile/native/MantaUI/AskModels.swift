import Foundation

// ===========================================================================
// What `asks:list` and `asks:find` answer and the `asks.changed` event carries
// (`src/shared/askTypes.ts`). Tolerant: a state this build doesn't know, a
// missing optional field or an extra field never fails the whole list.
// ===========================================================================

/// Where a line stands, which is also the group it is listed in.
enum AskState: String, CaseIterable, Decodable, Equatable, Sendable {
    case running, needs, stopped, waiting, done, earlier

    /// A state this build doesn't know is an open one, listed under Waiting so that no line vanishes.
    init(from decoder: Decoder) throws {
        self = AskState(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .waiting
    }
}

/// A run of the line's, shown as one folded step inside it.
struct AskRun: Decodable, Equatable, Sendable {
    var id: String
    var line: String
    var state: String
    /// The step's conversation. Absent: the step shows but doesn't open.
    var sessionId: String? = nil
}

/// What opens when the line is pressed.
struct AskTarget: Decodable, Equatable, Sendable {
    var sessionId: String
    /// Set for something done on the spot: the message of the main conversation to open at.
    var messageId: String? = nil
    var cwd: String
}

struct AskQuestion: Decodable, Equatable, Sendable {
    var id: String
    var text: String
    /// It is held on a work item (`id` is the item's): only its card answers it, never the text box.
    var held: Bool? = nil
}

struct AskLine: Decodable, Equatable, Identifiable, Sendable {
    var id: String
    var title: String
    var state: AskState
    /// The user dropped it: listed as `earlier`, and says "Dropped" rather than "Done".
    var dropped: Bool
    /// The second line: one plain sentence on what is true now.
    var line: String
    var result: String?
    var link: String?
    /// For a `waiting` line: when what it waits for is due, in ms.
    var until: Double?
    /// When the line last moved, in ms.
    var movedAt: Double
    var question: AskQuestion?
    /// The line's work items with a waiting question (their `waitId`): its conversation shows their cards.
    /// Absent on an older box.
    var held: [String]?
    var seen: Bool
    var open: AskTarget
    var runs: [AskRun]

    init(id: String, title: String = "", state: AskState, dropped: Bool = false, line: String = "",
         result: String? = nil, link: String? = nil, until: Double? = nil, movedAt: Double = 0,
         question: AskQuestion? = nil, held: [String]? = nil, seen: Bool = false,
         open: AskTarget = AskTarget(sessionId: "", cwd: ""), runs: [AskRun] = []) {
        self.id = id
        self.title = title
        self.state = state
        self.dropped = dropped
        self.line = line
        self.result = result
        self.link = link
        self.until = until
        self.movedAt = movedAt
        self.question = question
        self.held = held
        self.seen = seen
        self.open = open
        self.runs = runs
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, state, dropped, line, result, link, until, movedAt, question, held, seen, open, runs
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        state = try c.decode(AskState.self, forKey: .state)
        dropped = try c.decodeIfPresent(Bool.self, forKey: .dropped) ?? false
        line = try c.decode(String.self, forKey: .line)
        result = try c.decodeIfPresent(String.self, forKey: .result)
        link = try c.decodeIfPresent(String.self, forKey: .link)
        until = try c.decodeIfPresent(Double.self, forKey: .until)
        movedAt = try c.decode(Double.self, forKey: .movedAt)
        question = try c.decodeIfPresent(AskQuestion.self, forKey: .question)
        held = try c.decodeIfPresent([String].self, forKey: .held)
        seen = try c.decodeIfPresent(Bool.self, forKey: .seen) ?? false
        open = try c.decode(AskTarget.self, forKey: .open)
        runs = try c.decodeIfPresent([AskRun].self, forKey: .runs) ?? []
    }
}

/// A user message that opened a line or joined one.
struct AskFiled: Decodable, Equatable, Sendable {
    var messageId: String
    var ask: String
    /// "opened" or "added"; `AskWords.filedWord` says it.
    var how: String
}

/// The sentence that says a line is finished, for the main conversation.
struct AskFinish: Decodable, Equatable, Sendable {
    var ask: String
    var title: String
    var text: String
    var messageId: String
    var sessionId: String
    var at: Double
}

struct AsksContent: Equatable, Sendable {
    /// Newest movement first.
    var asks: [AskLine]
    var untied: Int
    var filed: [AskFiled]
    var finishes: [AskFinish]
}

/// `{enabled: false}` (side chats off for the project) is not an empty list.
enum AsksList: Decodable, Equatable, Sendable {
    case disabled
    case enabled(AsksContent)

    private enum CodingKeys: String, CodingKey { case enabled, asks, untied, filed, finishes }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard try c.decode(Bool.self, forKey: .enabled) else {
            self = .disabled
            return
        }
        self = .enabled(AsksContent(
            asks: try c.decode([AskLine].self, forKey: .asks),
            untied: try c.decodeIfPresent(Int.self, forKey: .untied) ?? 0,
            filed: try c.decodeIfPresent([AskFiled].self, forKey: .filed) ?? [],
            finishes: try c.decodeIfPresent([AskFinish].self, forKey: .finishes) ?? []))
    }
}

/// The `asks.changed` event's payload: read that project's list again.
struct AsksChangedHint: Decodable, Equatable, Sendable {
    var project: String
}

/// What the transcript of a side chat, or of a project's main chat, adds where side chats are on.
struct TranscriptAsks: Equatable, Sendable {
    /// The line this conversation is; nil: the project's main one.
    var line: AskLine?
    /// Every line of the project: what a link names.
    var lines: [AskLine]
    var filed: [AskFiled] = []
    var finishes: [AskFinish] = []
}

/// A link drawn inside a transcript row, under its content. Never a row of its own.
enum AskRowLink: Equatable, Sendable {
    /// Under a message the user wrote in the main chat: back there, at that message.
    case show(sessionId: String, messageId: String)
    /// A line named in the main chat. `prefix`: "Following" or "Added to"; none on the finish sentence.
    case line(ask: String, prefix: String?, title: String, state: AskState, dropped: Bool)
}

/// What `asks:find` is asked about.
enum AskLookup: Hashable, Sendable {
    case session(String)
    case question(String)

    /// Alerts and Home name a question's card `question:<id>`, and a question held on a work item
    /// `wait:<item id>:<seq>`; `asks:find` takes the bare id. nil: neither.
    static func of(decisionKey key: String) -> AskLookup? {
        guard let colon = key.firstIndex(of: ":") else { return nil }
        var id = key[key.index(after: colon)...]
        switch key[..<colon] {
        case "question": break
        case "wait":
            guard let seq = id.lastIndex(of: ":") else { return nil }
            id = id[..<seq]
        default: return nil
        }
        return id.isEmpty ? nil : .question(String(id))
    }
}

/// What `asks:find` answers: which line, in which project.
struct AskPlace: Decodable, Equatable, Sendable {
    var project: String
    var ask: String
    /// The line's title. A box that doesn't send it is still understood.
    var title: String? = nil
    /// Set for a line done on the spot, which opens the main conversation there.
    var messageId: String? = nil
}
