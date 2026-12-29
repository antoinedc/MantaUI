// Needs you on Home (UI build plan row 2 and 6; round 5 §2). The section is GONE when nothing waits: no heading, no "nothing needs you" line. After the last answer its
// "Answer sent" rows stay for about 3.5 s and then it folds away. A decision the card can answer is a DecisionCard; anything else the box counts as waiting is one row that
// opens the place where it is answered (see needsCards.ts and openNeed.ts).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NeedsYou } from "../../shared/types";
import { nowMs } from "../clock";
import type { AgentsRead } from "../agents/useAgentsRead";
import { Button } from "../Button";
import { useBoxCapability } from "../hooks/useBoxCapabilities";
import { openAccountsSettings } from "../accountsData";
import { DecisionCard, DoneRow, FormCard, type Answer } from "./DecisionCard";
import { contextRefOf, openDecisionContext } from "./decisionContextStore";
import { answeredRow, dismissedRow, needCards, settledRow, stripRecommended, type Decision, type OtherNeed, type Settled } from "./needsCards";
import { ReadState } from "./ReadState";
import { NEEDS_CONTEXT_CAPABILITY } from "./workModes";

export const DONE_ROW_MS = 3500;

type Dealt = { settled: Settled; at: number };

/** A tracker hold's answer or dismissal: done, or the card is stale (the box says it moved on), or a refusal the box words (thrown). */
async function afterWait(call: Promise<{ ok: true } | { ok: false; code: string; error: string }>, done: () => Settled): Promise<Settled> {
  const r = await call;
  if (r.ok) return done();
  if (r.code === "STALE") return settledRow(r.error);
  throw new Error(r.error);
}

export function NeedsSection({ needs, projectName, leadName, onOpenNeed, bare = false }: {
  needs: AgentsRead<NeedsYou>;
  projectName: (slug: string | null) => string | null;
  /** Who a tracker hold is asked by ("Manta"). */
  leadName: string;
  /** What a row of something the card can't answer does (work/openNeed.ts). Not given: there are no such rows (a chat's cards). */
  onOpenNeed?: (need: OtherNeed) => void;
  /** The cards alone, with no heading or section: in a chat. */
  bare?: boolean;
}) {
  const [dealt, setDealt] = useState<ReadonlyMap<string, Dealt>>(new Map());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const live = timers.current;
    return () => live.forEach(clearTimeout);
  }, []);

  // a decision's question opens its Context where the box can read one: it advertises `needs-context-1`, this transport has the call, and the box named a key for it
  const contextCap = useBoxCapability(NEEDS_CONTEXT_CAPABILITY) === true && typeof window.api.needsContext === "function";
  const showContext = useCallback((d: Decision) => {
    const ref = contextRefOf(d);
    if (ref) openDecisionContext(ref);
  }, []);

  const { decisions, others } = useMemo(() => needCards(needs.data, nowMs(), leadName), [needs.data, leadName]);

  const answer = useCallback(async (d: Decision, a: Answer): Promise<Settled | null> => {
    if (d.source.kind === "wait" && d.source.wait.failure && "option" in a && a.option.value === "sign-in") {
      const who = d.title.startsWith("Claude ") ? "claude" : d.title.startsWith("OpenAI ") ? "codex" : undefined;
      openAccountsSettings(who);
      return null;
    }
    if ("answers" in a) {
      if (d.source.kind !== "question") throw new Error("This question has one answer");
      await window.api.agentsQuestionAnswer({ id: d.source.question.id, answers: a.answers });
      return answeredRow(d, a.answers.flat().map(stripRecommended).join("; "));
    }
    const shown = "option" in a ? a.option.label : a.text;
    if (d.source.kind === "wait") {
      const w = d.source.wait;
      const input = "option" in a ? { waitId: w.waitId as string, holdSeq: w.holdSeq as number, choice: a.option.value } : { waitId: w.waitId as string, holdSeq: w.holdSeq as number, answer: a.text };
      return afterWait(window.api.agentsItemWaitAnswer(input), () => answeredRow(d, shown));
    }
    await window.api.agentsQuestionAnswer({ id: d.source.question.id, answers: [["option" in a ? a.option.value : a.text]] });
    return answeredRow(d, shown);
  }, []);

  const dismiss = useCallback(async (d: Decision): Promise<Settled> => {
    if (d.source.kind === "wait") {
      const w = d.source.wait;
      return afterWait(window.api.agentsItemWaitDismiss({ waitId: w.waitId as string, holdSeq: w.holdSeq as number }), () => dismissedRow(d));
    }
    await window.api.agentsQuestionDismiss({ id: d.source.question.id });
    return dismissedRow(d);
  }, []);

  const done = useCallback(
    (d: Decision, settled: Settled) => {
      setDealt((m) => new Map(m).set(d.key, { settled, at: d.at }));
      void needs.reload();
      const t = setTimeout(() => {
        timers.current.delete(t);
        setDealt((m) => {
          const next = new Map(m);
          next.delete(d.key);
          return next;
        });
      }, DONE_ROW_MS);
      timers.current.add(t);
    },
    [needs],
  );

  if (needs.error != null) {
    return (
      <section className="wm-sec" aria-labelledby="wm-needs-h">
        <h2 id="wm-needs-h">Needs you</h2>
        <ReadState loading={false} error={needs.error} subject="what needs you" onRetry={() => void needs.reload()} />
      </section>
    );
  }

  // each decision in its place; an answered one stays as its done row after the box stops listing it
  const items: Array<{ key: string; at: number; node: JSX.Element }> = [];
  for (const d of decisions) {
    const row = dealt.get(d.key);
    const shared = { decision: d, projectName: projectName(d.project), onAnswer: answer, onDismiss: dismiss, onDone: done };
    const card = d.form && d.source.kind === "question" ? <FormCard key={d.key} {...shared} question={d.source.question} /> : <DecisionCard key={d.key} {...shared} onContext={contextCap && d.contextKey ? showContext : undefined} />;
    items.push({ key: d.key, at: d.at, node: row ? <DoneRow key={d.key} settled={row.settled} /> : card });
  }
  for (const [key, row] of dealt) if (!decisions.some((d) => d.key === key)) items.push({ key, at: row.at, node: <DoneRow key={key} settled={row.settled} /> });
  items.sort((a, b) => a.at - b.at);

  const rows = onOpenNeed ? others : [];
  if (items.length === 0 && rows.length === 0) return null;
  const card = (
    <div className="wm-card" data-testid={bare ? "wm-needs" : undefined}>
      {items.map((i) => i.node)}
      {rows.map((o) => (
        <OtherRow key={o.key} need={o} project={projectName(o.project)} onOpen={onOpenNeed!} />
      ))}
    </div>
  );
  if (bare) return card;
  return (
    <section className="wm-sec" aria-labelledby="wm-needs-h" data-testid="wm-needs">
      <h2 id="wm-needs-h">Needs you</h2>
      {card}
    </section>
  );
}

function OtherRow({ need, project, onOpen }: { need: OtherNeed; project: string | null; onOpen: (need: OtherNeed) => void }) {
  return (
    <article className="wm-ask wm-other" data-testid="wm-other-need">
      <div className="wm-ask-h">
        <span>{project ? `${project} · ` : ""}Waiting for you</span>
      </div>
      <h3 className="wm-ask-q">{need.title}</h3>
      <div className="wm-ask-f">
        <Button tone="default" onClick={() => onOpen(need)}>
          Open
        </Button>
      </div>
    </article>
  );
}
