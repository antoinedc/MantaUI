import Foundation

// ===========================================================================
// BET-824 — plan + context meter decisions, pure and view-free.
//
// Two meters, kept apart by placement not colour: the CONTEXT strip (how full
// this conversation is) under the navigation bar, and the PLAN-USAGE dot (how
// much of the subscription is spent) beside the model name. Both band at
// Anthropic's published breakpoints (70 / 90) — never invent others.
//
// This file holds ONLY the decisions (band, which window, banner gate, reset
// format) so they are unit-testable with plain values and
// no SwiftUI hierarchy, mirroring `BranchFreshnessPolicy` in ChatScreen.swift.
// Missing values are expressed with Swift optionals rather than a bespoke
// enum: a nil session window hides the dot; a nil context percentage hides
// the context strip. A missing value renders nothing — never a confident 0%.
// ===========================================================================

/// The severity band of a meter reading, from a percentage at the 70/90
/// breakpoints. A gate must never band a missing value — see `band` below.
enum MeterBand: Equatable {
    case ok
    case warn
    case danger
}

/// Pure decisions behind the two meters.
enum UsageMeters {

    /// Band a 0-100 percentage at Anthropic's published breakpoints: < 70
    /// green, 70–89 amber, ≥ 90 red. Callers pass only a real percentage; a
    /// missing value must render nothing upstream, never a confident `ok`.
    static func band(_ pct: Double) -> MeterBand {
        if pct >= 90 { return .danger }
        if pct >= 70 { return .warn }
        return .ok
    }

    /// Band a plan window from the BOX's own `tone` (SF-M18: under < 70, warn
    /// 70–89, danger 90–99, over ≥ 100). A window without a `tone` — an older
    /// box — has no band: callers tint it neutral (`tx4`) rather than computing a
    /// colour from `pct` here. The context meter keeps `band(_ pct:)`.
    static func band(_ window: UsageWindow) -> MeterBand? {
        switch window.tone {
        case "under": return .ok
        case "warn": return .warn
        case "danger", "over": return .danger
        default: return nil
        }
    }

    /// Clamp a 0-100 percentage (providers can report over 100).
    static func clamp(_ pct: Double) -> Double {
        min(max(pct, 0), 100)
    }

    /// Whether the (already-clamped) percentage is at/over 100 — the
    /// solid-disc state. Pure so the ≥100 boundary is unit-testable.
    static func isFull(_ pct: Double) -> Bool {
        pct >= 100
    }

    /// Whether the context meter should render at all.
    ///
    /// Above zero only: a fresh session with no billed turn reports 0% and a
    /// "Context 0%" row is noise. `nil` (unknown) and non-finite values never
    /// render.
    static func shouldShowContext(pct: Double?) -> Bool {
        guard let pct, pct.isFinite else { return false }
        return pct > 0
    }

    /// The 5-hour session window across all snapshots, or nil. `nil` is the
    /// signal that hides the usage dot — e.g. a snapshot set
    /// holding only a weekly window.
    static func sessionWindow(_ snapshots: [UsageSnapshot]) -> UsageWindow? {
        first(whereKind: "session", in: snapshots)
    }

    /// The 7-day weekly window across all snapshots, or nil.
    static func weeklyWindow(_ snapshots: [UsageSnapshot]) -> UsageWindow? {
        first(whereKind: "weekly", in: snapshots)
    }

    private static func first(whereKind kind: String, in snapshots: [UsageSnapshot]) -> UsageWindow? {
        for snapshot in snapshots {
            if let window = snapshot.windows.first(where: { $0.kind == kind }) {
                return window
            }
        }
        return nil
    }

    /// Whether the one-per-session weekly warning banner should show: the
    /// weekly window exists AND is ≥ 90% AND has not already been shown this
    /// session. It is the only thing standing between a green 5-hour dot and
    /// a multi-day lockout the user did not see coming. A STALE window (whose
    /// reset instant has already passed) never raises the ≥90% banner — the
    /// numbers still belong to a window that has ended.
    static func shouldShowWeeklyBanner(_ weekly: UsageWindow?, alreadyShown: Bool) -> Bool {
        guard let weekly, !alreadyShown else { return false }
        if weekly.stale == true { return false }
        return weekly.pct >= 90
    }

    /// The relative "how far away" reset distance, floored to at most two
    /// units — "45m" / "2h10m" / "2d4h". Mirrors the desktop
    /// `formatResetDistance` one-to-one so both clients print the same string
    /// for the same input. Pure arithmetic — no locale involvement.
    static func resetDistance(_ seconds: Int) -> String {
        if seconds <= 0 { return "now" }
        if seconds < 60 { return "under a minute" }
        let m = seconds / 60
        if seconds < 3600 { return "\(m)m" }
        let h = m / 60
        let mm = m % 60
        if seconds < 86400 {
            return mm == 0 ? "\(h)h" : "\(h)h\(mm)m"
        }
        let d = seconds / 86400
        let hh = (seconds % 86400) / 3600
        return hh == 0 ? "\(d)d" : "\(d)d\(hh)h"
    }

    /// The absolute anchor: "09:00" (same local calendar day), "Thu 09:00"
    /// (< 7 days away), or "Thu 21 Aug 09:00" otherwise — device locale, never
    /// a hardcoded pattern. Mirrors the desktop `formatResetAt`.
    static func resetAt(_ resetsAt: Date, now: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDate(resetsAt, inSameDayAs: now) {
            return Self.resetTimeFmt.string(from: resetsAt)
        }
        if resetsAt.timeIntervalSince(now) < 7 * 86400 {
            return Self.resetDayTimeFmt.string(from: resetsAt)
        }
        return Self.resetDateTimeFmt.string(from: resetsAt)
    }

    /// The sheet/banner reset line (the caller already supplies the "resets "
    /// prefix): "in 2h10m", with an absolute anchor appended only when the
    /// reset is NOT on the same local calendar day. A reset instant that has
    /// already passed reads "resetting…" — the dot carries the old number
    /// forward while the provider catches up (BET-965/967). Mirrors the
    /// desktop `formatWindowReset`.
    static func formatReset(_ resetsAt: Date, now: Date) -> String {
        let seconds = Int(resetsAt.timeIntervalSince(now))
        if seconds <= 0 { return "resetting…" }
        let line = "in " + resetDistance(seconds)
        if Calendar.current.isDate(resetsAt, inSameDayAs: now) {
            return line
        }
        return line + " (" + resetAt(resetsAt, now: now) + ")"
    }

    /// "824k" / "1M" / "148k" — the compact token-count display for the
    /// context sheet's "824k of 1M · Opus 4.7" and its legend. Nil / non-
    /// finite reads as "0"; a sub-1000 count prints whole; thousands get a
    /// "k", millions an "M".
    static func formatTokens(_ tokens: Double?) -> String {
        guard let tokens, tokens.isFinite, tokens > 0 else { return "0" }
        if tokens < 1_000 { return String(Int(tokens)) }
        if tokens < 1_000_000 { return "\(Int((tokens / 1000).rounded()))k" }
        return "\(Int((tokens / 1_000_000).rounded()))M"
    }

    /// The desktop's `providerLabel` lookup (`providerLabel` in
    /// src/renderer/UsageDial.tsx), shared verbatim so the iOS usage sheet and
    /// the desktop dial/popover never disagree about a provider's name: claude
    /// → "Claude", codex → "OpenAI", kimi → "Kimi", otherwise the adapter id
    /// capitalised (first character upper, rest unchanged — a 4th adapter needs
    /// no client change). Empty/missing → "".
    static func providerLabel(_ provider: String?) -> String {
        guard let provider, !provider.isEmpty else { return "" }
        switch provider {
        case "claude": return "Claude"
        case "codex": return "OpenAI"
        case "kimi": return "Kimi"
        case "opencode-go": return "OpenCode Go"
        default: return provider.prefix(1).uppercased() + provider.dropFirst()
        }
    }

    /// Whether the prompt cache is cold at `now`: the box sends the INSTANT it goes
    /// cold (`staleAt`, epoch ms) and the client only compares it with its own
    /// clock — no staleness rule lives here (WS11 D2).
    static func isCold(_ cache: StreamCachePayload?, now: Date) -> Bool {
        guard let staleAt = cache?.staleAt else { return false }
        return now.timeIntervalSince1970 * 1000 >= staleAt
    }

    /// Time since the last completed turn: the frame's `idleMs` is as of emission, so
    /// read the instant (`lastCompleted`) against the clock when the box sent it.
    static func idleMs(_ cache: StreamCachePayload, now: Date) -> Double {
        guard let last = cache.lastCompleted else { return cache.idleMs }
        return max(0, now.timeIntervalSince1970 * 1000 - last)
    }

    /// "344k cold" once the box's `staleAt` has passed, nil otherwise.
    static func staleChipLabel(_ cache: StreamCachePayload?, now: Date) -> String? {
        guard let cache, isCold(cache, now: now) else { return nil }
        return "\(formatTokens(cache.staleTokens)) cold"
    }

    // MARK: - Reset-time absolute formatters (BET-967)

    // OS locale on purpose (autoupdatingCurrent), and the TEMPLATE chooses
    // 12- vs 24-hour from the device — never a literal "HH:mm" pattern and
    // never a fixed POSIX locale. That single rule is what stops iOS
    // contradicting the desktop reset line.
    private static let resetTimeFmt: DateFormatter = Self.makeFmt(template: "jmm")
    private static let resetDayTimeFmt: DateFormatter = Self.makeFmt(template: "Ejmm")
    private static let resetDateTimeFmt: DateFormatter = Self.makeFmt(template: "EMMMdjmm")

    private static func makeFmt(template: String) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale.autoupdatingCurrent
        f.setLocalizedDateFormatFromTemplate(template)
        return f
    }
}
