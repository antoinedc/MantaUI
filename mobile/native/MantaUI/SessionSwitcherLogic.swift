import Foundation

// ===========================================================================
// WS04 §10 — the quick session switcher's pure logic: an exact port of the
// desktop ⌘K palette's `fuzzySessionScore` (`chatUtils.ts:2038-2065`) and the
// recents list. Foundation-only (D19).
// ===========================================================================

/// One searchable session (a window, with the project that holds it).
struct SessionSwitcherCandidate: Equatable, Sendable {
    /// `"<project>#<windowIndex>"`.
    var key: String
    var project: String
    var windowIndex: Int
    var name: String
    /// The session of a window-less (virtual) row — opened by asking the box for a window first
    /// (`SessionListStore.materialize`); nil for a window. `windowIndex` is -1 then.
    var virtualSessionId: String? = nil
}

enum SessionSwitcher {
    /// > 0 when `query` matches `"<session> <workspace>"`, 0 when it doesn't.
    /// A contiguous substring scores `1000 - index` (earlier is higher); an
    /// ordered subsequence scores `100` plus `10` per adjacent hit. An empty
    /// query matches everything at 1.
    static func score(query: String, session: String, workspace: String) -> Int {
        if query.isEmpty { return 1 }
        let q = Array(query.lowercased())
        let hay = Array("\(session) \(workspace)".lowercased())
        if let at = firstIndex(of: q, in: hay) {
            return 1000 - at
        }
        var qi = 0
        var gapBonus = 0
        var lastIdx = -1
        var hi = 0
        while hi < hay.count && qi < q.count {
            if hay[hi] == q[qi] {
                if lastIdx >= 0 && hi == lastIdx + 1 { gapBonus += 10 }
                lastIdx = hi
                qi += 1
            }
            hi += 1
        }
        if qi < q.count { return 0 }
        return 100 + gapBonus
    }

    /// One project's sessions as candidates, most recent activity first — nil when the box does not list `name`
    /// (the caller falls back to every project); an empty list when it does but offers nothing to switch to.
    ///
    /// Candidates are the rows the session list shows (`SessionTreeRows.rows`), so a window-less (virtual) session
    /// is offered too. A background job — a job window, or a virtual row that is a job — is never offered.
    /// Ordering is the Latest-activity list's own: sessions with a known `lastActivity` newest first, then
    /// sessions with none known yet (list order), then terminal windows (window index).
    static func candidates(
        inProject name: String,
        projects: [MantaProject],
        lastActivity: (_ row: SessionListRow) -> Date?
    ) -> [SessionSwitcherCandidate]? {
        guard let project = projects.first(where: { $0.tmuxSession == name }) else { return nil }
        struct Item {
            let offset: Int
            let row: SessionListRow
            let date: Date?
            /// 0 dated, 1 undated, 2 terminal.
            let tier: Int
        }
        var items: [Item] = []
        for (offset, row) in SessionTreeRows.rows(for: project).enumerated() {
            switch row {
            case .window(let window):
                if window.isJobWindow || window.job?.parentWindowIndex != nil { continue }
                if !window.hasChatSession {
                    items.append(Item(offset: offset, row: row, date: nil, tier: 2))
                    continue
                }
            case .virtual(let virtual):
                if virtual.job != nil { continue }
            }
            let date = lastActivity(row)
            items.append(Item(offset: offset, row: row, date: date, tier: date == nil ? 1 : 0))
        }
        items.sort { l, r in
            if l.tier != r.tier { return l.tier < r.tier }
            if let ld = l.date, let rd = r.date, ld != rd { return ld > rd }
            if l.tier == 2, let lw = l.row.asWindow, let rw = r.row.asWindow, lw.index != rw.index { return lw.index < rw.index }
            return l.offset < r.offset
        }
        return items.map { item in
            switch item.row {
            case .window(let window):
                return SessionSwitcherCandidate(
                    key: SessionRouteLogic.windowKey(project: name, windowIndex: window.index),
                    project: name, windowIndex: window.index, name: window.name
                )
            case .virtual(let virtual):
                return SessionSwitcherCandidate(
                    key: "\(name)#v:\(virtual.sessionId)", project: name, windowIndex: -1,
                    name: virtual.displayTitle, virtualSessionId: virtual.sessionId
                )
            }
        }
    }

    /// Candidates to show for `query`. An empty query lists every candidate,
    /// most recently opened first (`recents` front = newest), never-opened ones
    /// after in list order. A typed query keeps only matches, best score first
    /// (ties keep list order).
    static func results(candidates: [SessionSwitcherCandidate], query: String, recents: [String]) -> [SessionSwitcherCandidate] {
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            let rank = Dictionary(recents.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
            return candidates.enumerated().sorted { l, r in
                switch (rank[l.element.key], rank[r.element.key]) {
                case let (a?, b?): return a < b
                case (_?, nil): return true
                case (nil, _?): return false
                case (nil, nil): return l.offset < r.offset
                }
            }.map(\.element)
        }
        let scored = candidates.enumerated().compactMap { offset, c -> (Int, Int, SessionSwitcherCandidate)? in
            let s = score(query: trimmed, session: c.name, workspace: c.project)
            return s > 0 ? (s, offset, c) : nil
        }
        return scored.sorted { l, r in
            if l.0 != r.0 { return l.0 > r.0 }
            return l.1 < r.1
        }.map { $0.2 }
    }

    private static func firstIndex(of needle: [Character], in hay: [Character]) -> Int? {
        guard !needle.isEmpty, needle.count <= hay.count else { return needle.isEmpty ? 0 : nil }
        var start = 0
        while start + needle.count <= hay.count {
            if Array(hay[start..<(start + needle.count)]) == needle { return start }
            start += 1
        }
        return nil
    }
}

enum SessionRecents {
    /// Desktop `recentWindows` is capped at 64.
    static let cap = 64

    /// `key` to the front, de-duplicated, capped.
    static func push(_ key: String, into list: [String]) -> [String] {
        var next = list.filter { $0 != key }
        next.insert(key, at: 0)
        if next.count > cap { next.removeLast(next.count - cap) }
        return next
    }
}
