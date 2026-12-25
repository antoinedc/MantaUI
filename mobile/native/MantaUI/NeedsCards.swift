import Foundation

// ===========================================================================
// What waits for the person, as Home and a project's page draw it: the Swift
// port of `src/renderer/work/needsCards.ts` (and the words it takes from
// `agents/trackerView.ts`). Same cards, same words, longest waiting first.
// ===========================================================================

/// Skips an element that doesn't decode, so one odd row never hides the list.
private struct LenientList<Element: Decodable & Sendable>: Decodable, Sendable {
    let values: [Element]

    private struct Maybe: Decodable {
        let value: Element?
        init(from decoder: Decoder) throws { value = try? Element(from: decoder) }
    }

    init(from decoder: Decoder) throws {
        values = try decoder.singleValueContainer().decode([Maybe].self).compactMap(\.value)
    }
}

struct TaskQuestionView: Codable, Equatable, Sendable {
    struct Option: Codable, Equatable, Sendable {
        var label: String
        var description: String?
    }

    struct Question: Codable, Equatable, Sendable {
        var question: String
        var options: [Option]
        var multiple: Bool?
    }

    var id: String
    var project: String?
    var agentName: String
    var taskName: String?
    var questions: [Question]
    var state: String
    var askedAt: Double
    var act: QuestionAct?
    /// Why the last answer didn't arrive.
    var error: String? = nil
}

struct ItemWaitView: Codable, Equatable, Sendable {
    struct Next: Codable, Equatable, Sendable {
        var kind: String
        var agentName: String?
        var step: String?
        var how: String?
    }

    /// What a failure question covers (reason "failure"): its first three tasks, and what each option does.
    struct Failure: Codable, Equatable, Sendable {
        struct Task: Codable, Equatable, Sendable {
            var number: Int?
            var title: String
        }

        var cause: String
        var tasks: [Task]
        var taskCount: Int
        var effects: [String]
    }

    var itemId: String?
    var number: Int?
    var project: String?
    var title: String
    var reason: String
    var text: String
    var since: Double
    var waitId: String?
    var holdSeq: Int?
    var question: String?
    var options: [String]?
    var optionValues: [String]?
    var recommended: String?
    var choiceOnly: Bool?
    var next: Next?
    var surfacedAt: Double?
    var refreshes: Int?
    var duty: String?
    var act: QuestionAct?
    var failure: Failure?
}

struct ChatQuestionView: Decodable, Equatable, Sendable {
    var id: String
    var slug: String
    var sessionId: String
    var question: String
    var askedAt: Double
}

struct ChatPermissionView: Decodable, Equatable, Sendable {
    var id: String
    var sessionId: String
    var project: String?
    var chatTitle: String
    var permission: String
    var target: String
    var askedAt: Double
}

struct AgentChangeView: Decodable, Equatable, Sendable {
    struct Origin: Decodable, Equatable, Sendable { var kind: String? }
    var id: String
    var kind: String
    var agentName: String
    var origin: Origin?
    var createdAt: Double?
}

struct ReviewView: Decodable, Equatable, Sendable {
    var jobId: String
    var name: String
    var project: String?
    var finishedAt: Double?
    var endedBlocked: Bool?
}

/// `agents:needs-you`.
struct NeedsYouRead: Decodable, Equatable, Sendable {
    var itemWaits: [ItemWaitView] = []
    var questions: [TaskQuestionView] = []
    var chatQuestions: [ChatQuestionView] = []
    var chatPermissions: [ChatPermissionView] = []
    var changes: [AgentChangeView] = []
    var changeProjects: [String: String?] = [:]
    var reviews: [ReviewView] = []

    init(itemWaits: [ItemWaitView] = [], questions: [TaskQuestionView] = [], chatQuestions: [ChatQuestionView] = [],
         chatPermissions: [ChatPermissionView] = [], changes: [AgentChangeView] = [],
         changeProjects: [String: String?] = [:], reviews: [ReviewView] = []) {
        self.itemWaits = itemWaits
        self.questions = questions
        self.chatQuestions = chatQuestions
        self.chatPermissions = chatPermissions
        self.changes = changes
        self.changeProjects = changeProjects
        self.reviews = reviews
    }

    private enum Keys: String, CodingKey {
        case itemWaits, questions, chatQuestions, chatPermissions, changes, changeProjects, reviews
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        func list<T: Decodable & Sendable>(_ key: Keys) throws -> [T] {
            try c.decodeIfPresent(LenientList<T>.self, forKey: key)?.values ?? []
        }
        itemWaits = try list(.itemWaits)
        questions = try list(.questions)
        chatQuestions = try list(.chatQuestions)
        chatPermissions = try list(.chatPermissions)
        changes = try list(.changes)
        changeProjects = try c.decodeIfPresent([String: String?].self, forKey: .changeProjects) ?? [:]
        reviews = try list(.reviews)
    }

    /// Cut down to one project's (a question in an agent's own conversation belongs to none).
    func ofProject(_ slug: String) -> NeedsYouRead {
        NeedsYouRead(
            itemWaits: itemWaits.filter { $0.project == slug },
            questions: questions.filter { $0.project == slug },
            chatPermissions: chatPermissions.filter { $0.project == slug },
            changes: changes.filter { (changeProjects[$0.id] ?? nil) == slug },
            changeProjects: changeProjects,
            reviews: reviews.filter { $0.project == slug })
    }
}

struct DecisionOption: Codable, Equatable, Sendable {
    var label: String
    /// What is sent.
    var value: String
    var description: String?
    var recommended: Bool
}

struct Decision: Codable, Equatable, Sendable, Identifiable {
    enum Source: Codable, Equatable, Sendable {
        case wait(ItemWaitView)
        case question(TaskQuestionView)
    }

    var key: String
    var project: String?
    var title: String
    var about: String?
    var asked: String
    var at: Double
    var options: [DecisionOption]
    /// Several questions, or a multiple choice: drawn with the chat's own answer form.
    var form: Bool
    /// Is a typed answer of one's own offered.
    var allowOwn: Bool
    var source: Source
    /// The box it was read from; its actions go to that box or nowhere.
    var box = ""

    var id: String { key }

    /// The box's `cardKey` for this decision (what a notification's `target` names).
    var cardKey: String {
        switch source {
        case .wait(let w): return "wait:\(w.waitId ?? ""):\(w.holdSeq ?? 0)"
        case .question(let q): return "question:\(q.id)"
        }
    }
}

/// Where a row the card can't answer leads; nil: the phone has no screen for it.
enum OtherAction: Equatable, Sendable {
    case projectChat(String?)
    case session(String)
}

struct OtherNeed: Equatable, Sendable, Identifiable {
    var key: String
    var project: String?
    var title: String
    var at: Double
    var open: OtherAction?
    var id: String { key }
}

/// What a settled decision says: the bold start and the rest.
struct Settled: Equatable, Sendable {
    var lead: String
    var rest: String
}

enum NeedsCards {
    private static let recommendedSuffix = #"\s*\(Recommended\)\s*$"#

    static func stripRecommended(_ label: String) -> String {
        label.replacingOccurrences(of: recommendedSuffix, with: "", options: [.regularExpression, .caseInsensitive])
    }

    static func updatedAgo(_ at: Double, now: Double) -> String {
        let age = now - at
        if age < 60_000 { return "just now" }
        func n(_ value: Int, _ unit: String) -> String { "\(value) \(unit)\(value == 1 ? "" : "s") ago" }
        let minutes = Int(age / 60_000)
        if minutes < 60 { return n(minutes, "minute") }
        let hours = minutes / 60
        if hours < 24 { return n(hours, "hour") }
        return n(hours / 24, "day")
    }

    /// "Asked 2 days ago by Manta · still relevant, …": who asked goes right after when.
    static func askedLine(_ age: String, by: String) -> String {
        if by.isEmpty { return age }
        guard let dot = age.firstIndex(of: "·") else { return "\(age) by \(by)" }
        let when = age[..<dot].trimmingCharacters(in: .whitespaces)
        return "\(when) by \(by) \(age[dot...])"
    }

    static func waitAge(_ w: ItemWaitView, now: Double) -> String {
        let asked = "Asked \(updatedAgo(w.since, now: now))"
        let refreshes = w.refreshes ?? 0
        if refreshes < 1 { return asked }
        let surfaced = w.surfacedAt ?? w.since
        if refreshes >= 2 && now - surfaced >= 86_400_000 { return "\(asked) · still open" }
        return "\(asked) · still relevant, checked \(updatedAgo(surfaced, now: now))"
    }

    static func waitQuestion(_ w: ItemWaitView) -> String {
        let own = (w.question ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !own.isEmpty { return own }
        switch w.reason {
        case "no-handler": return "Who should take the next step, or should Manta skip it?"
        case "label-repeat": return "Try once more, change the plan, or drop it?"
        case "no-next-label": return "What’s the next step, or is this done?"
        case "stuck": return "Hand it to someone else, change it, or drop it?"
        case "no-project": return "Which project is this for?"
        case "duty-conflict":
            return w.duty == "chase" ? "Who should chase this project’s stuck items?" : "Who should sort this project’s new items?"
        default:
            let text = w.text.trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? w.title : text
        }
    }

    /// What an answer and a dismissal lead to.
    static func waitNext(_ w: ItemWaitView) -> (answer: String, dismiss: String) {
        let next = w.next
        let agent = (next?.agentName).flatMap { $0.isEmpty ? nil : $0 } ?? "The agent"
        switch next?.kind ?? "sorter" {
        case "resume":
            return ("\(agent) picks this up again with your answer.",
                    next?.how == "round"
                        ? "\(agent) doesn’t pick it up again. Manta picks the next step without asking this again."
                        : "\(agent)’s step continues without this question.")
        case "manta-step":
            let step = next?.step ?? "this step"
            return ("Manta acts on your answer for “\(step)”.", "“\(step)” is closed without acting.")
        case "apply":
            if w.reason == "duty-conflict" {
                return ("The agent you choose \(w.duty == "chase" ? "chases" : "sorts") them from now on.", "Manta keeps doing it.")
            }
            return ("The item moves to the project you choose, right away.", "The item is dropped.")
        default:
            return ("Manta picks the next step with your answer.", "Manta picks the next step without asking this again.")
        }
    }

    private static func covered(_ failure: ItemWaitView.Failure) -> String {
        let rest = failure.taskCount - failure.tasks.count
        return failure.tasks.map { t in t.number.map { "#\($0) \(t.title)" } ?? t.title }.joined(separator: ", ")
            + (rest > 0 ? ", and \(rest) more" : "")
    }

    /// What happens after a failure question is answered: the chosen option's own sentence, but not the warning of a risky one.
    private static func failureNext(_ failure: ItemWaitView.Failure, _ option: DecisionOption?) -> String {
        let unsure = failure.cause == "may-have-sent" || failure.cause == "check-failed"
        switch option?.value {
        case "send-rest": return "Manta is acting on your answer."
        case "retry" where unsure: return "Manta is acting on your answer."
        case "pause":
            let n = failure.taskCount
            return n == 1 ? "The routine is paused. Turn it on again in Routines." : "The \(n) routines are paused. Turn them on again in Routines."
        default: return option?.description ?? "Manta picks the next step with your answer."
        }
    }

    private static func waitDecision(_ w: ItemWaitView, now: Double, leadName: String) -> Decision? {
        guard let waitId = w.waitId, let holdSeq = w.holdSeq, w.next != nil else { return nil }
        let labels = w.options ?? []
        let values = w.optionValues ?? labels
        let title = waitQuestion(w)
        let itemTitle = w.number.map { "#\($0) \(w.title)" } ?? w.title
        let effects = w.failure?.effects ?? []
        return Decision(
            key: "wait:\(waitId):\(holdSeq)", project: w.project, title: title,
            about: w.failure.map(covered) ?? (!itemTitle.isEmpty && itemTitle != title ? itemTitle : nil),
            asked: askedLine(waitAge(w, now: now), by: leadName), at: w.since,
            options: labels.enumerated().map { i, label in
                DecisionOption(label: label, value: i < values.count ? values[i] : label,
                               description: i < effects.count ? effects[i] : nil, recommended: label == w.recommended)
            },
            form: false, allowOwn: !(w.choiceOnly ?? false), source: .wait(w))
    }

    private static func questionDecision(_ q: TaskQuestionView, now: Double) -> Decision {
        let one = q.questions.first
        let form = q.questions.count != 1 || one?.multiple == true
        let title = one.flatMap { $0.question.isEmpty ? nil : $0.question } ?? "A question for you"
        return Decision(
            key: "question:\(q.id)", project: q.project, title: title,
            about: q.taskName.flatMap { $0.isEmpty ? nil : "on “\($0)”" },
            asked: askedLine("Asked \(updatedAgo(q.askedAt, now: now))", by: q.agentName), at: q.askedAt,
            options: form ? [] : (one?.options ?? []).map { o in
                DecisionOption(label: stripRecommended(o.label), value: o.label,
                               description: (o.description ?? "").isEmpty ? nil : o.description,
                               recommended: o.label.range(of: recommendedSuffix, options: [.regularExpression, .caseInsensitive]) != nil)
            },
            form: form, allowOwn: true, source: .question(q))
    }

    static func permissionTitle(_ c: ChatPermissionView) -> String {
        let what = c.permission == "bash" ? "run" : c.permission
        let title = c.chatTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let chat = title.isEmpty ? "A chat" : title
        return c.target.isEmpty ? "\(chat) · waiting for your permission" : "\(chat) · allow it to \(what) \(c.target)?"
    }

    static func changeTodo(_ change: AgentChangeView) -> String {
        if change.origin?.kind == "template-update" { return "Approve the built-in update to \(change.agentName)?" }
        if change.origin?.kind == "learned" { return "Approve what \(change.agentName) learned?" }
        return change.kind == "create" ? "Approve creating \(change.agentName)?" : "Approve the change to \(change.agentName)?"
    }

    static func cards(_ needs: NeedsYouRead, now: Double, leadName: String) -> (decisions: [Decision], others: [OtherNeed]) {
        var decisions: [Decision] = []
        var others: [OtherNeed] = []
        for w in needs.itemWaits {
            if let d = waitDecision(w, now: now, leadName: leadName) {
                decisions.append(d)
            } else {
                others.append(OtherNeed(key: "wait:\(w.waitId ?? w.itemId ?? w.reason)", project: w.project,
                                        title: w.number.map { "#\($0) \(w.title)" } ?? w.title, at: w.since,
                                        open: .projectChat(w.project)))
            }
        }
        for q in needs.questions where q.state == "open" { decisions.append(questionDecision(q, now: now)) }
        for c in needs.chatQuestions {
            others.append(OtherNeed(key: "chat:\(c.sessionId):\(c.id)", project: nil, title: c.question, at: c.askedAt,
                                    open: .session(c.sessionId)))
        }
        for c in needs.chatPermissions {
            others.append(OtherNeed(key: "permission:\(c.id)", project: c.project, title: permissionTitle(c), at: c.askedAt,
                                    open: .session(c.sessionId)))
        }
        // The phone has no Team page, so a proposed change opens nothing here.
        for c in needs.changes {
            others.append(OtherNeed(key: "change:\(c.id)", project: needs.changeProjects[c.id] ?? nil,
                                    title: changeTodo(c), at: c.createdAt ?? 0, open: nil))
        }
        for r in needs.reviews where r.endedBlocked == true {
            others.append(OtherNeed(key: "review:\(r.jobId)", project: r.project, title: "\(r.name) needs your decision",
                                    at: r.finishedAt ?? 0, open: .projectChat(r.project)))
        }
        return (decisions.sorted { $0.at < $1.at }, others.sorted { $0.at < $1.at })
    }

    static func answered(_ d: Decision, shown: String) -> Settled {
        let lead = "Answer sent · “\(shown)”."
        switch d.source {
        case .wait(let w):
            return Settled(lead: lead, rest: w.failure.map { f in failureNext(f, d.options.first { $0.label == shown }) } ?? waitNext(w).answer)
        case .question(let q): return Settled(lead: lead, rest: "\(q.agentName) gets your answer and carries on.")
        }
    }

    /// The box has the answer and is still delivering it.
    static func sending(_ shown: String) -> Settled {
        Settled(lead: "Sending…", rest: "“\(shown)”")
    }

    /// The form's answers to a decision answered by typing (a tracker hold's option is sent as its value).
    static func typedReply(_ d: Decision, answers: [[String]]) -> (reply: DecisionReply, shown: String)? {
        let shown = answers.map { $0.joined(separator: ", ") }.joined(separator: " · ")
        switch d.source {
        case .question(let q):
            return (DecisionReply(target: .question(id: q.id), answers: answers, isChoice: true), shown)
        case .wait:
            guard let words = answers.first?.first else { return nil }
            let option = d.options.first { $0.label == words }
            guard let reply = DecisionReply.of(d, value: option?.value ?? words, isChoice: option != nil) else { return nil }
            return (reply, words)
        }
    }

    static func dismissed(_ d: Decision) -> Settled {
        switch d.source {
        case .wait(let w): return Settled(lead: "Dismissed.", rest: w.failure == nil ? waitNext(w).dismiss : "Nothing is started again.")
        case .question(let q): return Settled(lead: "Dismissed.", rest: "The question from \(q.agentName) closes.")
        }
    }

    /// The box says the hold moved on (`STALE`).
    static func settled(_ reason: String) -> Settled {
        var said = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        while said.hasSuffix(".") { said.removeLast() }
        if let first = said.first, first.isUppercase, !said.hasPrefix("Manta ") {
            said = first.lowercased() + said.dropFirst()
        }
        return Settled(lead: "Already settled", rest: "· \(said).")
    }
}
