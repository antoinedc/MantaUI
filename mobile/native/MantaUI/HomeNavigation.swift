import Foundation

// ===========================================================================
// Where Home's presses and a tapped alert lead. Foundation-only, unit-tested
// on Linux.
// ===========================================================================

/// The screens reached from Home, pushed on the app's one stack.
enum HomeRoute: Hashable, Sendable {
    case project(slug: String, name: String)
    /// The project's session list.
    case sessions(slug: String, name: String, tmuxSession: String)
    /// nil: every project.
    case artifacts(slug: String?)
}

/// A box without the work reads keeps the session list as its first screen.
enum FirstScreen: Equatable, Sendable {
    case home
    case sessionList
    /// Not known yet: nothing is drawn in place of either.
    case unknown

    /// `remembered`: what this box said the last time, for a launch before it has answered.
    static func of(_ state: BoxCapabilitiesState, remembered: Bool?) -> FirstScreen {
        if let box = state.known { return box.has(.workReads) ? .home : .sessionList }
        if let remembered { return remembered ? .home : .sessionList }
        if case .loading = state { return .unknown }
        return .sessionList
    }
}

/// The reply to show over Home after a message was sent from the talk bar: the
/// assistant's words after it, and whether it has finished.
enum TalkReply {
    static func of(_ messages: [OpencodeMessage], after messageID: String) -> (text: String, done: Bool) {
        guard let sent = messages.lastIndex(where: { $0.info.id == messageID }) else { return ("", false) }
        var texts: [String] = []
        var done = false
        for message in messages[(sent + 1)...] {
            if message.info.role == .user {
                if message.info.background == true { continue }
                break
            }
            guard message.info.role == .assistant else { continue }
            for part in message.parts where part.type == "text" && part.ignored != true && part.synthetic != true {
                let text = (part.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { texts.append(text) }
            }
            if let finish = message.info.finish { done = finish != "tool-calls" }
        }
        return (texts.joined(separator: "\n\n"), done)
    }
}
