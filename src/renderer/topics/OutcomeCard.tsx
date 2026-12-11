// The outcome card of a topic that ended (consolidated work, phase 3; mockup-r4 `outcomeCard`). Drawn for a `topic-outcome` part —
// the box posts the part with the topic id only; the card reads the topic's outcome from the thread, so it can change without a new
// message. Asked (the quote), the conclusion ("Where it stood" when the topic went quiet, "Stopped · you dropped it" when it was
// dropped), how long it took, and links (a pull request, an address, a file; links taken from a report are labelled "From the
// report"). A topic the thread does not have (any more) is one plain line, never a crash.
//
// When ≥ 50 % of the card is on screen the box is told once it has been seen (topics:seen), batched by seenTracker.

import { useEffect, useRef } from "react";
import { ExternalLink, FileText, GitPullRequest } from "lucide-react";
import type { OpencodePart } from "../../shared/types";
import type { TopicLink } from "../../shared/topicsWire";
import { dispatchOpenFile } from "../explorer/types";
import { useExplorerOwner } from "../explorer/ownerContext";
import { httpsUrl } from "../agentSkills";
import { useStore } from "../store";
import { nowMs } from "../clock";
import { TopicDot } from "./TopicDot";
import { ensureTopicLoaded, useTopicLookup } from "./topicsStore";
import { noteOutcomeVisible } from "./seenTracker";
import { outcomeMeta, whenLabel } from "./model";
import "./topics.css";

export const isTopicOutcomePart = (p: OpencodePart): p is OpencodePart & { type: "topic-outcome"; topicId: string } =>
  p.type === "topic-outcome" && typeof p.topicId === "string" && p.topicId.length > 0;

const ICON = { pr: GitPullRequest, url: ExternalLink, file: FileText } as const;

function LinkButton({ link }: { link: TopicLink }) {
  const owner = useExplorerOwner();
  const Icon = ICON[link.kind];
  const label = link.source === "report" ? `From the report · ${link.label}` : link.label;
  return (
    <button
      type="button"
      className="manta-topic-link"
      title={link.url}
      onClick={async () => {
        const { pushAppToast } = useStore.getState();
        if (link.kind === "file") {
          if (!owner) {
            pushAppToast({ tone: "error", message: "Couldn't open the file here — open it from the project chat." });
            return;
          }
          dispatchOpenFile({ owner, abs: link.url });
          return;
        }
        // only an https address is opened (a `file:` or `javascript:` link from a report is never handed to the OS)
        const safe = httpsUrl(link.url);
        if (!safe) {
          pushAppToast({ tone: "error", message: "Couldn't open the link." });
          return;
        }
        try {
          await window.api.openExternal(safe);
        } catch {
          pushAppToast({ tone: "error", message: "Couldn't open the link." });
        }
      }}
    >
      <Icon size={12} aria-hidden="true" />
      {label}
    </button>
  );
}

export function TopicOutcomeCard({ topicId }: { topicId: string }) {
  const lookup = useTopicLookup(topicId);
  const ref = useRef<HTMLDivElement | null>(null);
  const found = lookup.state === "found";
  useEffect(() => {
    if (lookup.state === "loading") ensureTopicLoaded();
  }, [lookup.state]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !found || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting && e.intersectionRatio >= 0.5)) {
          noteOutcomeVisible(topicId);
          io.disconnect();
        }
      },
      { threshold: [0.5] },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [found, topicId]);

  if (lookup.state === "loading") return null;
  if (lookup.state === "missing") {
    return (
      <p className="manta-topic-note m-0" data-testid="topic-outcome-missing">
        This topic was removed
      </p>
    );
  }
  const { topic } = lookup;
  const o = topic.outcome;
  const quiet = topic.doneKind === "quiet";
  return (
    <div ref={ref} className="manta-topic-card" data-testid="topic-outcome" data-topic-id={topic.id} data-done-kind={topic.doneKind ?? "done"}>
      <div className="ctop">
        <TopicDot status={quiet ? "open" : "done"} />
        <span className="ctitle" title={topic.title}>
          {topic.title}
        </span>
        <span className="whitespace-nowrap text-meta text-text-faint" data-testid="topic-outcome-meta">
          {outcomeMeta(topic)}
        </span>
      </div>
      {o && (
        <>
          {o.asked && (
            <p className="m-0 mt-1 pl-[15px] text-meta text-text-faint" data-testid="topic-outcome-asked">
              Asked: “{o.asked}”
            </p>
          )}
          <p className="m-0 mt-1 pl-[15px] text-body leading-normal text-text-muted" data-testid="topic-outcome-conclusion" style={{ textWrap: "pretty" }}>
            {quiet && <b className="font-semibold text-text">Where it stood. </b>}
            {o.conclusion}
          </p>
          <p className="m-0 mt-1 pl-[15px] text-meta text-text-faint" data-testid="topic-outcome-span">
            {whenLabel(o.startedAt, nowMs())} → {whenLabel(o.endedAt, nowMs())}
          </p>
          {o.links.length > 0 && (
            <div className="manta-topic-links mt-1 pl-[15px]" data-testid="topic-outcome-links">
              {o.links.map((l) => (
                <LinkButton key={`${l.kind}:${l.url}`} link={l} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
