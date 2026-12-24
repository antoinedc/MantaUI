import Foundation

// ===========================================================================
// Answering a question from its notification (iPhone app spec C2/C4, S1).
//
// The decisions only: which buttons an alert gets, which need unlocking, and
// what a pressed one sends. Foundation-only and self-contained: compiled into
// the app AND the notification extension, and unit-tested on Linux.
// ===========================================================================

/// What an answer is sent back to (`answerRef`).
struct AnswerRef: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case question
        case wait(holdSeq: Int)
    }
    var id: String
    var kind: Kind

    init(id: String, kind: Kind) {
        self.id = id
        self.kind = kind
    }

    init?(userInfo: [AnyHashable: Any]) {
        guard let ref = userInfo["answerRef"] as? [String: Any],
              let id = ref["id"] as? String, !id.isEmpty else { return nil }
        switch ref["type"] as? String {
        case "question":
            self.init(id: id, kind: .question)
        case "wait":
            guard let holdSeq = ref["holdSeq"] as? Int else { return nil }
            self.init(id: id, kind: .wait(holdSeq: holdSeq))
        default:
            return nil
        }
    }
}

struct AnswerButton: Equatable, Sendable {
    var identifier: String
    var title: String
    var requiresUnlock: Bool
    /// The "Answer in words" button, which takes typed text.
    var isText: Bool
}

enum AnswerButtons {
    static let maxOptions = 3
    static let optionPrefix = "manta.answer."
    static let textIdentifier = "manta.answer.text"

    /// The buttons of an alert, or nil when it gets none (the tap opens the app): no `answerRef`
    /// (an older box, a grouped alert), no choices, or more than fit.
    static func plan(userInfo: [AnyHashable: Any]) -> [AnswerButton]? {
        guard AnswerRef(userInfo: userInfo) != nil,
              let answers = userInfo["answers"] as? [String],
              !answers.isEmpty, answers.count <= maxOptions else { return nil }
        // A missing `confirm` counts as true.
        let confirm = userInfo["confirm"] as? Bool ?? true
        var buttons = answers.enumerated().map { index, title in
            AnswerButton(identifier: optionPrefix + String(index), title: title, requiresUnlock: confirm, isText: false)
        }
        // `confirm: false` covers the offered answers only, never free words.
        buttons.append(AnswerButton(identifier: textIdentifier, title: "Answer in words", requiresUnlock: true, isText: true))
        return buttons
    }

    static func isAnswer(_ actionIdentifier: String) -> Bool {
        actionIdentifier.hasPrefix(optionPrefix)
    }

    /// The words a pressed button sends; nil when the alert doesn't hold them.
    static func answer(actionIdentifier: String, typed: String?, userInfo: [AnyHashable: Any]) -> String? {
        if actionIdentifier == textIdentifier { return typed }
        guard actionIdentifier.hasPrefix(optionPrefix),
              let index = Int(actionIdentifier.dropFirst(optionPrefix.count)),
              let answers = userInfo["answers"] as? [String],
              answers.indices.contains(index) else { return nil }
        return answers[index]
    }
}

/// One notification category per question, so each carries its own labels.
enum AnswerCategories {
    static let prefix = "MANTA_ASK_"
    /// Enough for every question alert still on the lock screen; older ones are dropped.
    static let keep = 40

    static func identifier(for ref: AnswerRef, at date: Date) -> String {
        // Fixed width, so the names sort by age.
        prefix + String(format: "%013lld", Int64(date.timeIntervalSince1970 * 1000)) + "_" + ref.id
    }

    /// Which of the registered categories stay when a new one is added: every other category, and the newest questions.
    static func kept(_ identifiers: [String]) -> Set<String> {
        let asks = identifiers.filter { $0.hasPrefix(prefix) }.sorted()
        return Set(identifiers.filter { !$0.hasPrefix(prefix) }).union(asks.suffix(keep - 1))
    }
}
