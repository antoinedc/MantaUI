import SwiftUI
import UIKit
import WebKit

// ===========================================================================
// The full-screen viewer of a page artifact: Done, title, version menu, and the
// page in the `WidgetWebView` pattern. The page is UNTRUSTED model-written HTML:
// its bytes are fetched by the app (`pageDocument`) and replayed with the box's
// own CSP, so the web view holds no token, no cookie and no network, and the
// navigation gate keeps it where it is. A link reaches the app only from a real
// tap, heard by a script in the app's own content world.
// ===========================================================================

extension PageAPI {
    static func live() -> PageAPI {
        PageAPI(
            content: { try await MantaAPIClient.live().artifactContent(id: $0) },
            document: { try await MantaAPIClient.live().pageDocument(id: $0) },
            seen: { try await MantaAPIClient.live().artifactSeen(id: $0) })
    }
}

// MARK: - Presenting

/// The viewer is put over whatever is on screen, so that a link in a sheet, a
/// row on Home and a notification all open it the same way.
@MainActor
enum PagePresenter {
    /// True when `url` is a box page: it is the app's to open, never Safari's.
    static func open(url: URL) -> Bool {
        guard let id = PageAddress.id(of: url, server: KeychainCredentialStore.shared.serverURL) else { return false }
        _ = open(.link(pageID: id))
        return true
    }

    /// False when there is no window to show it in.
    @discardableResult
    static func open(_ target: PageTarget, onClose: @escaping @MainActor () -> Void = {}) -> Bool {
        guard var top = root() else { return false }
        while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
        if (top as? PageHost)?.target == target { return true }
        top.present(PageHost(target: target, onClose: onClose), animated: true)
        return true
    }

    /// Close any viewer (a notification is taking the person somewhere else).
    static func dismiss() async {
        var next = root()?.presentedViewController
        while let current = next {
            if let host = current as? PageHost {
                if let presenter = host.presentingViewController {
                    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                        presenter.dismiss(animated: false) { done.resume() }
                    }
                }
                host.closed()
                return
            }
            next = current.presentedViewController
        }
    }

    private static func root() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        return scene?.keyWindow?.rootViewController
    }
}

@MainActor
private final class PageHost: UIHostingController<PageViewerScreen> {
    let target: PageTarget
    private var onClose: (@MainActor () -> Void)?

    init(target: PageTarget, onClose: @escaping @MainActor () -> Void) {
        self.target = target
        self.onClose = onClose
        let model = PageViewerModel(target: target, api: .live())
        super.init(rootView: PageViewerScreen(model: model, onDone: {}))
        rootView = PageViewerScreen(model: model, onDone: { [weak self] in
            self?.dismiss(animated: true)
            self?.closed()
        })
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func closed() {
        onClose?()
        onClose = nil
    }
}

/// Text links in SwiftUI (`openURL`): a box page opens here, the rest as before.
struct BoxPageLinks: ViewModifier {
    func body(content: Content) -> some View {
        content.environment(\.openURL, OpenURLAction { url in
            MainActor.assumeIsolated { PagePresenter.open(url: url) } ? .handled : .systemAction
        })
    }
}

// MARK: - The screen

struct PageViewerScreen: View {
    @StateObject private var model: PageViewerModel
    private let onDone: @MainActor () -> Void
    @Environment(\.colorScheme) private var colorScheme

    init(model: PageViewerModel, onDone: @escaping @MainActor () -> Void) {
        _model = StateObject(wrappedValue: model)
        self.onDone = onDone
    }

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        NavigationStack {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(tokens.canvas)
                .navigationTitle(model.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done") { onDone() }
                    }
                    ToolbarItem(placement: .primaryAction) { versionControl }
                }
                .safeAreaInset(edge: .bottom) { noticeLine }
        }
        .task { await model.load() }
    }

    @ViewBuilder
    private var content: some View {
        switch model.state {
        case .opening:
            ProgressView(PageWords.opening)
        case .shown(let document):
            PageWebView(document: document, onLink: open, onStopped: { model.notice = "The page stopped. Close it and open it again." })
                .id(document.id)
                .ignoresSafeArea(.container, edges: .bottom)
        case .expired:
            ContentUnavailableView(PageWords.expired, systemImage: "exclamationmark.triangle")
        case .unreachable:
            failure(PageWords.unreachable)
        case .failed(let words):
            failure(words)
        }
    }

    private func failure(_ words: String) -> some View {
        ContentUnavailableView {
            Label(words, systemImage: "exclamationmark.triangle")
        } actions: {
            Button("Try again") { Task { await model.load() } }
                .buttonStyle(.bordered)
        }
    }

    @ViewBuilder
    private var versionControl: some View {
        if model.switching {
            ProgressView().accessibilityLabel(PageWords.opening)
        } else if model.versions.count > 1, let shown = model.shownVersion {
            Menu {
                Section("Versions of this page") {
                    ForEach(model.versions) { version in
                        Toggle(isOn: Binding(
                            get: { version.id == model.shownID },
                            set: { _ in Task { await model.choose(version.id) } }
                        )) {
                            Text(version.id == model.versions.first?.id ? "v\(version.version) · latest" : "v\(version.version)")
                            Text([PageWords.ago(version.createdAt, now: Date()), version.changes].compactMap { $0 }.joined(separator: " · "))
                        }
                    }
                }
            } label: {
                HStack(spacing: Metrics.spacing.sp1) {
                    Text("v\(shown.version)")
                    Image(systemName: "chevron.down").imageScale(.small)
                }
            }
            .accessibilityLabel("Version \(shown.version) of \(model.versions.first?.version ?? shown.version), choose another")
        } else if let shown = model.shownVersion {
            Text("v\(shown.version)").foregroundColor(tokens.tx3)
        }
    }

    @ViewBuilder
    private var noticeLine: some View {
        if let notice = model.notice {
            Text(notice)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.danger)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Metrics.spacing.sp3)
                .background(tokens.panel)
        }
    }

    private func open(_ url: URL) {
        if PagePresenter.open(url: url) { return }
        Task {
            if !(await UIApplication.shared.open(url)) { model.notice = "Couldn’t open the link." }
        }
    }
}

// MARK: - Offline

/// The page's network boundary. The CSP and the navigation gate don't cover
/// `<link rel=preconnect>` or DNS prefetch; WebKit does ask content rules about
/// both, as about every load.
@MainActor
enum PageOffline {
    static let rules = """
    [{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
     {"trigger":{"url-filter":"^manta-page:"},"action":{"type":"ignore-previous-rules"}},
     {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},
     {"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}},
     {"trigger":{"url-filter":"^about:"},"action":{"type":"ignore-previous-rules"}}]
    """

    static func compile(_ done: @escaping @MainActor @Sendable (WKContentRuleList?) -> Void) {
        guard let store = WKContentRuleListStore.default() else { return done(nil) }
        store.compileContentRuleList(forIdentifier: "manta-page-offline", encodedContentRuleList: rules) { list, error in
            if let error { NSLog("[page] content rules: %@", String(describing: error)) }
            done(list)
        }
    }
}

// MARK: - The web view

struct PageWebView: UIViewRepresentable {
    let document: PageDocument
    let onLink: @MainActor (URL) -> Void
    let onStopped: @MainActor () -> Void

    static let linkHandler = "mantaPageLink"

    /// Runs in the app's own content world in the page's frame: the page can
    /// neither call it nor fake `isTrusted`.
    static let linkListener = """
    if (window !== window.top) window.addEventListener("click", function (e) {
      if (!e.isTrusted) return;
      var link = e.composedPath().find(function (n) { return n.localName === "a" && n.getAttribute("href") !== null; });
      if (!link) return;
      var href = link.getAttribute("href");
      if (href.charAt(0) === "#") return;
      var url;
      try { url = new URL(href, document.baseURI).href; } catch (x) { return; }
      window.webkit.messageHandlers.\(linkHandler).postMessage({ open: url });
    }, true);
    """

    /// WebRTC sends packets that neither the CSP nor content rules are asked about.
    static let noPeerConnections = """
    ["RTCPeerConnection", "webkitRTCPeerConnection"].forEach(function (name) {
      try { Object.defineProperty(window, name, { value: undefined, configurable: false }); } catch (x) {}
    });
    """

    func makeCoordinator() -> PageWebCoordinator {
        PageWebCoordinator(document: document, onLink: onLink, onStopped: onStopped)
    }

    func makeUIView(context: Context) -> WKWebView {
        Self.makeWebView(context.coordinator)
    }

    static func makeWebView(_ coordinator: PageWebCoordinator) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(coordinator, forURLScheme: PageWebRoute.scheme)
        let content = config.userContentController
        content.addUserScript(WKUserScript(source: noPeerConnections, injectionTime: .atDocumentStart,
                                           forMainFrameOnly: false, in: .page))
        content.addUserScript(WKUserScript(source: linkListener, injectionTime: .atDocumentStart,
                                           forMainFrameOnly: false, in: .defaultClient))
        content.add(coordinator, contentWorld: .defaultClient, name: linkHandler)
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = coordinator
        webView.uiDelegate = coordinator
        // A long press must not load a link on its own.
        webView.allowsLinkPreview = false
        // Nothing is loaded until the web view is offline; if it can't be, nothing is.
        PageOffline.compile { [weak webView] rules in
            guard let webView else { return }
            guard let rules, let url = PageWebRoute.wrapperURL(id: coordinator.document.id) else {
                coordinator.onStopped()
                return
            }
            content.add(rules)
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ uiView: WKWebView, coordinator: PageWebCoordinator) {
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: linkHandler, contentWorld: .defaultClient)
    }
}

@MainActor
final class PageWebCoordinator: NSObject, WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    let document: PageDocument
    private let onLink: @MainActor (URL) -> Void
    let onStopped: @MainActor () -> Void

    init(document: PageDocument, onLink: @escaping @MainActor (URL) -> Void, onStopped: @escaping @MainActor () -> Void) {
        self.document = document
        self.onLink = onLink
        self.onStopped = onStopped
    }

    // The bytes are already here, so every task is answered at once.
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, let route = PageWebRoute(url: url, id: document.id) else {
            task.didFailWithError(URLError(.unsupportedURL))
            return
        }
        let body: Data
        let csp: String
        switch route {
        case .wrapper:
            body = Data(PageWebRoute.wrapperPage(id: document.id).utf8)
            csp = PageWebRoute.wrapperCSP
        case .document:
            body = document.html
            csp = document.csp
        }
        let headers = ["Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp]
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: headers) else {
            task.didFailWithError(URLError(.badServerResponse))
            return
        }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, let frame = action.targetFrame,
           PageWebRoute.allows(url, id: document.id, isMainFrame: frame.isMainFrame,
                               isTap: action.navigationType != .other) {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        onStopped()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard !message.frameInfo.isMainFrame,
              let url = PageTapLink.url(fromMessage: message.body, server: KeychainCredentialStore.shared.serverURL)
        else { return }
        onLink(url)
    }

    // No new windows, no native-looking dialogs.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) {
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) {
        completionHandler(false)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (String?) -> Void) {
        completionHandler(nil)
    }
}
