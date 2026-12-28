// Where a ping leads (UI build plan row 25, P9): a decision to its card on Home, an artifact to its Context panel (a routine's report to its page), a failure to the task's panel. The same for the toast's action and for a click on the OS
// banner. A link that can't be followed says why (a toast), never nothing.

import type { PingTarget } from "../../shared/types";
import { errText } from "../agents/agentsView";
import { openArtifactContext } from "./artifactPanelStore";
import { canOpenRoutineReport, openRoutineReport, routineReportOf } from "./routineReportStore";
import { openWorkItem } from "./taskPanelStore";
import { useStore } from "../store";

export type PingLinkDeps = {
  goHome: () => void;
  openProject: (slug: string) => void;
  /** Opens a line of a project's list of asks. */
  openAsk?: (project: string, id: string) => void;
  /** Says why a link couldn't be followed. */
  report: (message: string) => void;
};

/** How long Home is given to draw (its read is out) before the card is looked for no more. */
export const CARD_WAIT_MS = 2500;

// (a line's conversation may hold a hidden copy of the same card: this is Home's)
const cardOf = (key: string): HTMLElement | null => [...document.querySelectorAll<HTMLElement>('[data-testid="wm-decision"]')].find((el) => el.dataset.key === key && !el.closest("[data-asks-region]")) ?? null;

/** Brings Home's decision card into view and puts focus on it, once it has drawn. Gives up quietly after CARD_WAIT_MS: Home itself is open, and that is where the card is meant to be. */
export function revealDecisionCard(key: string, { raf = requestAnimationFrame, now = () => performance.now() }: { raf?: (cb: () => void) => unknown; now?: () => number } = {}): void {
  const until = now() + CARD_WAIT_MS;
  const look = () => {
    const el = cardOf(key);
    if (el) {
      el.setAttribute("tabindex", "-1");
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.focus({ preventScroll: true });
      return;
    }
    if (now() < until) raf(look);
  };
  raf(look);
}

/** The line a notification is about: the one whose working conversation sent it, or whose open question it is. Null where no list is on, with nothing asked of the box when side chats are off. */
export async function findAskLine({ project, sessionId, key }: { project: string | null; sessionId: string | null; key: string | null }): Promise<{ project: string; id: string } | null> {
  if (!useStore.getState().sideChats || (!sessionId && !key) || typeof window.api.asksList !== "function") return null;
  const projects = project ? [project] : ((await window.api.workHome())?.projects.map((p) => p.slug) ?? []);
  for (const slug of projects) {
    const list = await window.api.asksList({ project: slug });
    if (!list?.enabled) continue;
    const line = list.asks.find((a) => !a.open.messageId && ((sessionId && a.open.sessionId === sessionId) || (key && [a.question?.id, ...(a.held ?? [])].some((id) => id && key.split(":").includes(id)))));
    if (line) return { project: slug, id: line.id };
  }
  return null;
}

export async function openPing(target: PingTarget | null, project: string | null, deps: PingLinkDeps): Promise<void> {
  if (!target || target.kind === "decision") {
    // Not awaited with side chats off: the click acts at once.
    if (target?.key && deps.openAsk && useStore.getState().sideChats) {
      try {
        const found = await findAskLine({ project, sessionId: null, key: target.key });
        if (found) return deps.openAsk(found.project, found.id);
      } catch (e) {
        // The usual destination below still opens, and holds the same question.
        console.warn("[asks] couldn't look for the line of a link:", errText(e));
      }
    }
    deps.goHome();
    if (target?.key) revealDecisionCard(target.key);
    return;
  }
  if (target.kind === "artifact") {
    try {
      const { row } = await window.api.artifactsGet({ id: target.id });
      const report = routineReportOf(row);
      if (report && canOpenRoutineReport()) {
        // a routine's report is read on its page; having opened it, it is read, in Ready too
        openRoutineReport(report);
        try {
          const seen = await window.api.artifactsSeen({ id: row.id });
          if (!seen.ok) throw new Error("the box didn’t take it");
        } catch (e) {
          deps.report(`The report is open, but it couldn’t be cleared from Ready: ${errText(e).replace(/[.\s]+$/, "")}.`);
        }
        return;
      }
      openArtifactContext(row);
    } catch (e) {
      deps.report(`Couldn’t open the artifact: ${errText(e).replace(/[.\s]+$/, "")}.`);
    }
    return;
  }
  // a failure: the task's panel; with no task to open, the project's page (or Home)
  if (target.itemId || target.number != null) {
    openWorkItem({ item: target.itemId ?? (target.number as number), project: project ?? undefined, number: target.number });
    return;
  }
  if (project) deps.openProject(project);
  else deps.goHome();
}
