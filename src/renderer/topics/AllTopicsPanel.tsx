// "All topics" (consolidated work, phase 3; mockup-r4 `.panel`): the project chat's topics in the right slot, closed by default. Sections:
// Waiting on you, In progress (open topics included, rules §1), Done, and Older (loaded from the box only when that fold is opened).
// A row is one press: it focuses that topic in the chat (and, on a narrow window, closes the panel so the chat is visible). There is
// no filter, sort, pin or "mark done" here — the panel only shows and jumps. The header button that opens it lives in the session
// header and exists only when there is a Done or Older topic (model.showAllTopicsButton); every active topic is in one of the status groups above the composer.
//
// The panel shares the right slot with the Explorer, Artifacts and task panel: `setRightPanel` is the only writer, so opening one
// closes the other.

import { X } from "lucide-react";
import type { TopicSummary } from "../../shared/topicsWire";
import { IconButton } from "../IconButton";
import { setRightPanel } from "../explorer/explorerStore";
import { nowMs } from "../clock";
import { TopicDot } from "./TopicDot";
import { loadOlder, selectTopic, useTopicsEntry } from "./topicsStore";
import { isSupportedThread, outcomeMeta, topicSections, waitingWords, whenLabel, workStateWords } from "./model";
import "./topics.css";

export const TOPICS_PANEL_WIDTH_PX = 320;
/** Below this window width the chat has no room beside the panel: choosing a topic closes it. */
export const TOPICS_NARROW_PX = 1100;

function rowSub(t: TopicSummary, now: number): string {
  if (t.status === "waiting") return `Waiting on you · ${waitingWords(t.waiting)}`;
  if (t.status === "done") return `${outcomeMeta(t)}${t.doneAt != null ? ` · ${whenLabel(t.doneAt, now)}` : ""}`;
  const running = t.work.find((w) => w.state === "running" || w.state === "paused");
  if (running) return [running.agent, workStateWords(running, now)].filter(Boolean).join(" · ");
  return t.status === "open" ? `Open · nothing running · ${whenLabel(t.updatedAt, now)}` : "In progress";
}

function Row({ topic, current, now, onPick }: { topic: TopicSummary; current: boolean; now: number; onPick: () => void }) {
  return (
    <button type="button" className="prow" data-testid="all-topics-row" data-topic-id={topic.id} aria-current={current ? "true" : undefined} onClick={onPick}>
      <TopicDot status={topic.status} />
      <span className="t">
        {topic.title}
        <span className="s">{rowSub(topic, now)}</span>
      </span>
    </button>
  );
}

export function AllTopicsPanel({ sessionId }: { sessionId: string }): JSX.Element | null {
  const entry = useTopicsEntry(sessionId);
  const thread = isSupportedThread(entry.thread) ? entry.thread : null;
  if (!thread) return null;
  const sections = topicSections(thread);
  const now = nowMs();
  const pick = (t: TopicSummary) => {
    selectTopic(sessionId, t.id);
    if (typeof window !== "undefined" && window.innerWidth < TOPICS_NARROW_PX) setRightPanel(sessionId, "none");
  };
  const group = (id: string, label: string, list: TopicSummary[]) =>
    list.length === 0 ? null : (
      <section aria-labelledby={`all-topics-${id}`} data-testid={`all-topics-${id}`}>
        <h3 id={`all-topics-${id}`} className="pg">
          {label} <span className="n">{list.length}</span>
        </h3>
        {list.map((t) => (
          <Row key={t.id} topic={t} current={entry.focus === t.id} now={now} onPick={() => pick(t)} />
        ))}
      </section>
    );
  return (
    <aside
      aria-label="All topics"
      data-testid="all-topics-panel"
      className="manta-topics-panel flex shrink-0 flex-col border-l border-border bg-bg min-w-0"
      style={{ width: TOPICS_PANEL_WIDTH_PX }}
    >
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border pl-4 pr-2">
        <h2 className="m-0 text-label font-semibold text-text">All topics</h2>
        <div className="pr-[var(--titlebar-inset-right)]">
          <IconButton label="Close" icon={<X />} onClick={() => setRightPanel(sessionId, "none")} />
        </div>
      </div>
      <div className="overflow-y-auto px-4 pb-6 pt-2">
        {group("waiting", "Waiting on you", sections.waiting)}
        {group("progress", "In progress", sections.inProgress)}
        {group("done", "Done", sections.done)}
        {thread.olderCount > 0 && (
          <details
            className="mt-4 border-t border-border-subtle pt-3"
            data-testid="all-topics-older"
            onToggle={(e) => {
              if (e.currentTarget.open && entry.older === null && entry.olderState !== "loading") void loadOlder(sessionId);
            }}
          >
            <summary className="cursor-pointer text-meta text-text-faint hover:text-text">Older · {thread.olderCount}</summary>
            {entry.olderState === "loading" && <p className="m-0 mt-2 text-meta text-text-faint">Loading…</p>}
            {entry.olderState === "error" && (
              <p role="alert" className="m-0 mt-2 text-meta text-danger">
                Couldn't load the older topics.
              </p>
            )}
            {entry.older?.map((t) => (
              <Row key={t.id} topic={t} current={entry.focus === t.id} now={now} onPick={() => pick(t)} />
            ))}
          </details>
        )}
      </div>
    </aside>
  );
}
