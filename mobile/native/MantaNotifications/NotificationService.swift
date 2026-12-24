import Foundation
@preconcurrency import UserNotifications

// Runs before a question's alert is shown: registers a category holding that question's own answers, so the
// notification gets them as buttons. The app (not this extension) receives the press and sends the answer.
final class NotificationService: UNNotificationServiceExtension {
    private var delivery: Delivery?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        let userInfo = request.content.userInfo
        guard let ref = AnswerRef(userInfo: userInfo),
              let buttons = AnswerButtons.plan(userInfo: userInfo),
              let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        let identifier = AnswerCategories.identifier(for: ref, at: Date())
        let category = UNNotificationCategory(
            identifier: identifier, actions: buttons.map(Self.action), intentIdentifiers: [])
        content.categoryIdentifier = identifier
        let delivery = Delivery(content: content, handler: contentHandler)
        self.delivery = delivery

        let center = UNUserNotificationCenter.current()
        center.getNotificationCategories { existing in
            let kept = AnswerCategories.kept(existing.map(\.identifier))
            center.setNotificationCategories(existing.filter { kept.contains($0.identifier) }.union([category]))
            // Read them back before showing the alert: the set above is not applied synchronously.
            center.getNotificationCategories { _ in delivery.send() }
        }
    }

    override func serviceExtensionTimeWillExpire() {
        delivery?.send()
    }

    private static func action(_ button: AnswerButton) -> UNNotificationAction {
        let options: UNNotificationActionOptions = button.requiresUnlock ? [.authenticationRequired] : []
        if button.isText {
            return UNTextInputNotificationAction(
                identifier: button.identifier, title: button.title, options: options,
                textInputButtonTitle: "Send", textInputPlaceholder: "Your answer")
        }
        return UNNotificationAction(identifier: button.identifier, title: button.title, options: options)
    }
}

/// Hands the alert to iOS once. `@unchecked`: the content isn't changed after init, and the only mutable
/// state (`handler`) is read and cleared under the lock.
private final class Delivery: @unchecked Sendable {
    private let content: UNNotificationContent
    private var handler: ((UNNotificationContent) -> Void)?
    private let lock = NSLock()

    init(content: UNNotificationContent, handler: @escaping (UNNotificationContent) -> Void) {
        self.content = content
        self.handler = handler
    }

    func send() {
        lock.lock()
        let handler = self.handler
        self.handler = nil
        lock.unlock()
        handler?(content)
    }
}
