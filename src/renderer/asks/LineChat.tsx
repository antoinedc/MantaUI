// What the transcript shows inside a line's conversation (docs/screens/asks) that the main one doesn't.
import { memo, useContext, useEffect, type ReactNode } from "react";
import type { AskLine, AskRun } from "../../shared/askTypes";
import { TaskContext } from "../chatShared";
import { findJobById } from "../jobProgress";
import { useStore } from "../store";
import { ChildTranscript } from "../TaskCard";
import { StatusLogo } from "../work/StatusLogo";
import { CardMount } from "../components/CardMount";
import { Linkified } from "../Linkified";
import { DisclosureChevron } from "../ToolGroup";
import { useGroupExpanded } from "../toolGroupExpansion";
import { closingWords, STATE_MARK, STATE_WORDS } from "./model";
import "./asks.css";

/** A folded row of a line's conversation: closed until pressed, and it stays as left while the list scrolls it away and back. */
function Fold({ slot, label, onPress, children }: { slot: string; label: ReactNode; onPress?: (opening: boolean) => void; children: ReactNode }) {
  const [open, toggle] = useGroupExpanded(slot);
  return (
    <>
      <button type="button" className="asks-step" aria-expanded={open} onClick={() => (onPress?.(!open), toggle())}>
        <DisclosureChevron open={open} />
        {label}
      </button>
      <CardMount show={open} k={slot}>
        {children}
      </CardMount>
    </>
  );
}

/** Manta's brief or a note of the box's: not the user's words, so never drawn as theirs. */
export function PassedOn({ messageId, text }: { messageId: string; text: string }) {
  return (
    <div data-message-id={messageId}>
      <Fold slot={`ask-passed:${messageId}`} label={<span>What Manta passed on</span>}>
        <div className="asks-ins">
          <p><Linkified text={text} paths /></p>
        </div>
      </Fold>
    </div>
  );
}

/** Under a message you wrote in the main conversation: back there, at that message. */
export function ShowInConversation({ from, onShow }: { from: { sessionId: string; messageId: string }; onShow: (from: { sessionId: string; messageId: string }) => void }) {
  return (
    <div className="asks-show">
      <button type="button" onClick={() => onShow(from)}>Show in the conversation</button>
    </div>
  );
}

/** One run of the line's, folded to its plain line. It opens in place on the run's own conversation, to read only. */
export const LineRun = memo(function LineRun({ id, line, state }: AskRun) {
  const ctx = useContext(TaskContext);
  const childId = useStore((s) => findJobById(s.jobs, id)?.childSessionID ?? null);
  const slot = `ask-run:${id}`;
  const [open] = useGroupExpanded(slot);
  const showChild = ctx?.showChild;
  useEffect(() => {
    if (open && childId) showChild?.(childId);
  }, [open, childId, showChild]);
  const messages = childId ? ctx?.childMessages.get(childId) : undefined;
  // the brief the run was given is not the user's words: it is left out
  const shown = messages?.filter((m) => m.info.role !== "user");
  const unread = !childId ? state !== "running" : !messages && !!ctx?.failedChildren.has(childId);
  return (
    <div className="asks-run">
      <Fold
        slot={slot}
        // closing it also stops the live re-reads of a run that is still going
        onPress={(opening) => {
          if (!opening && childId && ctx?.expanded.has(childId)) ctx.toggle(childId);
        }}
        label={
          <>
            {state === "running" && <StatusLogo state="run" />}
            <span>{line}</span>
          </>
        }
      >
        <div className="asks-ins" role="group" aria-label={`${line}, read only`}>
          {shown && shown.length > 0 ? <ChildTranscript childId={childId!} messages={shown} readOnly /> : <p>{unread ? "Couldn’t read this step’s conversation." : "Nothing to show yet."}</p>}
          <p className="asks-ro">Part of the work, to read only. Write below to change something.</p>
        </div>
      </Fold>
    </div>
  );
});

/** What closes a line's conversation: the runs whose start isn't on screen, then the status or closing row. `running`: it is replying. */
export function LineEnd({ runs, line, running }: { runs: readonly AskRun[]; line: AskLine; running: boolean }) {
  const words = running ? null : closingWords(line, Date.now());
  // only a background step is working: nothing else on screen says the line is going on
  const live = !running && line.state === "running";
  if (runs.length === 0 && !words && !live) return null;
  return (
    <div className="asks-end">
      {runs.map((r) => (
        <LineRun key={r.id} {...r} />
      ))}
      {live && (
        <div className="asks-live">
          <StatusLogo state={STATE_MARK.running} label={STATE_WORDS.running} />
          <span>{line.line}</span>
        </div>
      )}
      {words && (
        <div className="asks-closing" data-state={line.state}>
          {(line.state === "waiting" || line.state === "needs") && <StatusLogo state={STATE_MARK[line.state]} label={STATE_WORDS[line.state]} />}
          <span>{words}</span>
        </div>
      )}
    </div>
  );
}
