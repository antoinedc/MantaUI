import Network
import WebKit
import XCTest
@testable import MantaUI

/// Counts the TCP connections a page makes to this machine.
private final class ConnectionCounter: @unchecked Sendable {
    private let listener: NWListener
    private let lock = NSLock()
    private var connections: [NWConnection] = []

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
    }

    var count: Int {
        lock.lock(); defer { lock.unlock() }
        return connections.count
    }

    var port: UInt16 { listener.port?.rawValue ?? 0 }

    func start() {
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            self.lock.lock()
            self.connections.append(connection)
            self.lock.unlock()
            connection.start(queue: .global())
        }
        listener.start(queue: .global())
    }

    func stop() {
        listener.cancel()
        lock.lock(); defer { lock.unlock() }
        connections.forEach { $0.cancel() }
    }
}

/// Hears what the page and its frames post to the top document.
@MainActor
private final class PageSays: NSObject, WKScriptMessageHandler {
    var messages: [String] = []
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if let text = message.body as? String { messages.append(text) }
    }

    /// Listens in the app's content world, so the page cannot interfere. Call before the load starts.
    func attach(to webView: WKWebView) {
        let content = webView.configuration.userContentController
        content.addUserScript(WKUserScript(
            source: "if (window === window.top) window.addEventListener('message', function (e) { window.webkit.messageHandlers.pageSays.postMessage(String(e.data)); });",
            injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
        content.add(self, contentWorld: .defaultClient, name: "pageSays")
    }
}

/// The viewer's web view makes no connection at all, whatever the page asks for.
@MainActor
final class PageOfflineTests: XCTestCase {
    private let pageID = String(repeating: "d4", count: 32)

    /// No `default-src`: what stops the page here is the web view, not its CSP.
    private func coordinator(_ body: String) -> PageWebCoordinator {
        PageWebCoordinator(
            document: PageDocument(id: pageID, html: Data(body.utf8), csp: "sandbox allow-scripts"),
            onLink: { _ in }, onStopped: {})
    }

    private func preconnects(_ port: UInt16) -> String {
        """
        <link rel="preconnect" href="https://127.0.0.1:\(port)">
        <script>
          var link = document.createElement("link");
          link.rel = "preconnect"; link.href = "https://localhost:\(port)";
          document.head.appendChild(link);
          var dns = document.createElement("link");
          dns.rel = "dns-prefetch"; dns.href = "https://localhost:\(port)";
          document.head.appendChild(dns);
          parent.postMessage("ran", "*");
        </script>
        """
    }

    private func listening() async throws -> ConnectionCounter {
        let counter = try ConnectionCounter()
        counter.start()
        try await until("the listener") { counter.port != 0 }
        return counter
    }

    private func until(_ what: String, _ done: () -> Bool) async throws {
        // A cold web view on a busy build machine has needed over 10 s.
        for _ in 0..<1200 {
            if done() { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTFail("timed out waiting for \(what)")
    }

    private func show(_ webView: WKWebView) throws -> UIWindow {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        webView.frame = window.bounds
        window.addSubview(webView)
        window.isHidden = false
        return window
    }

    /// The control: the same two documents over the same scheme, in a web view
    /// without the viewer's boundary, does connect. Without this the zero below
    /// would prove nothing.
    func testAPlainWebViewConnectsOnAPreconnect() async throws {
        let counter = try await listening()
        defer { counter.stop() }
        let handler = coordinator(preconnects(counter.port))
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(handler, forURLScheme: PageWebRoute.scheme)
        let webView = WKWebView(frame: .zero, configuration: config)
        let window = try show(webView)
        defer { window.isHidden = true }
        webView.load(URLRequest(url: try XCTUnwrap(PageWebRoute.wrapperURL(id: pageID))))
        try await until("a connection") { counter.count > 0 }
    }

    func testTheViewerMakesNoConnection() async throws {
        let counter = try await listening()
        defer { counter.stop() }
        let port = counter.port
        let handler = coordinator(preconnects(port) + """
        <img src="https://127.0.0.1:\(port)/image.png">
        <script>fetch("https://127.0.0.1:\(port)/data").catch(function () {});</script>
        """)
        let webView = PageWebView.makeWebView(handler)
        // Attached before the load, which waits for the content rules.
        let heard = PageSays()
        heard.attach(to: webView)
        let window = try show(webView)
        defer { window.isHidden = true }
        try await until("the page's script") { heard.messages.contains("ran") }
        // The control connects well within this.
        try await Task.sleep(for: .seconds(3))
        XCTAssertEqual(counter.count, 0)
    }

    /// A link the page's script clicks by itself. WebKit may connect ahead of the
    /// navigation, before the viewer refuses it.
    private func selfClick(_ port: UInt16) -> String {
        """
        <body>
        <a id="a" href="https://127.0.0.1:\(port)/one">a</a>
        <a id="b" href="https://localhost:\(port)/two">b</a>
        <script>
          document.getElementById("a").click();
          document.getElementById("b").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          parent.postMessage("clicked", "*");
        </script>
        """
    }

    func testAPlainWebViewConnectsWhenThePageClicksItsOwnLink() async throws {
        let counter = try await listening()
        defer { counter.stop() }
        let handler = coordinator(selfClick(counter.port))
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(handler, forURLScheme: PageWebRoute.scheme)
        let webView = WKWebView(frame: .zero, configuration: config)
        let window = try show(webView)
        defer { window.isHidden = true }
        // The document itself: the wrapper's CSP would refuse the frame's move.
        webView.load(URLRequest(url: try XCTUnwrap(URL(string: "\(PageWebRoute.scheme)://\(pageID)/"))))
        try await until("a connection") { counter.count > 0 }
    }

    func testTheViewerMakesNoConnectionWhenThePageClicksItsOwnLink() async throws {
        let counter = try await listening()
        defer { counter.stop() }
        let webView = PageWebView.makeWebView(coordinator(selfClick(counter.port)))
        let heard = PageSays()
        heard.attach(to: webView)
        let window = try show(webView)
        defer { window.isHidden = true }
        try await until("the page's script") { heard.messages.contains("clicked") }
        try await Task.sleep(for: .seconds(3))
        XCTAssertEqual(counter.count, 0)
    }

    /// WebRTC is outside the CSP and the content rules: the page must not have it at
    /// all, nor get it back from a frame (one it writes never loads).
    func testThePageAndItsFramesHaveNoPeerConnection() async throws {
        let handler = coordinator("""
        <body>
        <script>
          parent.postMessage("page " + typeof RTCPeerConnection + " " + typeof webkitRTCPeerConnection, "*");
          var written = document.createElement("iframe");
          written.srcdoc = "<script>parent.parent.postMessage('srcdoc ' + typeof RTCPeerConnection, '*')<\\/script>";
          document.body.appendChild(written);
          var blank = document.createElement("iframe");
          document.body.appendChild(blank);
          try { parent.postMessage("blank " + typeof blank.contentWindow.RTCPeerConnection, "*"); }
          catch (x) { parent.postMessage("blank unreachable", "*"); }
        </script>
        """)
        let webView = PageWebView.makeWebView(handler)
        let heard = PageSays()
        heard.attach(to: webView)
        let window = try show(webView)
        defer { window.isHidden = true }
        try await until("both answers") { heard.messages.count >= 2 }
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(Set(heard.messages), ["page undefined undefined", "blank unreachable"])
    }
}
