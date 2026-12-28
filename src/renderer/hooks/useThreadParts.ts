// ===== useThreadParts =====
//
// The earlier parts of the conversation this panel shows (docs/superpowers/specs/2026-12-25-handoff-one-conversation.md
// §2, §3). useTranscriptState keeps owning the LIVE part; this hook holds what is above it. A panel belongs to the
// conversation, so when a handoff moves it to a new session the list that was live becomes an earlier part here.
//
// The box says which sessions form the conversation (`thread:get`); each part is read with the ordinary transcript
// read. Earlier parts are read once, then left alone, except when a late tool or subagent result arrives for one. A box
// without `handoff-thread-1` is never asked and keeps only its live part.

import { useCallback, useEffect, useRef, useState } from "react";
import type { OpencodeMessage, StreamEnvelope } from "../../shared/types";
import type { HandoffRowState } from "../handoff";
import { isOptimisticUserId } from "../chatUtils";
import { subscribeHandoff } from "../handoffStore";
import { opencodeMessagesTracked } from "../runEpoch";
import { isGoneSessionError, type ThreadPart } from "../threadParts";
import { useBoxCapability } from "./useBoxCapabilities";
import { TRANSCRIPT_TAIL_LIMIT, type TranscriptState } from "./useTranscriptState";

export const LOAD_EARLIER_FAILED = "Couldn't load earlier messages.";

export type ThreadHistory = {
  /** The loaded earlier parts, oldest first. The same array until one of them changes. */
  earlier: ThreadPart[];
  /** The box says where parts begin, so a line is drawn between them (an older box keeps a part only for a moment). */
  marked: boolean;
  /** There is something above what is shown: the rest of a part, or a part before it. */
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  /** One press of "Load earlier messages": one read. */
  onLoad: () => void;
};

export type ThreadParts = ThreadHistory & {
  /** The sessions before the live one, oldest first, loaded or not. */
  ids: string[];
  /** What the handoff of this conversation is doing, as the box last said (a box with `handoff-run-1` shows it). */
  handoff: HandoffRowState | null;
  /** Read, one part at a time, until `messageId` is loaded. false: it isn't in the conversation, or a read failed. */
  loadUntil: (messageId: string) => Promise<boolean>;
};

type State = {
  sid: string;
  /** Earlier sessions, oldest first. */
  ids: string[];
  loaded: Record<string, ThreadPart>;
  /** An older box: the previous list is shown only until the new session's own has something. */
  untilLive: boolean;
};

/** The loaded parts that reach the live one without a hole, oldest first. */
function shownParts(state: State): ThreadPart[] {
  const out: ThreadPart[] = [];
  for (let i = state.ids.length - 1; i >= 0; i--) {
    const part = state.loaded[state.ids[i]];
    if (!part) break;
    out.unshift(part);
  }
  return out;
}

const same = (a: ThreadPart[], b: ThreadPart[]) => a.length === b.length && a.every((p, i) => p === b[i]);

type Step = "ok" | "none" | "failed";

export function useThreadParts(params: {
  sessionId: string;
  /** false for a pane that only reads one session (the previous-session view, a routine run). */
  enabled: boolean;
  transcript: Pick<
    TranscriptState,
    "messages" | "stored" | "setMessages" | "loadedAllRef" | "keepHeadRef" | "isStale" | "scheduleRefetch"
  >;
}): ThreadParts {
  const { sessionId, enabled, transcript } = params;
  const { messages, stored, setMessages, loadedAllRef, keepHeadRef, isStale, scheduleRefetch } = transcript;
  const capability = useBoxCapability("handoff-thread-1");

  const [state, setState] = useState<State>({ sid: sessionId, ids: [], loaded: {}, untilLive: false });
  const stateRef = useRef(state);
  stateRef.current = state;
  const update = useCallback((fn: (s: State) => State) => {
    stateRef.current = fn(stateRef.current);
    setState(stateRef.current);
  }, []);
  const staleLeft = useRef<string | null>(null);

  // The session changed under this panel: the conversation continued. Adjusted during render, so there is no frame
  // in which the messages that were on screen are gone.
  if (state.sid !== sessionId) {
    const old = state.sid;
    const list = stored.sid === old ? stored.messages : null;
    const loaded = { ...state.loaded };
    const older = shownParts(state).length > 0;
    if (enabled && list) {
      loaded[old] = {
        sessionId: old,
        messages: list,
        // (an older box reads no earlier part, so there is nothing to complete)
        complete: capability === false || loadedAllRef.current || older || list.length < TRANSCRIPT_TAIL_LIMIT,
      };
      staleLeft.current = isStale() || list.some((m) => isOptimisticUserId(m.info.id)) ? old : null;
    }
    delete loaded[sessionId];
    update(() => ({
      sid: sessionId,
      ids: enabled ? [...state.ids.filter((id) => id !== sessionId && id !== old), old] : [],
      loaded,
      untilLive: capability === false,
    }));
  }
  // An older box keeps only the live part: what was on screen goes once the new session has something to show.
  if (state.untilLive && state.sid === sessionId && messages && messages.length > 0) {
    update((s) => ({ ...s, ids: [], loaded: {}, untilLive: false }));
  }

  const shownRef = useRef<ThreadPart[]>([]);
  const nextShown = shownParts(state);
  if (!same(shownRef.current, nextShown)) shownRef.current = nextShown;
  const earlier = shownRef.current;
  keepHeadRef.current = earlier.length > 0;

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const sidRef = useRef(sessionId);
  sidRef.current = sessionId;

  // A new live part that is already longer than one tail (a reconnect that missed the switch) would leave a gap under
  // the earlier ones: read it whole.
  const checkedGap = useRef<string | null>(null);
  useEffect(() => {
    if (earlier.length === 0 || messages == null || checkedGap.current === sessionId) return;
    checkedGap.current = sessionId;
    if (!loadedAllRef.current && messages.length >= TRANSCRIPT_TAIL_LIMIT) {
      loadedAllRef.current = true;
      scheduleRefetch();
    }
  }, [earlier, messages, sessionId, loadedAllRef, scheduleRefetch]);

  // ----- which sessions form the conversation -----
  const [threadFailed, setThreadFailed] = useState(false);
  // Kept through a session change: the panel is the same conversation, and the new session's read replaces it.
  const [handoff, setHandoff] = useState<HandoffRowState | null>(null);
  const readSeq = useRef(0);
  const readThread = useCallback(async (): Promise<Step> => {
    if (!enabled || capability !== true) return "none";
    const seq = ++readSeq.current;
    try {
      const thread = await window.api.threadGet(sessionId);
      // An answer a later read has overtaken would undo it.
      if (sidRef.current !== sessionId || seq !== readSeq.current) return "none";
      setHandoff(thread.handoff ?? null);
      const at = thread.parts.findIndex((p) => p.sessionId === sessionId);
      const before = thread.parts.slice(0, Math.max(0, at)).map((p) => p.sessionId);
      update((s) => {
        // Sessions known here that the answer leaves out: above its first one they are older (a long list is cut at
        // the top), otherwise newer than the answer.
        const first = s.ids.findIndex((id) => before.includes(id));
        const left = (ids: string[]) => ids.filter((id) => id !== sessionId && !before.includes(id));
        const at = Math.max(0, first);
        return { ...s, ids: [...left(s.ids.slice(0, at)), ...before, ...left(s.ids.slice(at))] };
      });
      setThreadFailed(false);
      return "ok";
    } catch (e) {
      console.warn("[thread] couldn't read the conversation's parts:", e);
      if (sidRef.current === sessionId && seq === readSeq.current) {
        setThreadFailed(true);
        // A pause nobody can confirm must not stay: the row remains, the composer comes back.
        setHandoff((h) => (h?.paused ? { ...h, paused: false } : h));
      }
      return "failed";
    }
  }, [enabled, capability, sessionId, update]);

  useEffect(() => {
    if (!enabled || capability !== true) return;
    void readThread();
    const offHandoff = subscribeHandoff((ev) => {
      if (ev.fromSessionId === sessionId || ev.successorId === sessionId) void readThread();
    });
    const offStream = window.api.onStreamEvent?.((ev) => {
      if (ev.sub === "resync") void readThread();
    });
    return () => {
      offHandoff();
      offStream?.();
    };
  }, [enabled, capability, sessionId, readThread]);

  // ----- reading a part -----
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [sessionId]);

  const readPart = useCallback(
    async (id: string, limit: number | undefined): Promise<Step> => {
      let part: ThreadPart;
      try {
        const list = await opencodeMessagesTracked(id, limit ? { limit, view: true } : { view: true });
        part = { sessionId: id, messages: list, complete: !limit || list.length < limit };
      } catch (e) {
        if (!isGoneSessionError(e)) {
          console.warn("[thread] couldn't read an earlier part:", e);
          return "failed";
        }
        part = { sessionId: id, messages: [], complete: true, gone: true };
      }
      update((s) => (s.ids.includes(id) ? { ...s, loaded: { ...s.loaded, [id]: part } } : s));
      return "ok";
    },
    [update],
  );

  const running = useRef<Promise<Step> | null>(null);
  const exclusively = useCallback((read: () => Promise<Step>): Promise<Step> => {
    if (running.current) return running.current;
    setLoading(true);
    setError(null);
    const run = read()
      .then((r) => {
        if (r === "failed") setError(LOAD_EARLIER_FAILED);
        return r;
      })
      .finally(() => {
        running.current = null;
        setLoading(false);
      });
    running.current = run;
    return run;
  }, []);

  const liveComplete = () =>
    loadedAllRef.current ||
    shownParts(stateRef.current).length > 0 ||
    (messagesRef.current?.length ?? 0) < TRANSCRIPT_TAIL_LIMIT;

  /** One read: the rest of the live part, else of the oldest part shown, else the part before it. */
  const step = useCallback(
    (): Promise<Step> =>
      exclusively(async () => {
        if (threadFailed) return readThread();
        if (!liveComplete()) {
          try {
            const all = await opencodeMessagesTracked(sessionId, { view: true });
            loadedAllRef.current = true;
            messagesRef.current = all;
            setMessages(all);
            return "ok";
          } catch (e) {
            console.warn("[thread] couldn't load earlier messages:", e);
            return "failed";
          }
        }
        const s = stateRef.current;
        const oldest = shownParts(s)[0];
        if (oldest && !oldest.complete) return readPart(oldest.sessionId, undefined);
        const before = s.ids[(oldest ? s.ids.indexOf(oldest.sessionId) : s.ids.length) - 1];
        return before ? readPart(before, TRANSCRIPT_TAIL_LIMIT) : "none";
      }),
    [exclusively, threadFailed, readThread, readPart, sessionId, setMessages, loadedAllRef],
  );
  const stepRef = useRef(step);
  stepRef.current = step;

  // Opening a conversation whose live part is short also shows the end of the part before it. Never more than one.
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current || capability !== true || messages == null || state.ids.length === 0) return;
    openedRef.current = true;
    if (earlier.length > 0 || messages.length >= TRANSCRIPT_TAIL_LIMIT) return;
    void exclusively(() => readPart(state.ids[state.ids.length - 1], TRANSCRIPT_TAIL_LIMIT));
  }, [capability, messages, state.ids, earlier, exclusively, readPart]);

  // ----- an earlier part that changed -----
  // The list left behind by a switch may have been behind (hidden panel, pending refetch): read it once more.
  useEffect(() => {
    const id = staleLeft.current;
    if (!id) return;
    staleLeft.current = null;
    const part = stateRef.current.loaded[id];
    if (part) void readPart(id, part.complete ? undefined : TRANSCRIPT_TAIL_LIMIT);
  }, [sessionId, readPart]);

  // A late tool or subagent result for a shown part: read that part again, once per burst.
  useEffect(() => {
    if (!enabled) return;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const off = window.api.onStreamEvent?.((ev: StreamEnvelope) => {
      if (ev.sub !== "messageChanged" && ev.sub !== "transcriptStale") return;
      const id = ev.sessionId;
      if (!stateRef.current.loaded[id] || stateRef.current.loaded[id].gone) return;
      clearTimeout(timers.get(id));
      timers.set(
        id,
        setTimeout(() => {
          const part = stateRef.current.loaded[id];
          if (part) void readPart(id, part.complete ? undefined : TRANSCRIPT_TAIL_LIMIT);
        }, 300),
      );
    });
    return () => {
      off?.();
      for (const t of timers.values()) clearTimeout(t);
    };
  }, [enabled, readPart]);

  const loadUntil = useCallback(async (messageId: string): Promise<boolean> => {
    const has = () =>
      !!messagesRef.current?.some((m: OpencodeMessage) => m.info.id === messageId) ||
      Object.values(stateRef.current.loaded).some((p) => p.messages.some((m) => m.info.id === messageId));
    // The parts may not have been read yet (a jump that opened this panel).
    if (!has() && stateRef.current.ids.length === 0) await readThread();
    while (!has()) {
      if ((await stepRef.current()) !== "ok") return false;
      // Let the read's state reach `stepRef` / the refs before the next one.
      await new Promise((r) => setTimeout(r, 0));
    }
    return true;
  }, [readThread]);

  const onLoad = useCallback(() => void stepRef.current(), []);

  const oldest = earlier[0];
  const hasMore =
    threadFailed ||
    (!loadedAllRef.current && earlier.length === 0 && (messages?.length ?? 0) >= TRANSCRIPT_TAIL_LIMIT) ||
    (oldest ? !oldest.complete || state.ids.indexOf(oldest.sessionId) > 0 : state.ids.length > 0 && !state.untilLive);

  return {
    earlier,
    marked: capability === true,
    hasMore,
    loading,
    error: error ?? (threadFailed ? LOAD_EARLIER_FAILED : null),
    onLoad,
    ids: state.ids,
    handoff: enabled ? handoff : null,
    loadUntil,
  };
}
