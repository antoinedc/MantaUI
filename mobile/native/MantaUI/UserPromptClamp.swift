import Foundation

// ===========================================================================
// A long user prompt shows its first four lines and a "Show more" toggle
// (desktop: ClampedMarkdown.tsx). The decisions are pure and live here; the view
// (`UserBand`) measures the text and draws.
// ===========================================================================

enum UserPromptClamp {
    /// How many lines a collapsed prompt shows.
    static let lineLimit = 4

    /// Whether the whole text is laid out (hidden) to be measured against the clamped one. Every collapsed prompt
    /// is: the clamp cuts at four LAYOUT lines, so no property of the string (its length, its line feeds — Unicode
    /// line separators and accessibility text sizes break a short one over four lines) says it fits. An unmeasured
    /// prompt must never be the one that is cut without a "Show more".
    static func measuresFullHeight(expanded: Bool) -> Bool {
        !expanded
    }

    /// The measured height of the whole text exceeds what the clamp shows. One
    /// point of slack so rounding never offers a toggle that reveals nothing.
    static func overflows(fullHeight: CGFloat, visibleHeight: CGFloat) -> Bool {
        visibleHeight > 0 && fullHeight > visibleHeight + 1
    }

    /// Short prompts show no toggle; an expanded one always does ("Show less").
    static func showsToggle(expanded: Bool, overflows: Bool) -> Bool {
        expanded || overflows
    }

    static func toggleLabel(expanded: Bool) -> String {
        expanded ? "Show less" : "Show more"
    }
}
