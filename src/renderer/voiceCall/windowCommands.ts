// The window's side of the call's commands (spec §3, §5.2): `open_project`, `open_home`, `open_page`, `go_back`, done through the same functions the clicks use. App registers how (`setWindowHost`)
// and tells what is on screen (`noteScreen`); a command answers ok only once the screen it asked for has been drawn. The page panel registers the same way for its notes (`show_note`, `leave_note`,
// `send_notes`, and `show_on_mockup`: `setPageHost`) and tells what they are, and which version is on screen (`notePageNotes`).

import type { ArtifactRow } from "../../shared/workTypes";
import { NOTE_TEXT_MAX, NOTES_MAX, type DidCode, type Screen, type ViewPress } from "../../shared/voiceWire.mjs";
import { tabNeedsWindow, type WmView } from "../shell/wmView";
import { voiceText } from "./availability";

export type DidResult = { ok: true; data?: object } | { ok: false; code: DidCode; message: string };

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
  /** Opens where the question under this key (a Needs you key) is answered: "card" for a card on Home, "chat" for a conversation. Throws a sentence. */
  showQuestion(key: string): Promise<"card" | "chat">;
  /** Close what lies over the main area (Settings, side panels), so the screen asked for is the one seen. */
  clearOverlays(): void;
};

/** What the page panel does with its notes and, on a mockup, with the page's own controls. */
export type PageHost = {
  press(id: string, press: ViewPress, ageMs: number): Promise<DidResult>;
  show(which: string): Promise<DidResult>;
  leave(text: string): Promise<DidResult>;
  send(which: "all" | number[]): Promise<DidResult>;
};

export type PageOnScreen = Pick<NonNullable<Screen["page"]>, "current" | "notes" | "shown">;

export const BACK_MAX = 20;
/** Under the box's 5 s, so that a late screen is reported as a failure and not as nothing. */
export const SCREEN_WAIT_MS = 4500;

let host: WindowHost | null = null;
let place: Place | null = null;
let back: Place[] = [];
const waiters = new Set<() => void>();
let pageHost: PageHost | null = null;
let pageNotes: PageOnScreen | null = null;
const pageNotesListeners = new Set<() => void>();

export function setPageHost(next: PageHost | null): void {
  pageHost = next;
}

export function notePageNotes(next: PageOnScreen | null): void {
  if (JSON.stringify(next) === JSON.stringify(pageNotes)) return;
  pageNotes = next;
  for (const l of [...pageNotesListeners]) l();
}
export const getPageNotesOnScreen = (): PageOnScreen | null => pageNotes;
export const subscribePageNotes = (l: () => void): (() => void) => {
  pageNotesListeners.add(l);
  return () => void pageNotesListeners.delete(l);
};

// A note longer than the wire allows is cut at a word, and the words with digits or "@" at the cut go too: half a number or an address would pass the box's removal of them.
function shortNote(text: string): string {
  if (text.length <= NOTE_TEXT_MAX) return text;
  const words = text.slice(0, NOTE_TEXT_MAX - 1).replace(/\S*$/, "").split(/\s+/).filter(Boolean);
  while (words.length && /[\d@]/.test(words[words.length - 1])) words.pop();
  return `${words.join(" ")}…`;
}

/** The notes as the box is told of them: the newest ones, in order. */
export function screenNotes(notes: readonly { n: number; text: string; sent: unknown }[]): PageOnScreen["notes"] {
  return [...notes]
    .sort((a, b) => a.n - b.n)
    .slice(-NOTES_MAX)
    .map((note) => ({ n: note.n, text: shortNote(note.text), sent: note.sent != null }));
}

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
  pageHost = null;
  pageNotes = null;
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

/** The decision card of this key, once Home has drawn it; false when it doesn't within the wait. */
function cardDrawn(key: string): Promise<boolean> {
  return new Promise((resolve) => {
    const find = () => [...document.querySelectorAll<HTMLElement>('[data-testid="wm-decision"]')].find((el) => el.dataset.key === key);
    const done = (card: HTMLElement | undefined) => {
      clearTimeout(timer);
      watcher.disconnect();
      card?.scrollIntoView?.({ block: "center" });
      resolve(!!card);
    };
    const watcher = new MutationObserver(() => {
      const card = find();
      if (card) done(card);
    });
    const timer = setTimeout(() => done(undefined), SCREEN_WAIT_MS);
    watcher.observe(document.body, { childList: true, subtree: true });
    const card = find();
    if (card) done(card);
  });
}

async function showQuestion(key: string): Promise<DidResult> {
  if (!host || !place) return failed(voiceText().notReady);
  const from = place;
  host.clearOverlays();
  let arrived: boolean;
  try {
    const where = await host.showQuestion(key);
    arrived = where === "card"
      ? (await until((p) => p.view?.page === "home" && !p.page && !p.draftId)) && (await cardDrawn(key))
      : await until((p) => !p.page && (p.view === null || (p.view.page === "project" && tabNeedsWindow(p.view.tab))));
  } catch (e) {
    console.warn("[voice] couldn't show the question:", e);
    return failed(voiceText().failed(e));
  }
  if (!arrived) return failed(voiceText().didNotOpen);
  if (place && !samePlace(from, place)) back = [...back, from].slice(-BACK_MAX);
  return { ok: true };
}

/** `{ kind: "value", choice, value }` or `{ kind: "action", action }`, or null. */
function viewPress(v: unknown): ViewPress | null {
  const p = v as { kind?: unknown; choice?: unknown; value?: unknown; action?: unknown } | null | undefined;
  if (p?.kind === "value" && typeof p.choice === "string" && typeof p.value === "string") return { kind: p.kind, choice: p.choice, value: p.value };
  if (p?.kind === "action" && typeof p.action === "string") return { kind: p.kind, action: p.action };
  return null;
}

async function onPage(act: (h: PageHost) => Promise<DidResult>): Promise<DidResult> {
  if (!place?.page) return failed(voiceText().noPageOpen);
  if (!pageHost) return failed(voiceText().pageNotReady);
  return act(pageHost);
}

export async function runWindowCommand(name: string, args: object): Promise<DidResult> {
  const a = args as { id?: unknown; project?: unknown; row?: unknown; which?: unknown; text?: unknown; press?: unknown; ageMs?: unknown };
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
    case "show_question":
      return typeof a.id === "string" && a.id ? showQuestion(a.id) : failed(voiceText().noQuestion);
    case "show_note":
      return onPage((h) => h.show(String(a.which)));
    case "show_on_mockup": {
      const { id, ageMs } = a;
      const press = viewPress(a.press);
      if (typeof id !== "string" || !id || !press || typeof ageMs !== "number" || !Number.isFinite(ageMs) || ageMs < 0) return failed(voiceText().cannot);
      return onPage((h) => h.press(id, press, ageMs));
    }
    case "leave_note": {
      const text = typeof a.text === "string" ? a.text.trim() : "";
      if (!text) return failed(voiceText().noWords);
      return onPage((h) => h.leave(text));
    }
    case "send_notes": {
      const which = a.which;
      if (which !== "all" && !(Array.isArray(which) && which.length && which.every((n) => Number.isInteger(n)))) return failed(voiceText().cannot);
      return onPage((h) => h.send(which as "all" | number[]));
    }
    default:
      return failed(voiceText().cannot);
  }
}
