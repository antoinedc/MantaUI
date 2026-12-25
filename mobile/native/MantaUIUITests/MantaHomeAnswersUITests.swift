import XCTest

// Answers a person gives on Home, against the capture-fixture box (FIXTURE_WORK=1): sent, given while the box
// can't be reached and the app is killed, and taken by the box but not delivered. Also a project's Sessions, the
// talk bar's keyboard and what is left of the box's alerts once it is removed.
//
// One test, in one order: each step needs what the one before left. Skipped without a code and server
// (MantaPairFixture, filled in by the driver plugin).
final class MantaHomeAnswersUITests: XCTestCase {
    private var app: XCUIApplication { XCUIApplication() }
    private var springboard: XCUIApplication { XCUIApplication(bundleIdentifier: "com.apple.springboard") }

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    func testAnswersReachTheBoxOnce() throws {
        guard !MantaPairFixture.code.isEmpty, !MantaPairFixture.server.isEmpty else {
            throw XCTSkip("no fixture box")
        }
        pair()

        XCTAssertTrue(app.staticTexts["Needs you"].waitForExistence(timeout: 25), "Home never appeared")
        snap("1-home")

        // Online.
        press("Go with “First choice 1”")
        XCTAssertTrue(text("Answer sent").waitForExistence(timeout: 15), "no done row for a delivered answer")
        snap("2-answered")
        XCTAssertEqual(answers(), ["q1: First choice 1 (Recommended)"])

        // The box can't be reached; the app is killed; it comes back.
        control("work-offline")
        app.buttons["Second choice 2, The quick one."].firstMatch.tap()
        press("Send “Second choice 2”")
        XCTAssertTrue(text("Waits here.").waitForExistence(timeout: 40), "an answer given offline isn't kept on screen")
        snap("3-offline")
        app.terminate()
        app.launch()
        XCTAssertTrue(text("Waits here.").waitForExistence(timeout: 40), "the kept answer is gone after a relaunch")
        snap("4-offline-relaunched")
        XCTAssertEqual(answers().count, 1)
        app.terminate()
        control("work-online")
        app.launch()
        waitForAnswers(2)
        XCTAssertEqual(answers().last, "q2: Second choice 2")

        // The box takes the answer and then can't deliver it.
        control("work-fail")
        XCTAssertTrue(app.buttons["Go with “First choice 3”"].waitForExistence(timeout: 25), "the third question isn't open")
        app.buttons["Second choice 3, The quick one."].firstMatch.tap()
        press("Send “Second choice 3”")
        let failed = text("The task stopped before your answer arrived")
        XCTAssertTrue(failed.waitForExistence(timeout: 40), "a failed delivery isn't said")
        snap("5-failed")
        app.terminate()
        app.launch()
        XCTAssertTrue(failed.waitForExistence(timeout: 25), "the reason is gone after a relaunch")
        XCTAssertTrue(app.buttons["Send “Second choice 3”"].exists, "the choice is gone after a relaunch")
        snap("6-failed-relaunched")
        XCTAssertEqual(answers().count, 3, "a failed answer was sent again by itself")

        // A project's page and its sessions.
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Needs you, Demo'")).firstMatch.tap()
        XCTAssertTrue(app.staticTexts["In this project"].waitForExistence(timeout: 15), "the project's page didn't open")
        snap("7-project")
        press("Sessions")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Chat'")).firstMatch
            .waitForExistence(timeout: 15), "the project's session isn't listed")
        snap("8-sessions")
        app.terminate()
        app.launch()

        // Typing from the talk bar.
        let bar = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Manta' AND NOT label BEGINSWITH 'Talk'")).firstMatch
        XCTAssertTrue(bar.waitForExistence(timeout: 25), "no talk bar")
        bar.tap()
        XCTAssertTrue(app.buttons["Session actions"].waitForExistence(timeout: 20), "the talk bar opened no conversation")
        sleep(2)
        snap("9-talk-keyboard")
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the keyboard isn't up")
        app.terminate()

        // An alert of the box, and the box removed.
        XCUIDevice.shared.press(.home)
        control("work-push")
        let alert = springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'Fixture alert'")).firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 15), "the alert never arrived")
        sleep(8)
        XCTAssertTrue(iconNumber().contains("1"), "no number on the icon: \(iconNumber())")
        lock()
        snap("10-alert")
        XCTAssertTrue(alert.waitForExistence(timeout: 5), "the alert isn't on the lock screen")
        app.launch()
        press("More")
        press("Settings")
        let remove = app.buttons["settings-remove-server"]
        for _ in 0..<12 where !(remove.exists && remove.isHittable) { app.swipeUp() }
        remove.tap()
        press("Remove")
        XCTAssertTrue(app.buttons["onboarding-manual-toggle"].waitForExistence(timeout: 25), "the box wasn't removed")
        XCUIDevice.shared.press(.home)
        sleep(1)
        XCTAssertFalse(iconNumber().contains("1"), "the icon still has a number: \(iconNumber())")
        lock()
        snap("11-alert-cleared")
        XCTAssertFalse(alert.exists, "the removed box's alert is still there")
        XCTAssertEqual(answers().count, 3)
    }

    private func pair() {
        app.launch()
        let manual = app.buttons["onboarding-manual-toggle"]
        XCTAssertTrue(manual.waitForExistence(timeout: 25), "the app is already paired")
        manual.tap()
        let code = app.textFields["onboarding-otp"]
        XCTAssertTrue(code.waitForExistence(timeout: 5))
        code.tap()
        code.typeText(MantaPairFixture.code)
        let advanced = app.buttons["onboarding-server-toggle"]
        if advanced.waitForExistence(timeout: 3) { advanced.tap() }
        let server = app.textFields["onboarding-server-url"]
        XCTAssertTrue(server.waitForExistence(timeout: 5))
        server.tap()
        server.typeText(MantaPairFixture.server)
        app.buttons["Continue"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Know when it needs you"].waitForExistence(timeout: 45), "pairing failed")
        app.buttons["Continue"].firstMatch.tap()
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 8) { allow.tap() }
        app.terminate()
        app.launch()
    }

    private func press(_ label: String) {
        let button = app.buttons[label].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 20), "no button “\(label)”")
        button.tap()
    }

    private func text(_ part: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch
    }

    /// The number on the app's icon, as VoiceOver reads it.
    private func iconNumber() -> String {
        let icon = springboard.icons["MantaUI"].firstMatch
        return icon.exists ? "\(icon.value ?? "")" : "no icon"
    }

    /// The lock screen lists the delivered alerts. The first press sleeps the phone, the second wakes it.
    private func lock() {
        let button = NSSelectorFromString("pressLockButton")
        XCUIDevice.shared.perform(button)
        sleep(2)
        XCUIDevice.shared.perform(button)
        sleep(2)
    }

    /// Tells the fixture box what to do; every answer it was sent so far.
    @discardableResult
    private func control(_ action: String) -> [String] {
        var request = URLRequest(url: URL(string: "\(MantaPairFixture.server)/__control")!)
        request.httpMethod = "POST"
        request.httpBody = Data(#"{"action":"\#(action)"}"#.utf8)
        let done = expectation(description: action)
        nonisolated(unsafe) var body = Data()
        URLSession.shared.dataTask(with: request) { data, _, _ in
            body = data ?? Data()
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 10)
        let reply = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        XCTAssertNotNil(reply, "the fixture box didn't answer")
        let sent = reply?["answers"] as? [[String: Any]] ?? []
        return sent.map { one in
            let words = (one["answers"] as? [[String]] ?? []).flatMap { $0 }.joined(separator: ", ")
            return "\(one["id"] ?? "?"): \(words)"
        }
    }

    private func answers() -> [String] { control("work-answers") }

    private func waitForAnswers(_ count: Int) {
        let deadline = Date().addingTimeInterval(40)
        while Date() < deadline, answers().count < count { usleep(500_000) }
        XCTAssertEqual(answers().count, count)
    }

    private func snap(_ name: String) {
        usleep(700_000)
        let out = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("home-answers-\(name).png")
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: out)
    }
}
