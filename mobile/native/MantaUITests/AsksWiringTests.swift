import XCTest
@testable import MantaUI

// ===========================================================================
// The `asks:*` wire shapes, and what makes the live store read again.
// Mac only (`MantaAPIClient` and `MantaEventStore` are not in the Linux package).
// ===========================================================================

@MainActor
private final class AsksStream: MantaEventStreamControl {
    var onState: ((MantaConnectionState) -> Void)?
    var onMessage: ((String) -> Void)?
    var onReconnect: (() -> Void)?
    var onConfigError: ((Error) -> Void)?
    var hasConnectedOnce = false
    var currentState: MantaConnectionState = .idle

    func ensure() {}
    func markReconnectAndEnsure() {}
    func retryNow() {}
    func forceReconnect() {}
    func close(reason: String) {}
    func send(_ text: String) {}
    func setBackground(_ background: Bool) {}
}

private final class AsksCapturingURLProtocol: URLProtocol {
    nonisolated(unsafe) static var bodies: [(path: String, args: [Any])] = []
    nonisolated(unsafe) static var result = #"{"result": null}"#

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                body.append(contentsOf: buffer[0..<read])
            }
            stream.close()
        }
        let args = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["args"] as? [Any]
        Self.bodies.append((request.url?.path ?? "", args ?? []))
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.result.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
final class AsksWiringTests: XCTestCase {

    private func client() -> MantaAPIClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [AsksCapturingURLProtocol.self]
        return MantaAPIClient(serverURL: URL(string: "https://box.example")!, tokenProvider: { "tok" },
                              session: URLSession(configuration: config))
    }

    private var last: (path: String, input: [String: String]?) {
        let sent = AsksCapturingURLProtocol.bodies.last
        return (sent?.path ?? "", sent?.args.first as? [String: String])
    }

    func testTheThreeCallsSendOneObject() async throws {
        AsksCapturingURLProtocol.bodies = []
        let api = client()

        AsksCapturingURLProtocol.result = #"{"result":{"enabled":false}}"#
        let list = try await api.asksList(project: "harbor")
        XCTAssertEqual(list, .disabled)
        XCTAssertEqual(last.path, "/rpc/asks:list")
        XCTAssertEqual(last.input, ["project": "harbor"])

        AsksCapturingURLProtocol.result = #"{"result":{"ok":true}}"#
        try await api.asksSeen(ask: "ask_a")
        XCTAssertEqual(last.path, "/rpc/asks:seen")
        XCTAssertEqual(last.input, ["ask": "ask_a"])

        AsksCapturingURLProtocol.result = #"{"result":{"project":"harbor","ask":"ask_a","messageId":"msg_1"}}"#
        let found = try await api.asksFind(.session("ses_a"))
        XCTAssertEqual(found, AskPlace(project: "harbor", ask: "ask_a", messageId: "msg_1"))
        XCTAssertEqual(last.path, "/rpc/asks:find")
        XCTAssertEqual(last.input, ["sessionId": "ses_a"])

        AsksCapturingURLProtocol.result = #"{"result":null}"#
        let none = try await api.asksFind(.question("tq_1"))
        XCTAssertNil(none)
        XCTAssertEqual(last.input, ["question": "tq_1"])
    }

    func testAChangeEventOfTheProjectAndAReconnectReadAgain() async throws {
        let stream = AsksStream()
        let eventStore = MantaEventStore(stream: stream, tokenProvider: { nil }, serverProvider: { nil })
        let capabilities = BoxCapabilitiesStore(load: { throw MantaError.transport("unused") })
        capabilities.apply(["side-chats-1"])
        let reads = Reads()
        let store = AsksStore(project: "harbor", api: AsksAPI(
            box: { "box_1" }, supported: { true },
            list: { _ in await reads.add(); return .disabled },
            seen: { _ in }, find: { _ in nil }))
        store.events = AsksEvents(store: store, eventStore: eventStore, capabilities: capabilities)
        XCTAssertTrue(eventStore.subscribedKinds.contains("asks.changed"))

        stream.onMessage?(#"{"kind":"asks.changed","payload":{"project":"harbor"}}"#)
        try await until { reads.count == 1 }

        stream.currentState = .connected
        stream.onState?(.connected)
        try await until { reads.count == 2 }
    }

    @MainActor
    private final class Reads {
        private(set) var count = 0
        func add() { count += 1 }
    }

    private func until(_ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done())
    }
}
