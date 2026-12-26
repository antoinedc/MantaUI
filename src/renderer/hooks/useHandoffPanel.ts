// ===== useHandoffPanel =====
//
// Everything a chat panel owes the handoff feature, in one hook so ChatPanel only
// wires its results into the tree:
//
//   - the session's handoff info (records / links) and, on a box without
//     `handoff-run-1`, the row read from those records;
//   - §6.4 reconcile: when a REPLACEMENT commits while this panel shows the
//     predecessor (bus event, or on load/reconnect), copy the local prefs and
//     switch the pane;
//   - "Previous sessions" and the read-only previous-session view;
//   - `/handoff` / "Hand off", and the suggestion's own Hand off.
//
// `enabled` is false only for the read-only previous-session view: it shows a
// session the user is only looking at, which must never be switched away from.
// `interactive` is false for a read-only background-job pane: it still follows
// its job to the successor (§6.3), but has no row to act on.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelChoice } from "../chatShared";
import type { HandoffEventPayload, HandoffRecord } from "../../shared/api";
import { resolveSessionOwner, useStore } from "../store";
import { claimSwitch, loadSession, releaseSwitch, subscribeHandoff, successorAliases, useHandoffSession } from "../handoffStore";
import { useBoxCapability } from "./useBoxCapabilities";
import { createHandoff, dismissHandoff, startSuggestedHandoff } from "../handoffActions";
import { copySessionPrefs, reconcileSessionPrefs } from "../handoffCarry";
import {
  buildPreviousEntries,
  creatingRecord,
  earlierPartOf,
  type EarlierPartView,
  eventOfRecord,
  recordRow,
  shouldSwitchPane,
  type HandoffRowState,
  type PreviousSessionEntry,
} from "../handoff";

export interface PreviousView {
  id: string;
  label: string;
  deleted: boolean;
}

export interface HandoffPanel {
  /** The row at the end of the thread, or null. */
  row: HandoffRowState | null;
  /** Sessions this one can't show in its own transcript (branch origin; on an older box also predecessors), newest first. */
  previous: PreviousSessionEntry[];
  /** On a box without the thread read: the part(s) before this session, or null. */
  earlier: EarlierPartView | null;
  /** The previous session being viewed read-only in this pane, or null. */
  previousView: PreviousView | null;
  openPrevious: (id: string) => void;
  closePrevious: () => void;
  /** `/handoff [goal]` and the "Hand off" button. Reports a failure through `setSendError`. */
  create: (trigger: "user" | "button", goal?: string) => Promise<void>;
  /** A suggestion's Hand off: starts it with the text already written. Reports a failure through `setSendError`. */
  startSuggested: (id: string) => Promise<void>;
  /** A message is being sent: a suggestion or a failure on screen goes away with it. */
  messageSent: () => void;
}

export function useHandoffPanel(args: {
  sessionId: string;
  cwd: string;
  enabled: boolean;
  interactive: boolean;
  /** The live model picker choice, so Auto/variant carry exactly as shown. */
  sessionChoice: ModelChoice;
  setSendError: (v: string | null) => void;
  /** The box's own row (`thread:get`), shown on a box with `handoff-run-1`. */
  boxRow: HandoffRowState | null;
}): HandoffPanel {
  const { sessionId, cwd, enabled, interactive, sessionChoice, setSendError, boxRow } = args;
  // With thread support the earlier parts are in this transcript, so they aren't listed as previous sessions.
  const threadCapability = useBoxCapability("handoff-thread-1");
  const inThread = threadCapability === true;
  // The box answered and can't: its earlier parts are read one at a time, as before. (null = not known yet.)
  const noThread = threadCapability === false;
  // Whether the box runs a handoff itself. (null = not known yet: nothing is asked of it that an older box can't do.)
  const runCapability = useBoxCapability("handoff-run-1");

  const entry = useHandoffSession(enabled ? sessionId : null);
  const info = entry?.info ?? null;
  const records = useMemo(() => info?.records ?? ([] as HandoffRecord[]), [info]);

  // Latest values for the long-lived listeners below.
  const choiceRef = useRef(sessionChoice);
  choiceRef.current = sessionChoice;
  const sendErrorRef = useRef(setSendError);
  sendErrorRef.current = setSendError;

  // ----- the row -----
  const olderRow = useMemo(() => (runCapability === false ? recordRow(records, sessionId) : null), [runCapability, records, sessionId]);
  const row = !enabled || !interactive ? null : runCapability === true ? boxRow : olderRow;

  // ----- §6.4 reconcile: a replacement committed while this pane shows the predecessor -----
  const switchToSuccessor = useCallback(
    async (ev: Pick<HandoffEventPayload, "id" | "successorId">) => {
      const successorId = ev.successorId!;
      if (!claimSwitch(ev.id)) return;
      successorAliases.set(successorId, sessionId);
      copySessionPrefs(sessionId, successorId, choiceRef.current);
      try {
        await useStore.getState().refresh();
        if (!resolveSessionOwner(useStore.getState().projects, successorId)) {
          throw new Error("the new session isn't listed yet");
        }
      } catch (e) {
        releaseSwitch(ev.id);
        sendErrorRef.current(
          `This conversation was handed off to a new session, but the switch failed: ${String((e as Error)?.message ?? e)}`,
        );
      }
    },
    [sessionId],
  );

  useEffect(() => {
    if (!enabled) return;
    return subscribeHandoff((ev) => {
      if (ev.how === "clear" && ev.successorId && ev.fromSessionId === sessionId) successorAliases.set(ev.successorId, sessionId);
      if (shouldSwitchPane(sessionId, ev)) void switchToSuccessor(ev);
    });
  }, [enabled, sessionId, switchToSuccessor]);

  // On load / reconnect: the box says this session was replaced but the pane still shows it.
  const replacedBy = info?.links?.replacedBy;
  useEffect(() => {
    if (!enabled || !replacedBy) return;
    const rec = records.find((r) => r.successorId === replacedBy && r.how === "clear" && r.state === "committed");
    const ev = rec
      ? eventOfRecord(rec)
      : ({ id: `link:${sessionId}>${replacedBy}`, fromSessionId: sessionId, successorId: replacedBy, state: "committed", how: "clear" } as const);
    if (shouldSwitchPane(sessionId, ev)) void switchToSuccessor(ev);
  }, [enabled, sessionId, replacedBy, records, switchToSuccessor]);

  // ----- successor chrome -----
  const replaces = info?.links?.replaces;
  const branchedFrom = info?.links?.branchedFrom;
  // Primitives off the creating record, so the effects below re-run when the
  // handoff changes — not on every refetch that hands back an equal record.
  const creating = creatingRecord(records, sessionId);
  const createdAt = creating?.createdAt ?? 0;
  useEffect(() => {
    if (enabled && replaces) reconcileSessionPrefs(replaces, sessionId);
  }, [enabled, replaces, sessionId]);

  const titles = useSessionTitles(cwd, enabled && !!((noThread && replaces) || branchedFrom));

  const [chain, setChain] = useState<Array<{ id: string; kind: "previous" | "branched-from"; at: number }>>([]);
  useEffect(() => {
    let alive = true;
    if (!enabled || (!replaces && !branchedFrom)) {
      setChain([]);
      return;
    }
    void (async () => {
      const hops: Array<{ id: string; kind: "previous" | "branched-from"; at: number }> = [];
      if (branchedFrom) hops.push({ id: branchedFrom, kind: "branched-from", at: createdAt });
      // Walk the replacement chain back, one hop per predecessor's own links. Only where the thread read can't
      // answer: with it, the earlier parts are in the transcript and walking them costs the box a lookup per part.
      let next = noThread ? replaces : undefined;
      let at = createdAt;
      const seen = new Set<string>([sessionId]);
      for (let depth = 0; next && !seen.has(next) && depth < 20; depth++) {
        seen.add(next);
        hops.push({ id: next, kind: "previous", at });
        const pred = await loadSession(next);
        const rec = pred ? creatingRecord(pred.records, next) : null;
        at = rec?.createdAt ?? at;
        next = pred?.links?.replaces;
      }
      if (alive) setChain(hops);
    })();
    return () => {
      alive = false;
    };
  }, [enabled, sessionId, replaces, branchedFrom, createdAt, noThread]);

  const chainTitles = info?.chain?.predecessors;
  const previous = useMemo(() => {
    const t: Record<string, string | undefined> = { ...titles };
    // The box's own lookup covers every predecessor; the directory listing above
    // misses sessions outside its page, which then read "Untitled session".
    for (const p of chainTitles ?? []) if (p.title) t[p.id] ??= p.title;
    for (const r of records) if (r.fromTitle) t[r.fromSessionId] ??= r.fromTitle;
    return buildPreviousEntries(inThread ? chain.filter((h) => h.kind === "branched-from") : chain, t);
  }, [chain, titles, chainTitles, records, inThread]);

  // ----- previous-session view (read-only, same pane) -----
  const [previousView, setPreviousView] = useState<PreviousView | null>(null);
  useEffect(() => setPreviousView(null), [sessionId]);
  const previousRef = useRef(previous);
  previousRef.current = previous;
  const openPrevious = useCallback((id: string) => {
    const e = previousRef.current.find((p) => p.id === id);
    const label = e?.title || "Untitled session";
    // A deleted session keeps its id in the links (§9); opening it says so.
    window.api
      .opencodeMessages(id, { limit: 1 })
      .then(() => setPreviousView({ id, label, deleted: false }))
      .catch(() => setPreviousView({ id, label, deleted: true }));
  }, []);
  const closePrevious = useCallback(() => setPreviousView(null), []);

  const create = useCallback(
    async (trigger: "user" | "button", goal?: string) => {
      try {
        await createHandoff({ sessionId, trigger, goal, start: runCapability === true });
        await loadSession(sessionId);
      } catch (e) {
        sendErrorRef.current(`Couldn't hand off: ${String((e as Error)?.message ?? e)}`);
      }
    },
    [sessionId, runCapability],
  );

  const startSuggested = useCallback(
    async (id: string) => {
      try {
        await startSuggestedHandoff(sessionId, id);
      } catch (e) {
        sendErrorRef.current(`Couldn't hand off: ${String((e as Error)?.message ?? e)}`);
      }
    },
    [sessionId],
  );

  const rowRef = useRef(row);
  rowRef.current = row;
  // Several sends can go before the box says the row is gone: ask once.
  const dismissedRef = useRef<string | null>(null);
  const messageSent = useCallback(() => {
    const r = rowRef.current;
    if ((r?.state !== "suggested" && r?.state !== "failed") || dismissedRef.current === r.id) return;
    dismissedRef.current = r.id;
    // A failure goes without turning later suggestions off (§4).
    void dismissHandoff(sessionId, r.id, r.state === "suggested").catch((e: unknown) => {
      dismissedRef.current = null;
      sendErrorRef.current(`Couldn't remove the handoff suggestion: ${String((e as Error)?.message ?? e)}`);
    });
  }, [sessionId]);

  const earlier = useMemo(() => (noThread ? earlierPartOf(previous, creating) : null), [noThread, previous, creating]);

  return { row, previous, earlier, previousView, openPrevious, closePrevious, create, startSuggested, messageSent };
}

/** Session titles for the "Continued from" notice and the Previous sessions list. */
function useSessionTitles(cwd: string, active: boolean): Record<string, string | undefined> {
  const [titles, setTitles] = useState<Record<string, string | undefined>>({});
  useEffect(() => {
    if (!active) return;
    let alive = true;
    window.api
      .opencodeListSessions(cwd || undefined)
      .then((list) => {
        if (!alive || !Array.isArray(list)) return;
        const t: Record<string, string | undefined> = {};
        for (const s of list) t[s.id] = s.title;
        setTitles(t);
      })
      .catch(() => {
        /* titles are decoration — the list falls back to "Untitled session" */
      });
    return () => {
      alive = false;
    };
  }, [cwd, active]);
  return titles;
}
