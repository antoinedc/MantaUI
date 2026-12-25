// DecisionCard (and FormCard, for a task's question with several parts) — one decision, answered where it is listed (UI build plan row 6; round 5 §5, mockup `#needs` and `.ask`). Every option is shown with the recommended one
// already chosen, "Something else" opens a text box (typing in it chooses it), and the primary button names what it will send. A press ends visibly: "Sending…", then the
// done row; a failure keeps the choice and offers "Send again"; a decision that was settled elsewhere says so and goes.
//
// The card knows nothing about the box: `onAnswer` / `onDismiss` do the call and return the row that is left, or throw the sentence that says why not (a refusal
// the box words, a box that can't be reached). The question is the link to its Context panel (P4, `DecisionContextPanel`): it is a button only where `onContext` is given (the box
// named a context for it and can read it), and plain text otherwise, because a control with nothing behind it is not rendered (UI build plan §0 rule 2).

import { useId, useRef, useState } from "react";
import type { TaskQuestion } from "../../shared/types";
import { taskQuestionRequest } from "../agentDispatch";
import { Button } from "../Button";
import { QuestionCard } from "../Cards";
import { errText } from "../agents/agentsView";
import type { Decision, DecisionOption, Settled } from "./needsCards";
import { TaskRefs } from "./TaskRefs";

/** One option or typed text for a decision card; `answers` is the answer form's (one list per question). */
export type Answer = { option: DecisionOption } | { text: string } | { answers: string[][] };

const OWN = "own";

const sentence = (e: unknown) => errText(e).replace(/[.\s]+$/, "");

/** The one call a card has out: busy while it is, the sentence when it fails, the done row when it lands. A second press meanwhile does nothing. */
function useCardCall(decision: Decision, onDone: (d: Decision, settled: Settled) => void) {
  const [busy, setBusy] = useState<"answer" | "dismiss" | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const pressed = useRef(false);

  const run = async (kind: "answer" | "dismiss", call: () => Promise<Settled | null>) => {
    if (pressed.current) return;
    pressed.current = true;
    setBusy(kind);
    setError("");
    let settled: Settled | null;
    try {
      settled = await call();
    } catch (e) {
      pressed.current = false;
      setBusy(null);
      if (kind === "answer") setFailed(true);
      setError(kind === "answer" ? `Couldn’t send: ${sentence(e)}. Your choice is kept.` : `Couldn’t dismiss: ${sentence(e)}.`);
      return;
    }
    pressed.current = false;
    // nothing settled (the press opened the place where it is done): the card stays as it was
    if (settled) onDone(decision, settled);
    else setBusy(null);
  };
  return { busy, failed, error, setError, run };
}

/** When it was asked (and in which project), what it is about and, on a merge question, what changes. */
function AskHeader({ decision, projectName }: { decision: Decision; projectName?: string | null }) {
  return (
    <div className="wm-ask-h">
      <span>
        {projectName ? `${projectName} · ` : ""}
        {decision.asked}
      </span>
    </div>
  );
}

function AskAbout({ decision, busy }: { decision: Decision; busy: boolean }) {
  return (
    <>
      {decision.about && (
        <p className="wm-ask-about">
          <TaskRefs text={decision.about} project={decision.project} disabled={busy} />
        </p>
      )}
      {decision.result && (
        <p className="wm-ask-about" data-testid="wm-result">
          <b>Result</b>
          <br />
          {decision.result}
        </p>
      )}
    </>
  );
}

export function DecisionCard({ decision, projectName, onAnswer, onDismiss, onDone, onContext }: {
  decision: Decision;
  /** Open this decision's Context panel. Not given where there is none to open: the question is then plain text. */
  onContext?: (d: Decision) => void;
  /** Shown before the meta line where the list mixes projects (Home); left out inside a project. */
  projectName?: string | null;
  onAnswer: (d: Decision, a: Answer) => Promise<Settled | null>;
  onDismiss: (d: Decision) => Promise<Settled>;
  onDone: (d: Decision, settled: Settled) => void;
}) {
  const groupName = useId();
  const recommended = decision.options.findIndex((o) => o.recommended);
  // the recommended one is chosen to begin with; a question that has no options is answered by typing
  const [choice, setChoice] = useState<number | typeof OWN | null>(recommended >= 0 ? recommended : decision.options.length === 0 ? OWN : null);
  const [text, setText] = useState("");
  const { busy, failed, error, setError, run } = useCardCall(decision, onDone);
  const box = useRef<HTMLTextAreaElement>(null);

  const picked = typeof choice === "number" ? decision.options[choice] : null;
  const primary =
    busy === "answer"
      ? "Sending…"
      : failed
        ? "Send again"
        : picked
          ? picked.recommended
            ? `Go with “${picked.label}”`
            : `Send “${picked.label}”`
          : "Send answer";

  const send = () => {
    if (choice === OWN) {
      const typed = text.trim();
      if (!typed) {
        setError("Type an answer, or pick one above.");
        box.current?.focus();
        return;
      }
      void run("answer", () => onAnswer(decision, { text: typed }));
      return;
    }
    if (!picked) {
      setError("Pick an answer, or type your own.");
      return;
    }
    void run("answer", () => onAnswer(decision, { option: picked }));
  };

  return (
    <article className="wm-ask" data-testid="wm-decision" data-key={decision.key}>
      <AskHeader decision={decision} projectName={projectName} />
      <h3 className="wm-ask-q">
        {onContext ? (
          <button type="button" className="wm-ask-link" title="Why this decision is needed" onClick={() => onContext(decision)}>
            {decision.title}
          </button>
        ) : (
          decision.title
        )}
      </h3>
      <AskAbout decision={decision} busy={busy != null} />
      <fieldset className="wm-opts" disabled={busy != null}>
        <legend>Your answer</legend>
        {decision.options.map((o, i) => (
          <label key={o.value} className="wm-opt">
            <input
              type="radio"
              name={groupName}
              checked={choice === i}
              onChange={() => {
                setChoice(i);
                setError("");
              }}
            />
            <span>
              <b>{o.label}</b>
              {o.recommended && <span className="wm-rec">Recommended</span>}
              {o.description && <small>{o.description}</small>}
            </span>
          </label>
        ))}
        {decision.allowOwn && (
          <label className="wm-opt">
            <input
              type="radio"
              name={groupName}
              checked={choice === OWN}
              onChange={() => {
                setChoice(OWN);
                setError("");
                box.current?.focus();
              }}
            />
            <span>
              <b>Something else</b>
              <textarea
                ref={box}
                rows={1}
                value={text}
                placeholder="Type your own answer…"
                aria-label="Your own answer"
                onChange={(e) => {
                  setText(e.target.value);
                  setChoice(OWN);
                  setError("");
                }}
              />
            </span>
          </label>
        )}
      </fieldset>
      <div className="wm-ask-f">
        <Button tone="primary" onClick={send} disabled={busy != null}>
          {primary}
        </Button>
        <Button tone="ghost" onClick={() => void run("dismiss", () => onDismiss(decision))} disabled={busy != null} title="Stop asking this question">
          {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
        </Button>
        <span className="wm-err" role="alert">
          {error}
        </span>
      </div>
    </article>
  );
}

/**
 * A task's question with several parts or a multiple choice: the chat's own answer form (`QuestionCard`), under the same header as a decision card, with the same
 * Dismiss. Several questions start folded behind the first one.
 */
export function FormCard({ decision, question, projectName, onAnswer, onDismiss, onDone }: {
  decision: Decision;
  question: TaskQuestion;
  projectName?: string | null;
  onAnswer: (d: Decision, a: Answer) => Promise<Settled | null>;
  onDismiss: (d: Decision) => Promise<Settled>;
  onDone: (d: Decision, settled: Settled) => void;
}) {
  const { busy, failed, error, run } = useCardCall(decision, onDone);
  return (
    <article className="wm-ask" data-testid="wm-decision" data-key={decision.key}>
      <AskHeader decision={decision} projectName={projectName} />
      <AskAbout decision={decision} busy={busy != null} />
      <div className="mt-3">
        <QuestionCard
          bare
          request={taskQuestionRequest(question)}
          busy={busy === "answer" ? "submit" : busy}
          failed={failed}
          note={
            <p className="wm-err mt-2" role="alert">
              {error}
            </p>
          }
          onReply={(answers) => void run("answer", () => onAnswer(decision, { answers }))}
          onReject={() => void run("dismiss", () => onDismiss(decision))}
        />
      </div>
    </article>
  );
}

/** What is left of a card once it is answered, dismissed or found settled. */
export function DoneRow({ settled }: { settled: Settled }) {
  return (
    <div className="wm-done-row" role="status">
      <span className="wm-ck" aria-hidden="true">
        <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="m2.5 6.5 2.3 2.3 4.7-5" />
        </svg>
      </span>
      <span>
        <b>{settled.lead}</b> {settled.rest}
      </span>
    </div>
  );
}
