import Foundation

// ===========================================================================
// The Swift port of `src/shared/workWords.mjs`: the words of a project's status,
// the same on the phone as on the desktop. Pinned by the shared
// `src/shared/workWords.fixture.json` (WorkWordsTests). Change both together.
// ===========================================================================

enum WorkWords {
    typealias TimeText = (Double) -> String

    /// "Mon 23:02" in the system's locale.
    static func defaultTime(_ ms: Double) -> String {
        format(ms, template: "EEEjjmm")
    }

    /// "21:40" in the system's locale.
    static func defaultClock(_ ms: Double) -> String {
        format(ms, template: "jjmm")
    }

    private static func format(_ ms: Double, template: String) -> String {
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate(template)
        return formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    private static func tasks(_ n: Int) -> String { "\(n) \(n == 1 ? "task" : "tasks")" }
    private static func areIs(_ n: Int) -> String { n == 1 ? "is" : "are" }

    static func slotsText(_ n: Int) -> String { "\(tasks(n)) waiting for a free slot (the box is busy)" }

    private static func provider(_ w: WorkWait) -> String {
        w.provider.flatMap { $0.isEmpty ? nil : $0 } ?? "provider"
    }

    private static func waitText(_ w: WorkWait, count: Int, _ time: TimeText) -> String {
        if w.kind == "plan" {
            let until = w.until.map { " until \(time($0))" } ?? ""
            return "\(tasks(count)) \(areIs(count)) waiting for the \(provider(w)) plan\(until)"
        }
        if w.kind == "budget" { return "\(tasks(count)) \(areIs(count)) waiting for the background budget" }
        return "\(tasks(count)) \(areIs(count)) waiting for a free slot (the box is busy)"
    }

    private static func faultText(_ w: WorkWait) -> String {
        var reason = w.reason ?? ""
        while let last = reason.last, last == "." || last.isWhitespace { reason.removeLast() }
        return "\(tasks(w.count)) couldn’t start\(reason.isEmpty ? "" : ": \(reason)")."
    }

    static func statusSentence(_ facts: SentenceFacts, time: TimeText = defaultTime) -> String {
        let waits = facts.waits.filter { $0.kind != "other" }
        let faults = facts.waits.filter { $0.kind == "other" }
        let waiting = facts.queued > 0 || !facts.waits.isEmpty
        let running = facts.running, finished = facts.finishedSinceLook
        let launchable = facts.launchable, failedOpen = facts.failedOpen, queued = facts.queued
        let failed = "\(tasks(failedOpen)) didn’t finish and nothing has picked \(failedOpen == 1 ? "it" : "them") up"
        var parts: [String] = []
        if failedOpen > 0 {
            parts.append(running > 0 ? "Work is moving, but \(failed)." : "\(failed.prefix(1).uppercased())\(failed.dropFirst()).")
        } else if running > 0 {
            parts.append("Work is moving as planned.")
        } else if launchable > 0 {
            parts.append("Work is about to start.")
        } else {
            parts.append(waiting ? "Nothing is running." : "Nothing is running or waiting.")
        }
        if running > 0 && finished > 0 {
            parts.append("\(tasks(running)) \(areIs(running)) running and \(finished) finished since you last looked.")
        } else if running > 0 {
            parts.append("\(tasks(running)) \(areIs(running)) running.")
        } else if finished > 0 {
            parts.append("\(tasks(finished)) finished since you last looked.")
        }
        if launchable > 0 {
            parts.append(running > 0
                ? "\(launchable) more \(launchable == 1 ? "task is" : "tasks are") ready to start."
                : "\(tasks(launchable)) \(areIs(launchable)) ready to start.")
        }
        let slotWait = waits.firstIndex { $0.kind == "slots" }
        let slotCount = queued + waits.filter { $0.kind == "slots" }.reduce(0) { $0 + $1.count }
        var phrases: [String] = []
        if queued > 0 && slotWait == nil {
            phrases.append(waitText(WorkWait(kind: "slots", count: queued), count: queued, time))
        }
        for (index, wait) in waits.enumerated() {
            if wait.kind != "slots" {
                phrases.append(waitText(wait, count: wait.count, time))
            } else if index == slotWait {
                phrases.append(waitText(wait, count: slotCount, time))
            }
        }
        if !phrases.isEmpty {
            let tail = queued > 0 || !faults.isEmpty ? "" : "; nothing else is blocked"
            parts.append("\(phrases.joined(separator: "; "))\(tail).")
        }
        parts.append(contentsOf: faults.map(faultText))
        return parts.joined(separator: " ")
    }

    private static let namesLabel = [
        "shipped": "Shipped", "checks": "Checks ran", "decisions": "Decided", "failed": "Didn’t finish",
    ]

    /// The Earlier row's two lines; nil (nothing since the last look) is no row.
    static func earlierLines(_ earlier: WorkEarlier?, time: TimeText = defaultClock,
                             recovery: Bool = false) -> (line1: String, line2: String?)? {
        guard let earlier else { return nil }
        let c = earlier.counts
        var parts = ["Since \(time(earlier.since))"]
        if let n = c.shipped, n > 0 { parts.append("\(n) shipped") }
        if let n = c.checks, n > 0 { parts.append("\(n) \(n == 1 ? "check" : "checks") ran") }
        if let n = c.decisions, n > 0 { parts.append("\(n) \(n == 1 ? "decision" : "decisions")") }
        if let failed = c.failed, failed > 0, !recovery {
            var passed = ""
            if let p = c.failedThenPassed, p > 0 { passed = p >= failed ? ", then passed" : ", \(p) then passed" }
            var again = ""
            if let r = c.failedRetried, r > 0 { again = r >= failed ? ", started again" : ", \(r) started again" }
            parts.append("\(failed) didn’t finish\(passed)\(again)")
        }
        if parts.count == 1 && earlier.total > 0 {
            parts.append("\(earlier.total) \(earlier.total == 1 ? "event" : "events")")
        }
        var line2: String?
        if let names = earlier.names, !names.items.isEmpty, !(recovery && names.kind == "failed") {
            let list = names.items.map { item in (item.number.map { "#\($0) " } ?? "") + item.title }.joined(separator: ", ")
            line2 = "\(namesLabel[names.kind] ?? "Items") \(list)\(names.more > 0 ? ", and \(names.more) more" : "")"
        }
        return (parts.joined(separator: " · "), line2)
    }

    /// The name of a `provider/model` key from the client's catalogue; an older box can still send none.
    static func modelLabel(_ key: String?, catalogue: [String: String] = [:]) -> String {
        guard let key, !key.isEmpty else { return "Model not set" }
        if let name = catalogue[key], !name.isEmpty { return name }
        guard let slash = key.firstIndex(of: "/") else { return key }
        return String(key[key.index(after: slash)...])
    }

    static func failedText(_ n: Int) -> String { "\(tasks(n)) failed" }
    static func needsText(_ n: Int) -> String { "\(n) \(n == 1 ? "decision needs" : "decisions need") you" }

    /// A project row's one line: the single most relevant fact.
    static func cardLine(_ facts: SentenceFacts, lastActiveAt: Double? = nil, time: TimeText = defaultTime) -> String {
        if facts.failedOpen > 0 { return failedText(facts.failedOpen) }
        if facts.needs > 0 { return needsText(facts.needs) }
        let running = facts.running
        let alongside = running > 0 ? " · \(running) running" : ""
        if let fault = facts.waits.first(where: { $0.kind == "other" }) { return "\(tasks(fault.count)) couldn’t start\(alongside)" }
        if let plan = facts.waits.first(where: { $0.kind == "plan" }) {
            let until = running == 0 ? plan.until.map { " until \(time($0))" } ?? "" : ""
            return "Waiting for the \(provider(plan)) plan\(until)\(alongside)"
        }
        if facts.waits.contains(where: { $0.kind == "budget" }) { return "Waiting for the background budget\(alongside)" }
        if running > 0 { return "\(running) running" }
        let slots = facts.queued + facts.waits.filter { $0.kind == "slots" }.reduce(0) { $0 + $1.count }
        if slots > 0 { return slotsText(slots) }
        if facts.launchable > 0 { return "\(facts.launchable) ready to start" }
        return lastActiveAt.map { "Quiet since \(time($0))" } ?? "Quiet"
    }

    static func durationText(_ ms: Double) -> String {
        let min = max(1, Int((ms / 60_000).rounded()))
        let h = min / 60, m = min % 60
        return h == 0 ? "\(m) min" : m == 0 ? "\(h) h" : "\(h) h \(m) min"
    }

    private static func matches(_ text: String, _ pattern: String) -> Bool {
        text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    static func isLostLogin(_ endReason: String?) -> Bool {
        let text = endReason ?? ""
        return matches(text, "\\boauth\\b.*\\brevoked\\b") || matches(text, "\\btoken\\b.*\\b(revoked|expired)\\b")
    }

    /// One plain sentence for why a run failed; nil when nothing is known.
    static func failureReason(_ endReason: String?, durationMs: Double? = nil) -> String? {
        let text = (endReason ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if text.isEmpty { return nil }
        if text == "time-limit" {
            let after = durationMs.map { $0 >= 60_000 ? " after \(durationText($0))" : "" } ?? ""
            return "Ran out of time\(after)"
        }
        if text == "stalled" { return "Stopped making progress" }
        if text == "never-started" { return "Couldn’t start" }
        if matches(text, "^interrupted|cut off|upgrade") { return "Cut off by a restart" }
        if isLostLogin(text) { return "Lost its login to the model provider" }
        if matches(text, "usage limit") { return "Hit the plan’s usage limit" }
        // The desktop counts UTF-16 units, so this does too.
        if text.utf16.count <= 100 { return text }
        var cut = String(decoding: Array(text.utf16.prefix(99)), as: UTF16.self)
        while let last = cut.last, last.isWhitespace { cut.removeLast() }
        return cut + "…"
    }
}
