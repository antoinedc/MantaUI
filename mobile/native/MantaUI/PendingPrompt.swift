import Foundation

/// A prompt the user has committed but the box has not yet acknowledged.
/// Durable: it outlives the session screen, backgrounding and app termination.
struct PendingPrompt: Equatable, Codable, Identifiable, Sendable {
    enum State: String, Codable {
        /// Accepted, not yet POSTed — a turn is running, or the app relaunched.
        case waiting
        /// The POST is in flight right now.
        case sending
        /// The box refused it, or it never left the phone. Terminal until the
        /// user taps retry. NEVER retried automatically.
        case failed
        /// The POST ended without a verdict (timeout / network / 5xx, or the
        /// process died mid-flight): the box may have accepted it. Terminal
        /// until the user taps retry — which is safe, because the row's
        /// `messageID` is reused and the box does not run a repeated id twice.
        /// The row disappears by itself the moment its id shows up in the box's
        /// pending list or the transcript.
        case uncertain
    }

    let id: String
    /// Moves with the conversation when it continues in a new session.
    var sessionId: String
    let text: String
    let attachments: [SendPromptInput.Attachment]
    let model: SendPromptInput.Model?
    let mentions: [SendPromptInput.Mention]?
    let agent: String?
    var state: State
    /// The client-minted V2 message id (`PendingPrompt.mintMessageID()`),
    /// saved with the row before the first POST and reused on every retry so a
    /// retry after an uncertain failure can never run the message twice. nil
    /// only on a row saved by an earlier app version.
    var messageID: String? = nil
    /// `"steer"` or `"queue"` for a send made while a turn runs; nil for an
    /// idle send. A row with a `delivery` is a busy-send row.
    var delivery: String? = nil
    /// Why the box refused the send (a definite 4xx), shown on the failed row.
    var failureReason: String? = nil
    /// Set once the user has tapped retry (`SendPromptInput.resend`).
    var resend: Bool? = nil
    /// The session the row was held under before its conversation first moved;
    /// nil on a row that never moved. Every POST made so far named it or a
    /// later part, so a `resend` naming it has the box look in all of them.
    var firstSessionId: String? = nil

    /// The session a POST of this row names while the chat is at `current`.
    func postSessionId(current: String) -> String {
        resend == true ? firstSessionId ?? current : current
    }

    /// Take the row along to the session the conversation continues in.
    mutating func move(to session: String) {
        firstSessionId = firstSessionId ?? sessionId
        sessionId = session
    }

    /// True for a row created by the send-while-running path.
    var isBusySend: Bool { delivery != nil }

    /// A fresh V2 message id (V2 requires the `msg_` prefix).
    static func mintMessageID() -> String {
        "msg_" + UUID().uuidString.lowercased()
    }
}

/// The durable outbox. Pure over an injected `UserDefaults` so it is unit
/// testable; mirrors the existing `ModelRecents.load(_:)` seam.
enum PendingPromptStore {
    static let defaultsKey = "manta.pendingPrompts"

    static func load(_ defaults: UserDefaults = .standard) -> [PendingPrompt] {
        guard let data = defaults.data(forKey: defaultsKey),
              let list = try? JSONDecoder().decode([PendingPrompt].self, from: data)
        else { return [] }
        return list
    }

    static func save(_ prompts: [PendingPrompt], to defaults: UserDefaults = .standard) {
        if let data = try? JSONEncoder().encode(prompts) {
            defaults.set(data, forKey: defaultsKey)
        }
    }

    /// Called ONCE per app launch, before any session screen reads the outbox.
    /// Every prompt that was `waiting` or `sending` when the process died
    /// becomes `failed` — the user decides whether it is still wanted. A row
    /// that was `sending`, or waiting to go out again after a retry, becomes
    /// `uncertain` instead: a POST may have landed before the process died, and
    /// its id lets the row vanish by itself if it did. Returns the migrated
    /// list AND writes it back.
    static func failStaleOnLaunch(_ defaults: UserDefaults = .standard) -> [PendingPrompt] {
        let migrated = load(defaults).map { prompt -> PendingPrompt in
            guard prompt.state == .waiting || prompt.state == .sending else { return prompt }
            var p = prompt
            let mayHaveLanded = prompt.state == .sending || prompt.resend == true
            p.state = (mayHaveLanded && prompt.messageID != nil) ? .uncertain : .failed
            return p
        }
        save(migrated, to: defaults)
        return migrated
    }

    /// Write what ONE screen changed since it last saved (`saved`), and nothing else: the outbox is a single box-wide
    /// list, and another screen may have added, sent or taken over rows meanwhile, also of the same session. A changed
    /// row that is no longer stored under `sessionId` was taken over or sent elsewhere, so it isn't written back.
    /// `rows` in the result is what the screen holds from now on: its own changes, and the stored version of the rest.
    static func merging(_ rows: [PendingPrompt], saved: [PendingPrompt], sessionId: String,
                        into all: [PendingPrompt]) -> (all: [PendingPrompt], rows: [PendingPrompt]) {
        let current = Set(rows.map(\.id))
        let removed = Set(saved.map(\.id)).subtracting(current)
        var next = all.filter { $0.sessionId != sessionId || !removed.contains($0.id) }
        var held: [PendingPrompt] = []
        for row in rows {
            guard let before = saved.first(where: { $0.id == row.id }) else {
                next = upsert(row, into: next)
                held.append(row)
                continue
            }
            guard let stored = next.first(where: { $0.id == row.id && $0.sessionId == sessionId }) else { continue }
            if row == before {
                held.append(stored)
            } else {
                next = upsert(row, into: next)
                held.append(row)
            }
        }
        return (next, held)
    }

    static func prompts(for sessionId: String, in all: [PendingPrompt]) -> [PendingPrompt] {
        all.filter { $0.sessionId == sessionId }
    }

    static func upsert(_ prompt: PendingPrompt, into all: [PendingPrompt]) -> [PendingPrompt] {
        if let index = all.firstIndex(where: { $0.id == prompt.id }) {
            var out = all
            out[index] = prompt
            return out
        }
        return all + [prompt]
    }

    /// The conversation `old` continues in `new`: its held rows go with it.
    static func moving(_ all: [PendingPrompt], from old: String, to new: String) -> [PendingPrompt] {
        all.map { prompt in
            guard prompt.sessionId == old else { return prompt }
            var moved = prompt
            moved.move(to: new)
            return moved
        }
    }

    /// Handoffs made while the chat wasn't open: the rows left under every session it replaced belong to `session`
    /// now, once each and in the state they were in. A send still in flight stays with its sender until it ends.
    static func adopting(_ all: [PendingPrompt], previous: [HandoffPreviousEntry],
                         into session: String) -> [PendingPrompt] {
        let replaced = Set(previous.filter { $0.kind == .predecessor }.map(\.sessionId))
        var held = Set(all.filter { $0.sessionId == session }.map(\.id))
        return all.compactMap { prompt in
            guard replaced.contains(prompt.sessionId), prompt.state != .sending else { return prompt }
            guard held.insert(prompt.id).inserted else { return nil }
            var moved = prompt
            moved.move(to: session)
            return moved
        }
    }

    static func remove(id: String, from all: [PendingPrompt]) -> [PendingPrompt] {
        all.filter { $0.id != id }
    }
}

extension PendingPromptStore {
    /// Drop the rows whose message the box has demonstrably received:
    /// `seenIDs` is the union of the ids in the pending list (inbox frame) and in
    /// the transcript. An `uncertain` row (it may have been sent) and a
    /// `sending` row (the frame can beat the POST's own response) are removed;
    /// a `failed` row is a definite refusal and a `waiting` row never left the
    /// device, so neither can be satisfied by an id showing up.
    static func settling(_ all: [PendingPrompt], seenIDs: Set<String>) -> [PendingPrompt] {
        guard !seenIDs.isEmpty else { return all }
        return all.filter { prompt in
            guard let id = prompt.messageID, seenIDs.contains(id) else { return true }
            return !(prompt.state == .uncertain || prompt.state == .sending)
        }
    }
}

/// The one-line notices under a pending row that did not (certainly) reach the
/// box.
enum PendingPromptNotice {
    static let uncertain = "May have been sent — tap to retry"

    static func failed(reason: String?) -> String {
        guard let reason, !reason.isEmpty else { return "Couldn't send — tap to retry" }
        return "Couldn't send: \(reason) — tap to retry"
    }
}
