// Everything the chat panel needs to draw topics, in one hook (consolidated work, phase 3), so ChatPanel itself grows by a handful of
// lines: the status buttons above the composer, the selection (focus + reply target), the object the transcript draws topics from, the
// "All topics" header button, the "seen" reports, and the key that leaves a focus.
//
// It is inert — `active` false, nothing drawn — on a box without topics and in any chat that is not the project chat: the chat then
// draws exactly as before.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import type { OpencodeMessage, OpencodePart } from "../../shared/types";
import type { TopicSummary } from "../../shared/topicsWire";
import { nowMs } from "../clock";
import { shownRightPanel, toggleTopicsPanel, useShownRightPanel } from "../explorer/explorerStore";
import { TopicStatusBar } from "./TopicStatusBar";
import { TopicFocusHeader } from "./TopicFocusHeader";
import { cardAnchoredIn, extrasByMessage, focusedJobKeys, focusedMessageIds, foldedResultIds, type TopicExtra } from "./focus";
import { isSupportedMembership, isSupportedThread, selectableTopic, selectionStillValid, showAllTopicsButton, whenLabel, type SupportedMembership } from "./model";
import { reportLeft, setSeenTarget } from "./seenTracker";
import { getTopicsEntry, registerTopicSelect, setTopicFocus, useTopicsEntry, watchTopics } from "./topicsStore";
import type { TopicsTranscript } from "./types";
import { withViewTransition } from "./viewTransition";

export type ProjectTopics = {
  /** This chat is the project chat of a box with topics: the status bar, focus and cards are drawn. */
  active: boolean;
  /** The status bar (three group buttons and the "Replying in" chip) for above the composer; null when there is nothing to show. */
  chips: ReactNode;
  /** The session header's "All topics" button; null unless a topic is not in the status groups (done, older). */
  allTopicsButton: { count: number; open: boolean; onToggle: () => void } | null;
  /** For the transcript; undefined = draw the chat exactly as without topics. */
  transcript: TopicsTranscript | undefined;
  /** The selected topic (picked in the status bar, or the Older topic picked); null = the whole chat. A value, for memos: the ref below is for send time. */
  selectedTopicId: string | null;
  /** While a topic is selected: the job ids / job sessions of ITS work, the only background-job cards shown. null = every card. */
  focusJobKeys: ReadonlySet<string> | null;
  /** The topic the next send belongs to (the selected topic); null = none. Read at send time. */
  replyTopicIdRef: MutableRefObject<string | null>;
  /** A message was sent from this panel with a topic selected: it is in that topic at once (before the box's list shows it). */
  noteSent: (messageId: string, topicId: string) => void;
  /** Esc in the transcript region or on the status bar leaves the focus. */
  onKeyDown: (e: ReactKeyboardEvent) => void;
};

/** The id of the message at the top of the transcript's viewport (what a focus leaves behind), from the rows' `data-message-id`. */
export function topVisibleMessageId(scroller: HTMLElement | null): string | null {
  if (!scroller) return null;
  const top = scroller.getBoundingClientRect().top;
  for (const el of scroller.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (el.getBoundingClientRect().bottom > top + 1) return el.getAttribute("data-message-id");
  }
  return null;
}

type Args = {
  sessionId: string;
  isActive: boolean;
  /** What the transcript draws (all loaded messages). */
  messages: OpencodeMessage[] | null;
  /** Off for surfaces that are never a project chat (a routine run, an agent's own conversation). */
  enabled: boolean;
  scrollerElRef: MutableRefObject<HTMLElement | null>;
  followingRef: MutableRefObject<boolean>;
  scrollToMessage: (messageId: string, behavior?: "smooth" | "auto") => string | null;
  scrollToTail: () => void;
  /** Open the read-only view of an older conversation; resolves with a sentence when it could not be opened. */
  openSource: (source: NonNullable<TopicSummary["source"]>) => Promise<string | null>;
};

const NO_EXTRAS: ReadonlyMap<string, ReadonlyArray<TopicExtra>> = new Map();
const NO_IDS: ReadonlySet<string> = new Set();
const NO_PARTS: ReadonlyMap<string, OpencodePart> = new Map();

export function useProjectTopics({ sessionId, isActive, messages, enabled, scrollerElRef, followingRef, scrollToMessage, scrollToTail, openSource }: Args): ProjectTopics {
  useEffect(() => (enabled ? watchTopics(sessionId) : undefined), [enabled, sessionId]);
  const entry = useTopicsEntry(enabled ? sessionId : null);
  const rightPanel = useShownRightPanel(sessionId);

  const thread = isSupportedThread(entry.thread) ? entry.thread : null;
  const baseMembership = isSupportedMembership(entry.membership) ? entry.membership : null;
  const active = enabled && thread != null && thread.isProjectChat && baseMembership != null;

  // messages sent from here with a topic selected, until the box's membership names them
  const [sentHere, setSentHere] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => setSentHere(new Map()), [sessionId]);
  const noteSent = useCallback((messageId: string, topicId: string) => setSentHere((prev) => new Map(prev).set(messageId, topicId)), []);
  // once the box has an explicit row for a message sent from here, the box decides: forget it (a later move must show)
  useEffect(() => {
    if (!baseMembership) return;
    setSentHere((prev) => {
      let next: Map<string, string> | null = null;
      for (const id of prev.keys()) {
        if (baseMembership.messages[id] != null) (next ??= new Map(prev)).delete(id);
      }
      return next ?? prev;
    });
  }, [baseMembership]);
  const membership = useMemo<SupportedMembership | null>(() => {
    if (!baseMembership) return null;
    if (sentHere.size === 0) return baseMembership;
    const extra: Record<string, string> = {};
    for (const [id, topicId] of sentHere) if (baseMembership.messages[id] == null) extra[id] = topicId;
    return Object.keys(extra).length === 0 ? baseMembership : { ...baseMembership, messages: { ...baseMembership.messages, ...extra } };
  }, [baseMembership, sentHere]);

  const selectedId = active && thread && selectionStillValid(thread, entry.focus, entry.older) ? entry.focus : null;
  const replyTopicIdRef = useRef<string | null>(null);
  replyTopicIdRef.current = selectedId;
  const selectedTopic = selectedId && thread ? selectableTopic(thread, entry.older, selectedId) : null;

  // ---- selecting: a view transition, and the scroll position the focus leaves behind comes back
  const savedRef = useRef<{ messageId: string | null; following: boolean } | null>(null);
  const select = useCallback(
    (id: string | null) => {
      const prev = getTopicsEntry(sessionId).focus;
      if (prev === id) return;
      if (prev == null) savedRef.current = { messageId: topVisibleMessageId(scrollerElRef.current), following: followingRef.current };
      const leaving = id == null;
      withViewTransition(
        () => setTopicFocus(sessionId, id),
        () => {
          // the list has been rebuilt: wait for Virtuoso to measure it, then land where the founder was (or at the tail of the focus)
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const saved = savedRef.current;
              if (!leaving || !saved || saved.following || !saved.messageId) scrollToTail();
              else scrollToMessage(saved.messageId, "auto");
              if (leaving) savedRef.current = null;
            }),
          );
        },
      );
    },
    [sessionId, scrollerElRef, followingRef, scrollToTail, scrollToMessage],
  );

  // the All topics panel (a sibling of the chat) selects through this same function
  useEffect(() => (enabled ? registerTopicSelect(sessionId, select) : undefined), [enabled, sessionId, select]);

  // ---- the transcript's inputs
  const loadedIds = useMemo(() => new Set((messages ?? []).map((m) => m.info.id)), [messages]);
  const resultParts = useMemo(() => {
    if (!active || !messages) return NO_PARTS;
    const out = new Map<string, OpencodePart>();
    for (const m of messages) for (const p of m.parts) if (p.type === "background-result") out.set(m.info.id, p);
    return out;
  }, [active, messages]);

  const focusIds = useMemo(
    () => (active && selectedId && membership && messages ? focusedMessageIds(selectedId, messages, membership, selectedTopic, new Set([...sentHere].filter(([id, t]) => t === selectedId && baseMembership?.messages[id] == null).map(([id]) => id))) : null),
    [active, selectedId, membership, baseMembership, messages, selectedTopic, sentHere],
  );
  const focusJobKeys = useMemo(
    () => (active && selectedId && membership ? focusedJobKeys(selectedId, membership, selectedTopic) : null),
    [active, selectedId, membership, selectedTopic],
  );
  const hiddenIds = useMemo(() => (active && !selectedId && thread && membership ? foldedResultIds(thread, membership, loadedIds) : NO_IDS), [active, selectedId, thread, membership, loadedIds]);
  const extras = useMemo(() => {
    if (!active || !thread || !membership) return NO_EXTRAS;
    const all = extrasByMessage(thread, membership);
    if (!selectedId) return all;
    // while one topic is focused: its card and its "became a topic" line only
    const kept = new Map<string, TopicExtra[]>();
    for (const [id, list] of all) {
      const mine = list.filter((x) => x.kind !== "suggestion" && x.topicId === selectedId);
      if (mine.length > 0) kept.set(id, mine);
    }
    return kept;
  }, [active, thread, membership, selectedId]);

  const since = useMemo(() => {
    const s = thread?.sinceYouWereHere;
    if (!active || selectedId || !s?.firstMessageId || !loadedIds.has(s.firstMessageId)) return null;
    return { messageId: s.firstMessageId, label: `Since you were here · ${whenLabel(s.at, nowMs())}`, at: s.at };
  }, [active, selectedId, thread, loadedIds]);

  const header = useMemo(() => {
    if (!active || !selectedTopic || !membership) return null;
    return (
      <TopicFocusHeader
        topic={selectedTopic}
        cardHere={!cardAnchoredIn(selectedTopic.id, membership, focusIds ?? NO_IDS)}
        resultParts={resultParts}
        onLeave={() => select(null)}
        onOpenSource={openSource}
      />
    );
  }, [active, selectedTopic, membership, focusIds, resultParts, select, openSource]);

  const canMove = enabled && thread != null && baseMembership != null && (thread.isProjectChat || baseMembership.sessionTopic != null);

  // an empty project chat (nothing said yet, no topic selected): the first-use page instead of the Welcome line
  const projectName = thread?.project.name ?? null;
  const emptyChat = messages != null && messages.length === 0;
  const firstUse = useMemo(() => (active && !selectedId && projectName != null && emptyChat ? { projectName } : null), [active, selectedId, projectName, emptyChat]);

  const transcript = useMemo<TopicsTranscript | undefined>(() => {
    if (!active && !canMove) return undefined;
    return {
      sessionId,
      focusIds,
      hiddenIds,
      extras,
      resultParts,
      embedResults: !selectedId,
      canMove,
      since: since ? { messageId: since.messageId, label: since.label } : null,
      scrollToSinceToken: since ? `${sessionId}:${since.messageId}:${since.at}` : null,
      firstUse,
      header,
    };
  }, [active, canMove, sessionId, focusIds, hiddenIds, extras, resultParts, selectedId, since, firstUse, header]);

  const chips = useMemo(
    () => (active && thread ? <TopicStatusBar thread={thread} older={entry.older} selectedId={selectedId} onSelect={select} /> : null),
    [active, thread, entry.older, selectedId, select],
  );

  const allTopicsButton = useMemo(
    () => (active && thread && (showAllTopicsButton(thread) || rightPanel === "topics") ? { count: thread.topics.length + thread.olderCount, open: rightPanel === "topics", onToggle: () => toggleTopicsPanel(sessionId) } : null),
    [active, thread, rightPanel, sessionId],
  );

  // ---- seen: the project chat stops being the visible pane (or the window loses focus) → the box learns what was shown up to
  const newestAtRef = useRef(0);
  newestAtRef.current = (messages ?? []).reduce((max, m) => (m.info.optimistic ? max : Math.max(max, m.info.time?.created ?? 0)), 0);
  useEffect(() => {
    if (!active || !isActive) return;
    const target = { sessionId, newestAt: () => newestAtRef.current };
    setSeenTarget(target);
    const leave = () => void reportLeft(target);
    window.addEventListener("blur", leave);
    return () => {
      window.removeEventListener("blur", leave);
      setSeenTarget(null);
      leave();
    };
  }, [active, isActive, sessionId]);

  // an open "All topics" panel of a chat that stopped being a project chat (the box lost it) closes with it
  useEffect(() => {
    if (enabled && entry.thread && !thread && shownRightPanel(sessionId) === "topics") toggleTopicsPanel(sessionId);
  }, [enabled, entry.thread, thread, sessionId]);

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !getTopicsEntry(sessionId).focus) return;
      // a menu / popover / dialog owns its own Esc
      if ((e.target as HTMLElement | null)?.closest?.("[popover]:popover-open, dialog[open], [role='dialog']")) return;
      e.preventDefault();
      select(null);
    },
    [sessionId, select],
  );

  return { active, chips, allTopicsButton, transcript, selectedTopicId: selectedId, focusJobKeys, replyTopicIdRef, noteSent, onKeyDown };
}
