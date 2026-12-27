// The window's side of the call's commands (spec §3, §5.2): `open_project`, `open_home`, `open_page`, `go_back`, done through the same functions the clicks use. App registers how (`setWindowHost`)
// and tells what is on screen (`noteScreen`); a command answers ok only once the screen it asked for has been drawn.

import type { ArtifactRow } from "../../shared/workTypes";
import type { DidCode } from "../../shared/voiceWire.mjs";
import type { WmView } from "../shell/wmView";
import { voiceText } from "./availability";

export type DidResult = { ok: true } | { ok: false; code: DidCode; message: string };

/** One screen: the shell's page (null: a conversation), the page panel over it, and for a conversation or a draft which one. */
export type Place = {
  view: WmView;
  page: ArtifactRow | null;
  window: { tmuxSession: string; windowIndex: number } | null;
  draftId: string | null;
};

export type WindowHost = {
  openProject(slug: string): void;
  openHome(): void;
  openPage(row: ArtifactRow): void;
  restore(place: Place): Promise<void>;
  /** Close what lies over the main area (Settings, side panels), so the screen asked for is the one seen. */
  clearOverlays(): void;
};

export const BACK_MAX = 20;
/** Under the box's 5 s, so that a late screen is reported as a failure and not as nothing. */
export const SCREEN_WAIT_MS = 4500;

let host: WindowHost | null = null;
let place: Place | null = null;
let back: Place[] = [];
const waiters = new Set<() => void>();

export function setWindowHost(next: WindowHost | null): void {
  host = next;
}

export function noteScreen(next: Place): void {
  place = next;
  for (const w of [...waiters]) w();
}

/** For tests, and a new window session. */
export function resetWindowCommands(): void {
  host = null;
  place = null;
  back = [];
  waiters.clear();
}

/** The same screen (a page panel is compared by its page, a conversation by its window). */
export function samePlace(a: Place, b: Place): boolean {
  const view = (p: Place) => (p.view === null ? `w:${p.window?.tmuxSession}:${p.window?.windowIndex}` : JSON.stringify(p.view));
  return view(a) === view(b) && a.page?.id === b.page?.id && a.draftId === b.draftId;
}

function until(match: (p: Place) => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const check = () => {
      if (!place || !match(place)) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiters.delete(check);
      resolve(false);
    }, SCREEN_WAIT_MS);
    waiters.add(check);
    check();
  });
}

const failed = (message: string): DidResult => ({ ok: false, code: "failed", message });

async function go(act: (h: WindowHost) => void, arrived: (p: Place) => boolean): Promise<DidResult> {
  if (!host || !place) return failed(voiceText().notReady);
  const from = place;
  host.clearOverlays();
  act(host);
  if (!(await until(arrived))) return failed(voiceText().didNotOpen);
  if (place && !samePlace(from, place)) back = [...back, from].slice(-BACK_MAX);
  return { ok: true };
}

export async function runWindowCommand(name: string, args: object): Promise<DidResult> {
  const a = args as { project?: unknown; row?: unknown };
  switch (name) {
    case "open_project": {
      const slug = a.project;
      if (typeof slug !== "string" || !slug) return failed(voiceText().noProject);
      return go((h) => h.openProject(slug), (p) => p.view?.page === "project" && p.view.slug === slug && !p.page && !p.draftId);
    }
    case "open_home":
      return go((h) => h.openHome(), (p) => p.view?.page === "home" && !p.page && !p.draftId);
    case "open_page": {
      const row = a.row as ArtifactRow | undefined;
      if (!row || typeof row.id !== "string") return failed(voiceText().noPage);
      return go((h) => h.openPage(row), (p) => p.page?.id === row.id);
    }
    case "go_back": {
      if (!host || !place) return failed(voiceText().notReady);
      // a screen he has since returned to by hand is not "back"
      let to = back.pop();
      while (to && samePlace(to, place)) to = back.pop();
      if (!to) return { ok: false, code: "nothing_there", message: voiceText().nothingBack };
      const target = to;
      host.clearOverlays();
      try {
        await host.restore(target);
      } catch (e) {
        back.push(target);
        console.warn("[voice] couldn't go back:", e);
        return failed(voiceText().failed(e));
      }
      if (await until((p) => samePlace(p, target))) return { ok: true };
      back.push(target);
      return failed(voiceText().previousDidNotOpen);
    }
    default:
      return failed(voiceText().cannot);
  }
}
