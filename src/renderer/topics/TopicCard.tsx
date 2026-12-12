// The topic card under the reply that started a topic (consolidated work, phase 3; mockup-r4 `.card`). Title, status dot, who is
// working or what it waits on, "Started from …", and a folded "Agent work · N" (a native <details>, closed) listing the topic's work:
// title, agent, state, model and Open (the same open the sidebar's Agent work line performs). In the whole chat, an ended piece of
// work whose result was posted into the chat carries that result card folded inside — the result message itself is not also drawn as
// a standalone row (see foldedResultIds).
//
// Everything is read from the store by topic id; the card draws no control but the ones on the approved list: the Agent work fold,
// its rows' Open, and the result fold.

import { memo, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { OpencodePart } from "../../shared/types";
import type { TopicSummary, TopicWork } from "../../shared/topicsWire";
import { AgentBadge } from "../AgentBadge";
import { BackgroundResultCard } from "../BackgroundCards";
import { SessionDot } from "../SessionRow";
import { isBackgroundResultPart, type BackgroundResultPart } from "../backgroundRun";
import { AGE_TICK_MS, nowMs, useClockTick } from "../clock";
import { useTaskModelLabel } from "../taskModel";
import { TopicDot } from "./TopicDot";
import { useTopicById } from "./topicsStore";
import { openWorkSession } from "./openWork";
import { outcomeMeta, workStateWords, workingAgents, whenLabel } from "./model";
import "./topics.css";

const WORK_DOT = { running: "run", paused: "default", queued: "default", done: "ok", failed: "idle", stopped: "default" } as const;

function WorkRow({ work, result, waiting }: { work: TopicWork; result: OpencodePart | null; waiting: boolean }) {
  useClockTick(work.state === "running" ? AGE_TICK_MS : 60 * AGE_TICK_MS);
  const model = useTaskModelLabel(work.model);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const meta = [work.agent, workStateWords(work, nowMs()), model].filter((x): x is string => !!x);
  const sessionId = work.sessionId;
  return (
    <li data-testid="topic-work-row" data-key={work.key} data-waiting={waiting ? "true" : undefined} className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {/* the row the topic's "Waiting on you" line names carries the topic's own red dot */}
        <SessionDot status={waiting ? "att" : WORK_DOT[work.state]} title={waiting ? "Waiting on you" : workStateWords(work, nowMs())} />
        <span className="min-w-0 flex-1 truncate font-medium text-text" title={work.title}>
          {work.title}
        </span>
        {sessionId && (
          <button
            type="button"
            disabled={opening}
            className="manta-minibtn"
            title={`Open ${work.title}`}
            onClick={async () => {
              setOpening(true);
              setError(null);
              const r = await openWorkSession(sessionId);
              setOpening(false);
              if (!r.ok) setError(r.error);
            }}
          >
            {opening ? "Opening…" : "Open"}
          </button>
        )}
      </div>
      {meta.length > 0 && (
        <div data-testid="topic-work-meta" className="pl-[15px] text-meta text-text-faint">
          {meta.join(" · ")}
        </div>
      )}
      {error && (
        <div role="alert" className="pl-[15px] text-meta text-danger">
          {error}
        </div>
      )}
      {result && isBackgroundResultPart(result) && (
        <details className="pl-[15px]" data-testid="topic-work-result">
          <summary className="cursor-pointer text-meta text-text-faint hover:text-text">Result</summary>
          <div className="mt-1">
            <BackgroundResultCard part={result as BackgroundResultPart} />
          </div>
        </details>
      )}
    </li>
  );
}

/** The line under the title: who is working, what it waits on, or how it ended. */
function StatusLine({ topic, now }: { topic: TopicSummary; now: number }) {
  const agents = workingAgents(topic);
  if (topic.status === "waiting") {
    return (
      <div className="cline" data-testid="topic-card-line">
        <span>Waiting on you{topic.waiting?.text ? ` · ${topic.waiting.text}` : ""}</span>
      </div>
    );
  }
  if (topic.status === "inProgress" && agents.length > 0) {
    return (
      <div className="cline" data-testid="topic-card-line">
        <AgentBadge agent={{ name: agents[0], slug: agents[0], color: null }} size="sm" />
        <span>
          <span className="who">{agents.join(", ")}</span> · working on it
        </span>
      </div>
    );
  }
  if (topic.status === "inProgress") {
    return (
      <div className="cline" data-testid="topic-card-line">
        <span>In progress</span>
      </div>
    );
  }
  if (topic.status === "open") {
    return (
      <div className="cline" data-testid="topic-card-line">
        <span>Talking it through with you · nothing running</span>
      </div>
    );
  }
  return (
    <div className="cline text-text-faint" data-testid="topic-card-line">
      <span>
        {topic.doneKind === "quiet" ? "Closed" : topic.doneKind === "stopped" ? "Stopped" : "Done"}
        {topic.doneAt != null ? ` ${whenLabel(topic.doneAt, now)}` : ""}
      </span>
    </div>
  );
}

export const TopicCard = memo(function TopicCard({
  topicId,
  resultParts,
  embedResults,
}: {
  topicId: string;
  /** The background-result parts of the chat, by the message that carries them. */
  resultParts: ReadonlyMap<string, OpencodePart>;
  /** Draw each ended piece of work's result card inside (whole chat); false while one topic is focused (the result is a row there). */
  embedResults: boolean;
}) {
  const hit = useTopicById(topicId);
  if (!hit) return null;
  const { topic } = hit;
  const now = nowMs();
  return (
    <div className="manta-topic-card" data-testid="topic-card" data-topic-id={topic.id} data-status={topic.status}>
      <div className="ctop">
        <TopicDot status={topic.status} />
        <span className="ctitle" title={topic.title}>
          {topic.title}
        </span>
        {topic.status === "done" && <span className="whitespace-nowrap text-meta text-text-faint">{outcomeMeta(topic)}</span>}
      </div>
      <StatusLine topic={topic} now={now} />
      {topic.startedFrom && (
        <div className="manta-topic-note mt-1 pl-[15px]" data-testid="topic-started-from">
          <span>
            Started from <b>{topic.startedFrom}</b>
          </span>
        </div>
      )}
      {topic.work.length > 0 && (
        <details className="manta-topic-work mt-1 pl-[15px]" data-testid="topic-work">
          <summary data-testid="topic-work-summary">
            <ChevronRight size={11} aria-hidden="true" />
            <span>Agent work · {topic.work.length}</span>
          </summary>
          <ul className="m-0 mt-1 flex list-none flex-col gap-2 rounded-md bg-fill p-2 text-label" aria-label="Agent work">
            {topic.work.map((w) => (
              <WorkRow key={w.key} work={w} waiting={topic.status === "waiting" && topic.waiting?.workKey === w.key} result={embedResults && w.resultMessageId ? (resultParts.get(w.resultMessageId) ?? null) : null} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
});
