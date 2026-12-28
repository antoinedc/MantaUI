// ===== Auto-handoff — client cache + bus subscription =====
//
// One cache of per-session handoff info, shared by every surface that reads it
// (the row on an older box, Previous sessions, the mode control). Kept apart from store.ts: it is
// a feature-local read model over the six `handoff:*` rpc channels, and it must
// be resettable on its own in tests.
//
// The `handoff` bus kind carries no text ("on every change"), so an event only
// tells us WHICH sessions moved; the cache refetches what it holds. The
// subscription is refcounted: the first surface to mount attaches the single
// `window.api.onHandoff` listener (+ the stream `resync` that follows a
// reconnect), the last one to unmount detaches it. Panels mount/unmount per
// session, so no one panel may own the listener.

import { useEffect } from "react";
import { create } from "zustand";
import type { HandoffEventPayload, HandoffRecord, HandoffSessionInfo } from "../shared/api";
import { eventOfRecord } from "./handoff";

export type SessionStatus = "loading" | "ready" | "error";
export interface SessionEntry {
  status: SessionStatus;
  info?: HandoffSessionInfo;
  error?: string;
}

interface HandoffCache {
  sessions: Record<string, SessionEntry>;
}

export const useHandoffStore = create<HandoffCache>(() => ({ sessions: {} }));

export function resetHandoffStore(): void {
  useHandoffStore.setState({ sessions: {} });
  switched.clear();
  successorAliases.clear();
}

/** successor → predecessor, as this client learned it. An older box sends no thread id, so this is what keeps a panel. */
export const successorAliases = new Map<string, string>();

// Record ids whose REPLACEMENT this client already acted on: a commit is
// announced by the bus AND by the initiating client's own start response, and a
// pane must only switch (and carry its composer) once.
const switched = new Set<string>();
/** True the first time `id` is claimed, false after. */
export function claimSwitch(id: string): boolean {
  if (switched.has(id)) return false;
  switched.add(id);
  return true;
}
/** Give the claim back (the switch failed and may be retried). */
export function releaseSwitch(id: string): void {
  switched.delete(id);
}

const errText = (e: unknown) => String((e as Error)?.message ?? e);

// De-dupe concurrent loads of one session.
const inflightSessions = new Map<string, Promise<HandoffSessionInfo | null>>();

const staleSessions = new Set<string>();

export function loadSession(sessionId: string): Promise<HandoffSessionInfo | null> {
  const pending = inflightSessions.get(sessionId);
  if (pending) {
    // The in-flight read may predate whatever prompted this call (e.g. the
    // carried-over context being sent): read again once it lands.
    staleSessions.add(sessionId);
    return pending.then(() => (staleSessions.delete(sessionId) ? loadSession(sessionId) : useHandoffStore.getState().sessions[sessionId]?.info ?? null));
  }
  const prev = useHandoffStore.getState().sessions[sessionId];
  if (!prev) {
    useHandoffStore.setState((s) => ({ sessions: { ...s.sessions, [sessionId]: { status: "loading" } } }));
  }
  const run = (async (): Promise<HandoffSessionInfo | null> => {
    try {
      const res = await window.api.handoffList({ sessionId });
      // A box without the feature (or the demo transport) answers null.
      const info: HandoffSessionInfo = {
        records: Array.isArray(res?.records) ? res.records : [],
        links: res?.links ?? null,
        continuation: res?.continuation ?? null,
        ...(typeof res?.dismissed === "boolean" ? { dismissed: res.dismissed } : {}),
        ...(res?.mode ? { mode: res.mode } : {}),
        ...(typeof res?.modeIsDefault === "boolean" ? { modeIsDefault: res.modeIsDefault } : {}),
        ...(Array.isArray(res?.chain?.predecessors) ? { chain: { predecessors: res.chain.predecessors } } : {}),
      };
      useHandoffStore.setState((s) => ({ sessions: { ...s.sessions, [sessionId]: { status: "ready", info } } }));
      return info;
    } catch (e) {
      const keep = useHandoffStore.getState().sessions[sessionId]?.info;
      useHandoffStore.setState((s) => ({
        sessions: {
          ...s.sessions,
          [sessionId]: { status: "error", error: errText(e), ...(keep ? { info: keep } : {}) },
        },
      }));
      return null;
    } finally {
      inflightSessions.delete(sessionId);
    }
  })();
  inflightSessions.set(sessionId, run);
  return run;
}

/** Overlay fields onto a session's cached info (an optimistic edit, or a write the box just confirmed). */
export function patchSessionInfo(sessionId: string, patch: Partial<HandoffSessionInfo>): void {
  useHandoffStore.setState((s) => {
    const cur = s.sessions[sessionId];
    const info: HandoffSessionInfo = { records: [], links: null, continuation: null, ...cur?.info, ...patch };
    return { sessions: { ...s.sessions, [sessionId]: { status: "ready", info } } };
  });
}

/** Refetch everything this client already holds that the event could have changed. */
function refreshForEvent(ev: HandoffEventPayload): void {
  const { sessions } = useHandoffStore.getState();
  for (const sid of [ev.fromSessionId, ev.successorId]) {
    if (sid && sessions[sid]) void loadSession(sid);
  }
}

function refreshAll(): void {
  for (const sid of Object.keys(useHandoffStore.getState().sessions)) void loadSession(sid);
}

// ---------------------------------------------------------------------------
// Bus
// ---------------------------------------------------------------------------

type EventListener = (ev: HandoffEventPayload) => void;
const listeners = new Set<EventListener>();
let refs = 0;
let detach: (() => void) | null = null;

function attach(): () => void {
  const api = window.api as Partial<typeof window.api>;
  const offs: Array<() => void> = [];
  const keep = (off: unknown) => {
    if (typeof off === "function") offs.push(off as () => void);
  };
  // Pre-pairing preload subset / demo transport: nothing to subscribe to.
  if (api.onHandoff) {
    keep(
      api.onHandoff((ev) => {
        refreshForEvent(ev);
        for (const fn of Array.from(listeners)) {
          try {
            fn(ev);
          } catch (e) {
            console.error("[handoff] listener threw", e);
          }
        }
      }),
    );
  }
  // After a reconnect the socket may have dropped events: reload what we hold.
  if (api.onStreamEvent) {
    keep(
      api.onStreamEvent((ev) => {
        if (ev.sub === "resync") refreshAll();
      }),
    );
  }
  return () => offs.forEach((off) => off());
}

/**
 * Hold the bus open. `onEvent` (optional) hears every handoff event after the
 * cache has started refetching. Returns the release function; the listener is
 * detached when the last holder releases.
 */
export function subscribeHandoff(onEvent?: EventListener): () => void {
  if (onEvent) listeners.add(onEvent);
  if (refs++ === 0) detach = attach();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (onEvent) listeners.delete(onEvent);
    if (--refs === 0) {
      detach?.();
      detach = null;
    }
  };
}

/**
 * The initiating client learned of a commit from its own start response; give
 * the listeners the same event the bus would have (the bus may be late or have
 * dropped it). Each listener de-dupes by record id.
 */
export function announceRecord(record: HandoffRecord): void {
  const ev = eventOfRecord(record);
  refreshForEvent(ev);
  for (const fn of Array.from(listeners)) {
    try {
      fn(ev);
    } catch (e) {
      console.error("[handoff] listener threw", e);
    }
  }
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** One session's handoff info (records, links, continuation); refetched when the box announces a change to it. */
export function useHandoffSession(sessionId: string | null): SessionEntry | null {
  const entry = useHandoffStore((s) => (sessionId ? s.sessions[sessionId] : undefined));
  useEffect(() => {
    if (!sessionId) return;
    const release = subscribeHandoff();
    void loadSession(sessionId);
    return release;
  }, [sessionId]);
  return entry ?? null;
}
