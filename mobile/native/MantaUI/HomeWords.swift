import Foundation

// ===========================================================================
// Which of the words Home shows and in what order its projects come: the Swift
// port of `src/renderer/work/homeView.ts` and `src/shared/homeOrder.mjs`.
// ===========================================================================

enum HomeWords {
    static func greeting(_ now: Date, calendar: Calendar = .current) -> String {
        let hour = calendar.component(.hour, from: now)
        return hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening"
    }

    /// What needs you, what failed, what runs, what finished; a zero line is not there.
    static func lede(_ box: WorkHome.Box) -> [String] {
        var lines: [String] = []
        if box.needs > 0 { lines.append(WorkWords.needsText(box.needs)) }
        if box.facts.failedOpen > 0 { lines.append(WorkWords.failedText(box.facts.failedOpen)) }
        if box.facts.running > 0 { lines.append("\(box.facts.running) running") }
        if box.facts.finishedSinceLook > 0 { lines.append("\(box.facts.finishedSinceLook) finished since you last looked") }
        return lines
    }

    private static let hourMs = 3_600_000.0

    /// The end of the last hour with a finished run, never later than `now`.
    static func lastActive(strip: [Int], now: Double) -> Double? {
        guard let last = strip.lastIndex(where: { $0 > 0 }) else { return nil }
        let hourStart = (now / hourMs).rounded(.down) * hourMs
        return min(now, hourStart - Double(strip.count - 1 - last) * hourMs + hourMs)
    }

    /// "22:58" for today, "Thu 22:58" for another day.
    static func timeText(_ at: Double, now: Double, calendar: Calendar = .current) -> String {
        let same = calendar.isDate(Date(timeIntervalSince1970: at / 1000), inSameDayAs: Date(timeIntervalSince1970: now / 1000))
        return same ? WorkWords.defaultClock(at) : WorkWords.defaultTime(at)
    }

    static func projectLine(_ project: WorkHome.Project, now: Double) -> String {
        WorkWords.cardLine(project.facts, lastActiveAt: lastActive(strip: project.strip, now: now),
                           time: { timeText($0, now: now) })
    }

    private static func hoursSinceActive(_ strip: [Int]) -> Int? {
        strip.lastIndex(where: { $0 > 0 }).map { strip.count - 1 - $0 }
    }

    /// 0 needs you, 1 failed, 2 blocked, 3 running, 4 recently active, 5 quiet.
    private static func tier(_ p: WorkHome.Project) -> Int {
        if p.facts.needs > 0 { return 0 }
        if p.facts.failedOpen > 0 { return 1 }
        if p.status == "blocked" || p.facts.waits.contains(where: { $0.kind != "slots" }) { return 2 }
        if p.facts.running > 0 { return 3 }
        return hoursSinceActive(p.strip) != nil ? 4 : 5
    }

    /// The slugs of Home's projects, most important first.
    static func order(_ projects: [WorkHome.Project]) -> [String] {
        projects.sorted { a, b in
            let ta = tier(a), tb = tier(b)
            if ta != tb { return ta < tb }
            if ta == 3, a.facts.running != b.facts.running { return a.facts.running > b.facts.running }
            if ta == 4 {
                let ha = hoursSinceActive(a.strip) ?? 0, hb = hoursSinceActive(b.strip) ?? 0
                if ha != hb { return ha < hb }
            }
            let names = a.name.compare(b.name, options: [.caseInsensitive, .diacriticInsensitive], range: nil, locale: .current)
            if names != .orderedSame { return names == .orderedAscending }
            return a.slug < b.slug
        }.map(\.slug)
    }

    /// The projects as `order` has them; one the order doesn't know goes at the end.
    static func apply(_ projects: [WorkHome.Project], order: [String]) -> [WorkHome.Project] {
        var at: [String: Int] = [:]
        for (i, slug) in order.enumerated() { at[slug] = i }
        return projects.enumerated().sorted {
            let a = at[$0.element.slug] ?? order.count, b = at[$1.element.slug] ?? order.count
            return a != b ? a < b : $0.offset < $1.offset
        }.map(\.element)
    }
}
