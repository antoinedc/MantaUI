import Foundation
@preconcurrency import UserNotifications

// ===========================================================================
// The app half of answering from a notification: send it, say so if it didn't
// arrive, and keep the icon number right.
// ===========================================================================

extension MantaAPIClient {
    /// A client for work done while iOS holds the app awake in the background (about 30 s): it gives up
    /// early enough for the failure to still be said.
    static func background() -> MantaAPIClient {
        // Not paired: no token, so every call is refused.
        paired(session: backgroundSession())?.api
            ?? MantaAPIClient(serverURL: URL(string: "https://127.0.0.1")!, tokenProvider: { nil }, session: backgroundSession())
    }

    static func backgroundSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 15
        return URLSession(configuration: configuration)
    }

    /// `agents:question-answer` or `agents:item-wait-answer`; returns the box's reply.
    func answer(_ ref: AnswerRef, with text: String) async throws -> [String: JSONValue]? {
        switch ref.kind {
        case .question:
            let input: [String: Any] = ["id": ref.id, "answers": [[text]]]
            return try await call("agents:question-answer", args: [input], as: [String: JSONValue].self)
        case .wait(let holdSeq):
            let input: [String: Any] = ["waitId": ref.id, "holdSeq": holdSeq, "answer": text]
            return try await call("agents:item-wait-answer", args: [input], as: [String: JSONValue].self)
        }
    }

    /// `agents:questions` — the questions waiting for the user, every chat's.
    func openQuestions() async throws -> [ListedQuestion] {
        try await callRequired("agents:questions", args: [], as: [ListedQuestion].self)
    }

    /// `work:counts` → `box.needs`: the desktop's "Needs you".
    func needsYouCount() async throws -> Int {
        struct Counts: Decodable {
            struct Box: Decodable { let needs: Int }
            let box: Box
        }
        return try await callRequired("work:counts", args: [], as: Counts.self).box.needs
    }
}

/// The number on the app icon.
@MainActor
enum AppIconNumber {
    /// Set it from the box. A box without `work-reads-1`, or one that can't be reached, leaves it as the last alert set it.
    /// `box`: the pairing `client` was made from.
    static func refresh(client: MantaAPIClient? = nil, box: BoxBinding? = nil) async {
        guard KeychainCredentialStore.shared.boxToken != nil, box?.isPaired() != false else { return }
        // (a notification can wake the app before anything asked the box what it can do)
        if BoxCapabilitiesStore.shared.has(.workReads) == nil { await BoxCapabilitiesStore.shared.refresh() }
        guard BoxCapabilitiesStore.shared.has(.workReads) == true else { return }
        do {
            let api = client ?? .live()
            try await BoxAlerts.setNumber(
                for: box ?? BoxBinding(boxId: "", isPaired: { true }),
                read: { try await api.needsYouCount() },
                set: { try await UNUserNotificationCenter.current().setBadgeCount($0) })
        } catch {
            NSLog("[push] couldn't set the icon number: %@", String(describing: error))
        }
    }
}

extension AppIconNumber {
    /// The box was changed or removed: its delivered alerts and number go, so none can be answered at another.
    nonisolated static func clearAlerts() {
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.setBadgeCount(0) { error in
            if let error { NSLog("[push] couldn't clear the icon number: %@", String(describing: error)) }
        }
    }
}

enum NotificationAnswerService {
    /// Marks the "your answer wasn't sent" notification, so it shows even over the chat it names.
    static let failureKey = "answerFailed"

    /// Everything one pressed answer does, within the time iOS gives it.
    static func press(ref: AnswerRef?, answer: String?, sessionId: String?) async {
        // The press goes to the box paired as it began, or nowhere.
        let bound = MantaAPIClient.paired(session: MantaAPIClient.backgroundSession())
        let client = bound?.api ?? MantaAPIClient.background()
        let box = bound?.box ?? BoxBinding(boxId: "", isPaired: { false })
        let id = ref?.id ?? "unknown"
        let report: @Sendable (AnswerFailure) async -> Void = { failure in
            await NotificationAnswerService.report(failure, answer: answer, id: id, sessionId: sessionId)
        }
        if let ref, let answer {
            await AnswerPress.run(
                ref: ref, answer: answer,
                send: { try box.check(); return try await client.answer(ref, with: answer) },
                questions: { try box.check(); return try await client.openQuestions() },
                report: report,
                refreshIcon: { await AppIconNumber.refresh(client: client, box: box) })
        } else {
            await report(.refused("The notification couldn’t be read. Open Manta to answer."))
            _ = await TimeLimit.run(PressBudget().icon) { await AppIconNumber.refresh(client: client, box: box) }
        }
    }

    /// Say that an answer didn't arrive. Tapping it opens the chat the question came from.
    static func report(_ failure: AnswerFailure, answer: String?, id: String, sessionId: String?) async {
        let content = UNMutableNotificationContent()
        content.title = failure.title
        content.body = answer.map { "\(failure.reason)\n“\($0)”" } ?? failure.reason
        content.sound = .default
        var userInfo: [String: Any] = [failureKey: true]
        if let sessionId {
            userInfo["sessionId"] = sessionId
            content.threadIdentifier = sessionId
        }
        content.userInfo = userInfo
        do {
            try await UNUserNotificationCenter.current().add(
                UNNotificationRequest(identifier: "manta-answer-failed-\(id)", content: content, trigger: nil))
        } catch {
            NSLog("[push] couldn't say that an answer failed (%@): %@", failure.reason, String(describing: error))
        }
    }
}
