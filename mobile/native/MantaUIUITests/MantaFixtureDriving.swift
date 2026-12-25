import XCTest

// What the UI tests that drive the capture-fixture box share: pairing with it (MantaPairFixture), telling it what to
// do (`/__control`) and taking pictures.
extension XCTestCase {
    /// Pair a freshly installed app with the fixture box and relaunch it.
    func pairFixtureBox(_ app: XCUIApplication) {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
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

    /// Tells the fixture box what to do; its reply.
    func fixtureControl(_ action: String) -> [String: Any] {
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
        return reply ?? [:]
    }

    /// `<name>.png` in the runner's temporary directory.
    func snapPicture(_ name: String) {
        usleep(700_000)
        let out = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("\(name).png")
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: out)
    }
}
