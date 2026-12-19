// `#n` in Manta's replies (UI build plan row 15, A6.2). A number is a link to the task panel only when it is a task of THIS project: the box says so (`work:item` with the project; a number
// that is no task there is "not found"), never the renderer's guess. Until the box has answered, and for any number it does not know, the text stays text. A control with nothing behind it
// is not drawn (plan §0 rule 2).
//
// The conversation provides its project (`TaskProjectContext`, from Transcript); the markdown renderer turns each `#n` of a reply's prose into a `manta-task:` link and its anchor override draws
// `ChatTaskRef`. Code spans, fenced code and existing links are left alone, as for every other link kind (MarkdownBody `NO_LINKIFY`).

import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { openWorkItem } from "./taskPanelStore";

/** The project whose conversation is being drawn; null (the default) means no `#n` is a link. */
export const TaskProjectContext = createContext<string | null>(null);

export const TASK_SCHEME = "manta-task:";

type Verdict = "yes" | "no";
const verdicts = new Map<string, Verdict>();
const asked = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (project: string, n: number) => `${project}#${n}`;
const emit = () => {
  version++;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** A change in a project's work can make a number a task (one just filed): forget what was said "no" to there, so what is on screen is asked again. The conversation's provider calls it on the box's hint. */
export function forgetUnknownTasks(project: string): void {
  let dropped = false;
  for (const [k, v] of [...verdicts]) {
    if (v !== "no" || !k.startsWith(`${project}#`)) continue;
    verdicts.delete(k);
    asked.delete(k);
    dropped = true;
  }
  if (dropped) emit();
}

function ask(project: string, n: number) {
  const k = keyOf(project, n);
  if (asked.has(k)) return;
  asked.add(k);
  if (typeof window.api.workItem !== "function") {
    verdicts.set(k, "no"); // a box without the reads: there are no tasks to open
    emit();
    return;
  }
  window.api.workItem({ item: n, project }).then(
    (r) => {
      verdicts.set(k, r?.item?.number === n ? "yes" : "no");
      emit();
    },
    (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      if (/not found/i.test(msg)) {
        verdicts.set(k, "no"); // the box's answer for a number that is no task of this project
        emit();
        return;
      }
      // the read itself failed: nothing is known, so the number stays text (nothing to open) and is asked again the next time it is drawn
      asked.delete(k);
      console.warn(`Couldn’t check whether #${n} is a task of ${project}: ${msg}`);
    },
  );
}

/** Is `#n` a task of `project`? "pending" until the box has answered. */
export function useTaskNumber(project: string | null, n: number): "yes" | "no" | "pending" {
  useSyncExternalStore(subscribe, () => version, () => 0);
  const k = project ? keyOf(project, n) : null;
  const v = k ? verdicts.get(k) : undefined;
  useEffect(() => {
    if (project && v === undefined) ask(project, n);
  }, [project, n, v]);
  return !project ? "no" : (v ?? "pending");
}

/** Forget every answer (tests). */
export function resetTaskRefsForTest(): void {
  verdicts.clear();
  asked.clear();
  version = 0;
}

/** One `#n` of a reply: a button to the task panel when it is a task here, the text as written otherwise. */
export function ChatTaskRef({ n, children }: { n: number; children: ReactNode }) {
  const project = useContext(TaskProjectContext);
  const known = useTaskNumber(project, n);
  if (!project || known !== "yes") return <>{children}</>;
  return (
    <button type="button" className="wm-ref" onClick={() => openWorkItem({ item: n, number: n, project })}>
      {children}
    </button>
  );
}
