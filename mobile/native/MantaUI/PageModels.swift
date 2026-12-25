import Foundation
#if canImport(Combine)
import Combine
#endif

// ===========================================================================
// A page artifact opened inside the app: which addresses are box pages, what the
// page may ask of the app, and the viewer's state. Pure, so it is unit-tested on
// Linux. The page itself is UNTRUSTED model-written HTML (`PageViewerScreen`).
// ===========================================================================

/// The box's page addresses. Only the id is ever taken from a link: the page is
/// always loaded from the address this phone is paired with.
enum PageAddress {
    static let prefix = "/artifact-pages/"

    /// The page id of a LINK: a relative page path, one on the paired server's own
    /// origin, or the app's own `manta://page/<id>`. A same-shaped address on any
    /// other host is somebody else's link and stays one.
    static func id(of url: URL, server: URL?) -> String? {
        switch url.scheme?.lowercased() {
        case "manta":
            return url.host == "page" ? hexID(url.path.dropFirst()) : nil
        case nil:
            return url.host == nil ? serverPageID(path: url.path) : nil
        case "http", "https":
            guard let server, origin(url) == origin(server) else { return nil }
            return serverPageID(path: url.path)
        default:
            return nil
        }
    }

    /// The page id of an address the box itself gave as its own (`artifacts:get`),
    /// which may carry its published host rather than the paired one.
    static func serverPageID(path: String) -> String? {
        guard path.hasPrefix(prefix) else { return nil }
        return hexID(path.dropFirst(prefix.count))
    }

    private static func hexID(_ candidate: Substring) -> String? {
        let hex = "0123456789abcdef"
        return candidate.count == 64 && candidate.allSatisfy { hex.contains($0) } ? String(candidate) : nil
    }

    private static func origin(_ url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? ""
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        return "\(scheme)://\(url.host?.lowercased() ?? ""):\(port)"
    }

    static func url(server: URL, id: String) -> URL? {
        var parts = URLComponents(url: server, resolvingAgainstBaseURL: false)
        parts?.path = prefix + id
        parts?.query = nil
        parts?.fragment = nil
        return parts?.url
    }
}

/// A markdown link in a chat is drawn by a `UITextView`, which hands a tap to the
/// system and not to SwiftUI: a box page link would go to Safari, which the box
/// refuses. So such a link is re-addressed to the app's own scheme.
enum PageMarkdown {
    /// A link's destination, bare or `<…>`, with or without a title after it.
    private static let destination = try? NSRegularExpression(
        pattern: #"(?<=\]\()(<[^<>]*>|[^\s()<>]+)(?=(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\))"#)
    private static let autolink = try? NSRegularExpression(pattern: #"(?<!\]\()<(https?://[^<>\s]*)>"#)

    /// One line of prose (never a line of fenced code). `server` is the paired one.
    static func rewrite(_ line: String, server: URL?) -> String {
        guard line.contains(PageAddress.prefix) else { return line }
        let out = replace(destination, in: line, server: server) { _, id in "manta://page/\(id)" }
        return replace(autolink, in: out, server: server) { url, id in "[\(url)](manta://page/\(id))" }
    }

    /// Each match whose address (group 1) is a page link, as `replacement` writes it.
    private static func replace(_ pattern: NSRegularExpression?, in text: String, server: URL?,
                                with replacement: (_ address: String, _ id: String) -> String) -> String {
        guard let pattern else { return text }
        var out = text
        for match in pattern.matches(in: text, range: NSRange(text.startIndex..., in: text)).reversed() {
            guard let whole = Range(match.range, in: out), let group = Range(match.range(at: 1), in: out) else { continue }
            let address = String(out[group])
            let bare = address.trimmingCharacters(in: CharacterSet(charactersIn: "<>"))
            guard let url = URL(string: bare.replacingOccurrences(of: "&amp;", with: "&")),
                  let id = PageAddress.id(of: url, server: server) else { continue }
            out.replaceSubrange(whole, with: replacement(address, id))
        }
        return out
    }
}

/// A link the person tapped inside a page: an https address for Safari, or a page
/// of the paired server. Never the app's own scheme: a page can't route the app.
enum PageTapLink {
    static func url(fromMessage body: Any, server: URL?) -> URL? {
        guard let body = body as? [String: Any], let raw = body["open"] as? String,
              raw.count <= 2048, let url = URL(string: raw), url.host?.isEmpty == false else { return nil }
        switch url.scheme?.lowercased() {
        case "https": return url
        case "http": return PageAddress.id(of: url, server: server) != nil ? url : nil
        default: return nil
        }
    }
}

/// The two documents of the page's web view: the app's wrapper
/// (`manta-page://<id>/view`) and the page in its sandboxed frame (`manta-page://<id>/`).
enum PageWebRoute: Equatable {
    case wrapper, document

    static let scheme = "manta-page"
    static let wrapperCSP = "default-src 'none'; style-src 'unsafe-inline'; frame-src manta-page:"

    init?(url: URL, id: String) {
        guard url.scheme == Self.scheme, url.host == id, url.query == nil else { return nil }
        switch url.path {
        case "/view": self = .wrapper
        case "", "/": self = .document
        default: return nil
        }
    }

    /// The navigation gate. The only move a person's tap may make is to a part of
    /// the same page (`#section`).
    static func allows(_ url: URL, id: String, isMainFrame: Bool, isTap: Bool) -> Bool {
        guard PageWebRoute(url: url, id: id) == (isMainFrame ? .wrapper : .document) else { return false }
        return !isTap || (!isMainFrame && url.fragment != nil)
    }

    static func wrapperURL(id: String) -> URL? { URL(string: "\(scheme)://\(id)/view") }

    static func wrapperPage(id: String) -> String {
        """
        <!doctype html>
        <html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0;background:#fff}</style>
        </head><body><iframe sandbox="allow-scripts" src="\(scheme)://\(id)/"></iframe></body></html>
        """
    }
}

/// A page as the box sent it, with the policy it must be shown under.
struct PageDocument: Equatable, Sendable {
    var id: String
    var html: Data
    var csp: String

    /// The document's own `<title>`, for a page opened from a bare link.
    var title: String? {
        // Lossy on purpose: the cut can fall inside a character.
        // swiftlint:disable:next optional_data_string_conversion
        let text = String(decoding: html.prefix(64 * 1024), as: UTF8.self)
        guard let open = text.range(of: "<title[^>]*>", options: [.regularExpression, .caseInsensitive]),
              let close = text.range(of: "</title", options: .caseInsensitive, range: open.upperBound..<text.endIndex)
        else { return nil }
        var title = String(text[open.upperBound..<close.lowerBound])
        for (entity, value) in [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&amp;", "&")] {
            title = title.replacingOccurrences(of: entity, with: value)
        }
        title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? nil : title
    }
}

/// The box has no page at this address any more.
struct PageGone: Error {}

enum PageWords {
    static let opening = "Opening the page…"
    static let expired = "This page has expired."
    static let unreachable = "Couldn’t open the page: your box can’t be reached."
    static let cannotShow = "This page can’t be shown."

    static func failed(_ words: String) -> String { "Couldn’t open the page: \(words)" }

    /// The version menu's small line, in the desktop's words (`pageView.agoText`).
    static func ago(_ at: Double, now: Date, calendar: Calendar = .current) -> String {
        let then = Date(timeIntervalSince1970: at / 1000)
        let minutes = max(0, Int((now.timeIntervalSince(then) / 60).rounded()))
        if minutes < 1 { return "just now" }
        if minutes < 60 { return "\(minutes) min ago" }
        if minutes < 24 * 60 { return "\(Int((Double(minutes) / 60).rounded())) h ago" }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: then), to: calendar.startOfDay(for: now)).day ?? 0
        if days <= 1 { return "yesterday" }
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.setLocalizedDateFormatFromTemplate("dMMM")
        return formatter.string(from: then)
    }
}

/// What the viewer was asked to open.
enum PageTarget: Equatable, Sendable {
    /// A page artifact: its title and versions come from the box.
    case artifact(id: String, title: String)
    /// A link to a page: there is no artifact to ask about, so no version menu.
    case link(pageID: String)
}

enum PageViewerState: Equatable {
    case opening
    case shown(PageDocument)
    case expired
    case unreachable
    case failed(String)

    static func of(_ error: Error) -> PageViewerState {
        if error is PageGone { return .expired }
        if HomeErrors.isUnreachable(error) { return .unreachable }
        return .failed(PageWords.failed(HomeErrors.words(error)))
    }
}

struct PageAPI: Sendable {
    var content: @Sendable (_ artifactID: String) async throws -> (row: ReadyArtifact, content: ArtifactContent)
    var document: @Sendable (_ pageID: String) async throws -> PageDocument
    var seen: @Sendable (_ artifactID: String) async throws -> Void
}

@MainActor
final class PageViewerModel {
    #if canImport(Combine)
    @Published private(set) var state: PageViewerState = .opening
    @Published private(set) var title: String
    @Published private(set) var versions: [ArtifactContent.Version] = []
    /// The version on screen (an artifact id).
    @Published private(set) var shownID: String?
    @Published private(set) var switching = false
    /// Something that failed beside a page that did open.
    @Published var notice: String?
    #else
    private(set) var state: PageViewerState = .opening
    private(set) var title: String
    private(set) var versions: [ArtifactContent.Version] = []
    private(set) var shownID: String?
    private(set) var switching = false
    var notice: String?
    #endif

    private let target: PageTarget
    private let api: PageAPI
    /// The version asked for last; Try again asks for it again.
    private var wanted: String?
    private var latestAsk = 0

    init(target: PageTarget, api: PageAPI) {
        self.target = target
        self.api = api
        if case .artifact(let id, let title) = target {
            self.title = title
            wanted = id
        } else {
            title = "Page"
        }
    }

    var shownVersion: ArtifactContent.Version? { versions.first { $0.id == shownID } }

    func choose(_ versionID: String) async {
        wanted = versionID
        await load()
    }

    func load() async {
        latestAsk += 1
        let ask = latestAsk
        // What is on screen stays while another version is read.
        if case .shown = state { switching = true } else { state = .opening }
        notice = nil
        do {
            let opened = try await read(ask)
            guard ask == latestAsk else { return }
            switching = false
            if let opened { await markSeen(opened) }
        } catch {
            guard ask == latestAsk else { return }
            switching = false
            if error is CancellationError { return }
            state = .of(error)
        }
    }

    /// The artifact that is now on screen, if one is.
    private func read(_ ask: Int) async throws -> String? {
        let pageID: String
        var artifactID: String?
        switch target {
        case .link(let id):
            pageID = id
        case .artifact:
            guard let id = wanted else { return nil }
            let got = try await api.content(id)
            guard ask == latestAsk else { return nil }
            title = got.row.title
            versions = got.content.page?.versions ?? versions
            guard got.content.availability == "available" else {
                shownID = id
                state = .expired
                return nil
            }
            guard let address = got.content.page?.url.flatMap(URL.init(string:)),
                  let found = PageAddress.serverPageID(path: address.path) else {
                state = .failed(PageWords.cannotShow)
                return nil
            }
            pageID = found
            artifactID = id
        }
        let document = try await api.document(pageID)
        guard ask == latestAsk else { return nil }
        if artifactID == nil { title = document.title ?? title }
        shownID = artifactID
        state = .shown(document)
        return artifactID
    }

    private func markSeen(_ artifactID: String) async {
        do {
            try await api.seen(artifactID)
        } catch {
            notice = "It worked, but it couldn’t be cleared from Ready: \(HomeErrors.words(error))"
        }
    }
}

#if canImport(Combine)
extension PageViewerModel: ObservableObject {}
#endif
