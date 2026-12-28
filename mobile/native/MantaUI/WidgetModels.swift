import Foundation

// ===========================================================================
// WidgetModels.swift — inline-widget models + pure live-window logic.
//
// A widget is a model-authored, sandboxed HTML document announced to the
// clients on the `/events` bus as ONE kind (`widget`) with an `action`
// discriminator (only `show` today), carrying the served URL plus the same
// reserved-box dimension fields the media kind uses. The box spine
// (src/server/widgets.mjs) is the single source of the payload shape; this
// file holds the device-side mirror and the pure rules the live window is
// built on.
//
// ROW IDENTITY: a widget's stable identity is its `id` from the bus event —
// never an index and never a UUID minted at render time. Liveness is a
// property of the widget in a `@MainActor` store (WidgetLiveStore), NOT of the
// transcript cell, so a cell that scrolls away and back does not flicker a
// widget in and out of the live set. This file only contains the value-type
// decision maker; the store owns the state.
// ===========================================================================

/// The wallet-card reference carried by a `.file` transcript block's `.widget`
/// attachment kind. Equatable + Sendable so it flows through the pure block
/// mapping unchanged, and its `id` is the deterministic row identity.
struct WidgetRef: Equatable, Identifiable, Sendable {
    let id: String
    /// The served `https://<box>/widgets/<id>` URL. Could be nil on a partial
    /// frame; the live webview then falls back to the `manta-widget://<id>`
    /// URL derived from the id alone.
    let url: String?
    let title: String?
    /// The declared starting size from the bus payload. `width`/`height` in
    /// points, `aspectRatio` unitless. The height the page reports replaces it
    /// (`WidgetMetrics`).
    let width: Double?
    let height: Double?
    let aspectRatio: Double?
    let sessionId: String?
    let messageId: String?

    init(id: String, url: String?, title: String?, width: Double?, height: Double?,
         aspectRatio: Double?, sessionId: String?, messageId: String?) {
        self.id = id
        self.url = url
        self.title = title
        self.width = width
        self.height = height
        self.aspectRatio = aspectRatio
        self.sessionId = sessionId
        self.messageId = messageId
    }
}

/// The wire payload of a `kind: "widget"` frame, mirroring exactly what
/// src/server/widgets.mjs publishes (id, url, title, width, height,
/// aspectRatio, sessionId, messageId — lowercase `d` routing fields, the
/// BET-1328 shared contract). Optional fields tolerate a partial frame.
struct WidgetPayload: Codable, Equatable, Sendable {
    var action: String
    var id: String?
    var url: String?
    var title: String?
    var width: Double?
    var height: Double?
    var aspectRatio: Double?
    var sessionId: String?
    var messageId: String?
}

// MARK: - The live window (pure)

/// The pure eviction decision for the widget live set.
///
/// All four rules of the design (see the issue) are test cases here:
///   1. Cap: at most `maxLive` widgets are live, box-wide, including tap-
///      activated ones.
///   2. Grant, don't recompute: a widget goes live on arrival and keeps it
///      until it is BOTH off-screen AND out of the newest-2. Nothing ever goes
///      dead while it is on screen.
///   3. A session open (a single `arriving` id) activates only the newest —
///      one web content process on open.
///   4. A memory warning drops the whole set to zero — that is a store action
///      (the store clears `live` out-of-band), not this function.
///
/// `existing` (ordered, oldest first) and `onScreen` are pure inputs; the
/// function neither stores nor derives liveness from the cell. The single
/// entry point the store funnels every mutation through, so the cap and the
/// screen protection cannot be bypassed by a call site.
enum WidgetLiveWindow {
    static let maxLive = 2

    static func resolve(existing: [String], arriving: String?, onScreen: Set<String>) -> [String] {
        var live = existing
        // Rule 2 + 3 grant: a single arriving widget goes live (the newest).
        if let arriving, !arriving.isEmpty, !live.contains(arriving) {
            live.append(arriving)
        }
        // Rule 1 builds the cap out of rule 2's eviction test: keep the newest
        // `maxLive` (they are live because they are new), plus anything on
        // screen (rule 2's "never torn out from under a finger" — the only
        // thing that may hold the set above the cap). Evict the rest, oldest
        // first, preserving arrival order.
        let newestLive = Set(live.suffix(maxLive))
        return live.filter { newestLive.contains($0) || onScreen.contains($0) }
    }
}

// MARK: - The card's height (pure)

/// The one height rule of a widget's card, used by every state (live, snapshot,
/// placeholder, stopped) so nothing reflows when a widget activates, dies or
/// restores: the height the page reported, else what the widget declared, never
/// more than `maxHeight`. `availableWidth` is the row width before the
/// `maxWidth` cap (the `--inline-max-w` token) is applied.
enum WidgetMetrics {
    /// A pragmatic floor/fallback when a widget declares none of the height
    /// dimensions (keeps a placeholder from collapsing to a hairline).
    static let defaultHeight: CGFloat = 120

    /// The tallest a card gets in the transcript; the rest is behind the expand
    /// button. Taller than the desktop's 300 because a phone stacks what the
    /// desktop shows side by side.
    static let maxHeight: CGFloat = 600

    /// The box shape for a widget that declares a width and nothing about its
    /// height: the desktop's default (`resolveMediaAspect`). The declared width
    /// is a desktop card width (up to ~1100), so it is never used as a height.
    static let widthOnlyAspectRatio: CGFloat = 16.0 / 9.0

    static func height(ref: WidgetRef, reported: CGFloat? = nil, availableWidth: CGFloat, maxWidth: CGFloat) -> CGFloat {
        min(naturalHeight(ref: ref, reported: reported, availableWidth: availableWidth, maxWidth: maxWidth), maxHeight)
    }

    /// True when the cap cuts the card short.
    static func isClipped(ref: WidgetRef, reported: CGFloat?, availableWidth: CGFloat, maxWidth: CGFloat) -> Bool {
        naturalHeight(ref: ref, reported: reported, availableWidth: availableWidth, maxWidth: maxWidth) > maxHeight
    }

    private static func naturalHeight(ref: WidgetRef, reported: CGFloat?, availableWidth: CGFloat, maxWidth: CGFloat) -> CGFloat {
        let width = min(max(availableWidth, 0), maxWidth)
        if let reported { return reported }
        if let h = ref.height, h > 0 { return h }
        if let ratio = ref.aspectRatio, ratio > 0 { return width / ratio }
        if let w = ref.width, w > 0 { return width / widthOnlyAspectRatio }
        return defaultHeight
    }
}

/// A `{ height: <px> }` message from the box's height script, as the wrapper
/// page passes it on. The number is a claim by untrusted content: exactly that
/// shape, finite, from the wrapper (the main frame), clamped.
enum WidgetHeightReport {
    static let range: ClosedRange<CGFloat> = 32...6000

    static func height(body: Any, isMainFrame: Bool) -> CGFloat? {
        guard isMainFrame,
              let message = body as? [String: Any], message.count == 1,
              let number = message["height"] as? NSNumber else { return nil }
        let value = number.doubleValue
        guard value.isFinite, value >= 0 else { return nil }
        return min(max(CGFloat(value.rounded(.up)), range.lowerBound), range.upperBound)
    }
}

/// The reported heights by snippet id. A change applies only if it moves the
/// card by `minStep` or more, at most once per `minInterval`; the last value
/// wins. Time is passed in.
struct WidgetHeightBook {
    static let minStep: CGFloat = 2
    static let minInterval: TimeInterval = 0.1

    private(set) var applied: [String: CGFloat] = [:]
    private var appliedAt: [String: TimeInterval] = [:]
    private var pending: [String: CGFloat] = [:]

    /// Returns how long to wait before calling `flush`, or nil when there is
    /// nothing to schedule.
    mutating func offer(id: String, height: CGFloat, now: TimeInterval) -> TimeInterval? {
        if pending[id] != nil {
            pending[id] = height
            return nil
        }
        if let last = appliedAt[id], now - last < Self.minInterval {
            guard moves(id: id, to: height) else { return nil }
            pending[id] = height
            return Self.minInterval - (now - last)
        }
        apply(id: id, height: height, now: now)
        return nil
    }

    mutating func flush(id: String, now: TimeInterval) {
        guard let height = pending.removeValue(forKey: id) else { return }
        apply(id: id, height: height, now: now)
    }

    private func moves(id: String, to height: CGFloat) -> Bool {
        guard let current = applied[id] else { return true }
        return abs(height - current) >= Self.minStep
    }

    private mutating func apply(id: String, height: CGFloat, now: TimeInterval) {
        guard moves(id: id, to: height) else { return }
        applied[id] = height
        appliedAt[id] = now
    }
}

// MARK: - The two pages of a widget web view (pure)

/// The scheme loads WebKit is still waiting on. Answering a task after WebKit stopped it raises "This task has
/// already been stopped" and ends the app, and a fetch can outlive its web view: every answer is claimed here first.
/// The answer holds its task, so an id cannot be reused while it is in flight.
struct WidgetSchemeLoads {
    private var waiting: Set<ObjectIdentifier> = []

    mutating func start(_ task: AnyObject) { waiting.insert(ObjectIdentifier(task)) }

    mutating func stop(_ task: AnyObject) { waiting.remove(ObjectIdentifier(task)) }

    /// True once, for a task that was started and not stopped: answer it now.
    mutating func claim(_ task: AnyObject) -> Bool { waiting.remove(ObjectIdentifier(task)) != nil }
}

/// `manta-widget://<id>/card` is the app's wrapper page (the web view's own
/// document); `manta-widget://<id>/` is the snippet, in the wrapper's frame.
enum WidgetRoute: Equatable {
    case card(id: String)
    case document(id: String)

    static let scheme = "manta-widget"

    init?(url: URL) {
        guard url.scheme == Self.scheme, let id = url.host, !id.isEmpty, url.query == nil else { return nil }
        switch url.path {
        case "/card": self = .card(id: id)
        case "/": self = .document(id: id)
        default: return nil
        }
    }

    /// The navigation gate: the main frame may only hold this widget's wrapper,
    /// a child frame only this widget's document.
    static func allows(_ url: URL, widgetID: String, isMainFrame: Bool) -> Bool {
        WidgetRoute(url: url) == (isMainFrame ? .card(id: widgetID) : .document(id: widgetID))
    }
}

/// The wrapper page and the script that hears the snippet's height. The page has
/// no script of its own: the listener is injected by the app into its own content
/// world, so neither the wrapper's page world nor the snippet can reach it.
enum WidgetWrapper {
    static let handlerName = "mantaWidgetHeight"

    static let csp = "default-src 'none'; style-src 'unsafe-inline'; frame-src manta-widget:"

    /// `scrolls` is false inline, so a snippet never fights the transcript's pan.
    static func page(id: String, scrolls: Bool) -> String {
        let scrolling = scrolls ? "" : #" scrolling="no""#
        return """
        <!doctype html>
        <html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style>
        </head><body><iframe sandbox="allow-scripts" src="\(WidgetRoute.scheme)://\(id)/"\(scrolling)></iframe></body></html>
        """
    }

    /// Passes on `{ height: <number> }` from the snippet's frame and nothing else.
    static let heightListener = """
    window.addEventListener("message", function (e) {
      var frame = document.querySelector("iframe"), d = e.data;
      if (!frame || e.source !== frame.contentWindow) return;
      if (!d || typeof d !== "object" || Array.isArray(d)) return;
      var keys = Object.keys(d);
      if (keys.length !== 1 || keys[0] !== "height" || typeof d.height !== "number") return;
      window.webkit.messageHandlers.\(handlerName).postMessage({ height: d.height });
    });
    """
}
