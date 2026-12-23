// ===== Settings → Research sources (research layer US1) =====
//
// ONE ordered list the box owns: the user's own sources and the built-in ones share it, and a row's position is its priority
// (docs/superpowers/specs/2026-11-28-research-layer.md §6.6; design docs/screens/research/sources.html + decisions.md). Wired to
// `research:sources-list|save|test`. Every press reports its outcome (AGENTS.md "never stub a control"): a save says "Saved" or why not
// and a failed one puts the list back; Test shows the search's own sentence; Add / Edit keep what was typed on a refusal.
//
// Saving is instant, like the rest of Settings: a switch, a move or a removal sends the WHOLE new list (the contract is one ordered
// list). The list is moved by ↑ / ↓ buttons, the keyboard path that is also the visible one (guide `drag-and-drop`: visible movement
// controls); keyed rows move the existing nodes (guide `dynamic-sort`), one status line announces the move and focus stays on the
// control that was pressed. There is deliberately NO drag handle: it would be a control that does nothing without a drag wired.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, Info, Lock, MoreHorizontal, Plus, Globe, X } from "lucide-react";
import type { ResearchSource, ResearchSourceInput, ResearchSourcesTestResult } from "../../shared/types";
import { Button } from "../Button";
import { Callout } from "../Callout";
import { UpdateBoxNote } from "../components/UpdateBoxNote";
import { Dropdown, MenuItem } from "../MenuItem";
import { IconButton } from "../IconButton";
import { MantaLoader } from "../MantaLoader";
import { Pill } from "../Pill";
import { Toggle } from "../Toggle";
import { ResearchSourceDialog, type DialogTarget, type SubmitResult } from "./ResearchSourceDialog";
import {
  SOURCES_LIMIT,
  metaLine,
  moveAnnouncement,
  moveSource,
  saveFailure,
  summarizeTest,
  toInput,
  userSources,
  type Draft,
} from "./researchSourcesView";

const OLDER_BOX = "Update the box to manage research sources here. Until then only the Architect searches sources of your own.";
const INTRO = "When a decision rests on facts that change — a library, a version, a price, how others do it — agents check the research library first, then search these sources, top first. Sources here are shared by every agent on this box.";
const NOTICE_KEY = "manta:researchNoticeHidden";
const errText = (e: unknown): string => String((e as Error)?.message ?? e ?? "");
const isUnsupported = (e: unknown): boolean => /unknown rpc channel/i.test(errText(e));

type Load = { kind: "loading" } | { kind: "unsupported" } | { kind: "error"; message: string } | { kind: "ok" };
type Saved = { tone: "ok" | "error"; text: string } | null;
type TestResult = ReturnType<typeof summarizeTest> & { secret?: string };
type TestState = { id: string; query: string; phase: "run" } | { id: string; query: string; phase: "done"; result: TestResult };

// "Manage secrets" leaves this page for Secrets; the form's text waits here (not in a store: it is only for that round trip) and the
// dialog reopens on it when the page is back.
let keptForm: { target: DialogTarget; draft: Draft } | null = null;

const safeStorage = {
  get: (): string | null => {
    try {
      return localStorage.getItem(NOTICE_KEY);
    } catch {
      return null;
    }
  },
  set: (v: string) => {
    try {
      localStorage.setItem(NOTICE_KEY, v);
    } catch {
      /* a per-device nicety: the note just shows again */
    }
  },
};

function Label({ s }: { s: ResearchSource }) {
  return s.private ? (
    <span title="May receive project details. Agents use it but never quote it or name it.">
      <Pill tone="accent" icon={<Lock />}>
        Private
      </Pill>
    </span>
  ) : (
    <span title="Agents keep private project details out of what they send to it.">
      <Pill tone="neutral" border icon={<Globe />}>
        Outside
      </Pill>
    </span>
  );
}

export function ResearchSourcesCard({ onOpenSecrets }: {
  /** Open Settings → Secrets, with the add form on `name` when one is named. */
  onOpenSecrets: (name?: string) => void;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [list, setList] = useState<ResearchSource[]>([]);
  const [notices, setNotices] = useState<string[]>([]);
  const [hiddenKey, setHiddenKey] = useState<string | null>(() => safeStorage.get());
  const [saved, setSaved] = useState<Saved>(null);
  const [announce, setAnnounce] = useState("");
  const [test, setTest] = useState<TestState | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ open: boolean; target: DialogTarget; restored: Draft | null }>({ open: false, target: { mode: "add" }, restored: null });
  const [secretNames, setSecretNames] = useState<string[]>([]);

  const saving = useRef(false);
  // A save is in flight: every control that changes the list is disabled (a second change would otherwise be lost, since the contract is
  // one whole list per save). `focusBack` is what had focus when it started: a disabled control drops it, so it is handed back after.
  const [busy, setBusy] = useState(false);
  const focusBack = useRef<HTMLElement | null>(null);
  const startSave = () => {
    saving.current = true;
    focusBack.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setBusy(true);
  };
  const endSave = () => {
    saving.current = false;
    setBusy(false);
  };
  const testSeq = useRef(0);
  const listRef = useRef(list);
  listRef.current = list;
  const versionRef = useRef<string | undefined>(undefined); // the box's name for the list on screen; every save sends it back
  const refocus = useRef<{ id: string; dir: "up" | "down" } | null>(null);
  const menuAnchor = useRef<HTMLElement | null>(null);
  const menuPanel = useRef<HTMLDivElement>(null);
  const listEl = useRef<HTMLOListElement>(null);

  const rowEl = (id: string) => [...(listEl.current?.querySelectorAll<HTMLElement>("li[data-id]") ?? [])].find((li) => li.dataset.id === id) ?? null;

  /** `quiet`: keep what is on screen (the form, what the save said) while the list is read again. */
  const refresh = useCallback(async (quiet?: boolean) => {
    if (!quiet) setLoad({ kind: "loading" });
    try {
      const r = await window.api.researchSourcesList();
      if (!r || !Array.isArray(r.sources)) {
        setLoad({ kind: "unsupported" });
        return;
      }
      if (r.error) {
        setLoad({ kind: "error", message: r.error });
        return;
      }
      versionRef.current = r.version;
      setList(r.sources);
      setNotices(Array.isArray(r.notices) ? r.notices : []);
      setLoad({ kind: "ok" });
    } catch (e) {
      setLoad(isUnsupported(e) ? { kind: "unsupported" } : { kind: "error", message: errText(e) || "Couldn't reach the box." });
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // names of the shared secrets, for "Insert a secret" and the missing-secret check of a source just saved (never values)
  useEffect(() => {
    let live = true;
    Promise.resolve(window.api.secretsList(undefined, true))
      .then((all) => {
        if (live && Array.isArray(all)) setSecretNames([...new Set(all.filter((s) => s.scope === "shared").map((s) => s.key))]);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  // back from Secrets with a form half typed
  useEffect(() => {
    if (load.kind === "ok" && keptForm) {
      const k = keptForm;
      keptForm = null;
      setDialog({ open: true, target: k.target, restored: k.draft });
    }
  }, [load.kind]);

  // after a move, a control that went disabled (the list's end) must not strand focus: hand it to the other arrow
  useLayoutEffect(() => {
    if (busy) return; // disabled controls can't take focus yet
    const back = focusBack.current;
    focusBack.current = null;
    const r = refocus.current;
    refocus.current = null;
    if (r) {
      const li = rowEl(r.id);
      const same = li?.querySelector<HTMLButtonElement>(`.manta-research-move-${r.dir}`);
      const other = li?.querySelector<HTMLButtonElement>(`.manta-research-move-${r.dir === "up" ? "down" : "up"}`);
      (same && !same.disabled ? same : other)?.focus({ preventScroll: true });
      li?.scrollIntoView?.({ block: "nearest" });
    } else if (back?.isConnected && back !== document.activeElement && !back.hasAttribute("disabled")) back.focus({ preventScroll: true });
  }, [list, busy]);

  /** The whole list with the version it was made from. A list the box says is out of date is read again. */
  async function sendList(next: ResearchSource[]) {
    const version = versionRef.current;
    const r = await window.api.researchSourcesSave({ sources: next.map(toInput), ...(version ? { version } : {}) });
    if (r?.ok) versionRef.current = r.version;
    return r;
  }

  /** Send the whole list. On a refusal the list goes back; the user is told either way. */
  async function commit(next: ResearchSource[], what: string, ok: { announce: string }, after?: () => void): Promise<boolean> {
    if (saving.current) return false;
    startSave();
    const before = listRef.current;
    const beforeNotices = notices;
    setList(next);
    try {
      const r = await sendList(next);
      if (r?.ok) {
        setSaved({ tone: "ok", text: "Saved" });
        setAnnounce(ok.announce);
        setNotices([]); // the box clears the migration's notes on every save
        after?.();
        return true;
      }
      setList(before);
      setNotices(beforeNotices);
      if (r && !r.ok && r.stale) {
        await refresh(true);
        setSaved({ tone: "error", text: r.error });
      } else setSaved({ tone: "error", text: saveFailure(what, r && "error" in r ? r.error : undefined) });
      return false;
    } catch {
      setList(before);
      setNotices(beforeNotices);
      setSaved({ tone: "error", text: saveFailure(what, undefined) });
      return false;
    } finally {
      endSave();
    }
  }

  const move = async (s: ResearchSource, dir: -1 | 1) => {
    const next = moveSource(list, s.id, dir);
    if (!next) return;
    refocus.current = { id: s.id, dir: dir === -1 ? "up" : "down" };
    await commit(next, "the new order", { announce: moveAnnouncement(s.name, next.findIndex((x) => x.id === s.id) + 1, next.length) });
  };
  const toggle = (s: ResearchSource) =>
    commit(list.map((x) => (x.id === s.id ? { ...x, enabled: !x.enabled } : x)), "that change", { announce: `${s.name} ${s.enabled ? "off" : "on"}` });

  // ---- Test ----
  const runTest = async (s: ResearchSource, query: string) => {
    const seq = ++testSeq.current;
    setTest({ id: s.id, query, phase: "run" });
    let result: TestResult;
    try {
      const r: ResearchSourcesTestResult = await window.api.researchSourcesTest({ id: s.id, query });
      result = r ? summarizeTest(r, s.private) : { tone: "error", text: "The test couldn't run: the box didn't answer." };
    } catch {
      result = { tone: "error", text: "The test couldn't run: the box didn't answer." };
    }
    if (seq !== testSeq.current) return;
    const missing = result.tone === "error" ? s.missingSecrets.find((n) => result.text.includes(n)) : undefined;
    const shown: TestResult = missing ? { ...result, secret: missing } : result;
    setTest({ id: s.id, query, phase: "done", result: shown });
    setAnnounce(result.tone === "ok" ? `Test worked: ${s.name}` : `Test failed: ${s.name}`);
  };

  // ---- Add / Edit / Remove ----
  const openAdd = () => setDialog({ open: true, target: { mode: "add" }, restored: null });
  const openEdit = (s: ResearchSource) => setDialog({ open: true, target: { mode: "edit", source: s }, restored: null });
  const closeDialog = () => setDialog((d) => ({ ...d, open: false, restored: null }));

  /** What a saved form is, as a row the list can show before anything is asked again (secret NAMES only). */
  const rowFrom = (input: ResearchSourceInput, old: ResearchSource | undefined): ResearchSource => {
    const refs = [...new Set([...Object.values(input.env ?? {}), ...Object.values(input.headers ?? {})].flatMap((v) => [...v.matchAll(/\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}/g)].map((m) => m[1])))];
    return {
      id: input.id,
      builtin: false,
      enabled: input.enabled,
      private: input.private !== false,
      name: input.name ?? input.id,
      description: input.description ?? "",
      kind: input.command ? "command" : "url",
      ...(input.command ? { command: input.command } : {}),
      ...(input.url ? { url: input.url } : {}),
      ...(input.env ? { env: input.env } : {}),
      ...(input.headers ? { headers: input.headers } : {}),
      secretRefs: refs,
      missingSecrets: refs.filter((n) => !secretNames.includes(n)),
      addedBy: old?.addedBy ?? "user",
    };
  };
  const submitDialog = async (input: ResearchSourceInput): Promise<SubmitResult> => {
    if (saving.current) return { ok: false, error: "Another change is still saving; try again in a moment." };
    const old = list.find((s) => s.id === input.id);
    const row = rowFrom(input, old);
    // an edit keeps the row's place; an add goes to the top of the user's own sources
    const next = old ? list.map((s) => (s.id === input.id ? row : s)) : [row, ...list];
    saving.current = true;
    setBusy(true); // the dialog's own save: the page behind it waits too (focus returns to the dialog's opener when it closes)
    try {
      const r = await sendList(next);
      if (r?.ok) {
        setList(next);
        setNotices([]);
        setSaved({ tone: "ok", text: "Saved" });
        setAnnounce("Saved");
        return { ok: true };
      }
      if (r && !r.ok && r.stale) await refresh(true);
      return { ok: false, error: r && "error" in r ? r.error : "The box didn't accept it." };
    } catch {
      return { ok: false, error: "Couldn't save: the box didn't answer. What you typed is still here; try again." };
    } finally {
      endSave();
    }
  };
  const testDraft = async (input: ResearchSourceInput) => {
    const { enabled: _e, ...source } = input;
    const r = await window.api.researchSourcesTest({ source: { ...source, enabled: true }, query: "test" });
    const t = r ? summarizeTest(r, true) : { tone: "error" as const, text: "The test couldn't run: the box didn't answer." };
    return { tone: t.tone, text: t.text };
  };
  const confirmRemove = async () => {
    const s = list.find((x) => x.id === removeId);
    setRemoveId(null);
    if (!s) return;
    await commit(list.filter((x) => x.id !== s.id), "the removal", { announce: "Source removed" });
  };

  // ---- the ⋯ menu ----
  const menuRows = () => [...(menuPanel.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [])];
  useEffect(() => {
    if (!menuId) return;
    const rows = menuRows();
    rows.forEach((b, i) => (b.tabIndex = i === 0 ? 0 : -1));
    rows[0]?.focus();
  }, [menuId]);
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const rows = menuRows();
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => {
      rows.forEach((b, n) => (b.tabIndex = n === i ? 0 : -1));
      rows[i]?.focus();
    };
    if (e.key === "ArrowDown") (e.preventDefault(), go((at + 1) % rows.length));
    else if (e.key === "ArrowUp") (e.preventDefault(), go((at - 1 + rows.length) % rows.length));
    else if (e.key === "Home") (e.preventDefault(), go(0));
    else if (e.key === "End") (e.preventDefault(), go(rows.length - 1));
  };

  // ---------------- render ----------------
  const intro = <p className="m-0 mb-4 max-w-[68ch] text-body text-text-muted">{INTRO}</p>;
  if (load.kind === "loading") {
    return (
      <div>
        {intro}
        <div aria-busy="true" aria-label="Loading sources" data-testid="research-loading" className="flex flex-col">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex h-14 items-center gap-3 border-b border-border-subtle">
              <span className="h-4 w-4 rounded-xs bg-fill-active motion-safe:animate-pulse" />
              <span className="flex flex-col gap-2">
                <span className="h-2 w-24 rounded-xs bg-fill-active motion-safe:animate-pulse" />
                <span className="h-2 w-48 rounded-xs bg-fill-active motion-safe:animate-pulse" />
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  }
  if (load.kind === "unsupported") {
    return (
      <div>
        {intro}
        <Callout tone="info">
          <UpdateBoxNote text={OLDER_BOX} className="text-body text-text-muted" />
        </Callout>
      </div>
    );
  }
  if (load.kind === "error") {
    return (
      <div>
        {intro}
        <Callout tone="danger">
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <AlertTriangle size={16} aria-hidden="true" className="shrink-0 text-danger" />
            <p className="m-0 min-w-0 flex-1 break-words text-body text-text">
              <b>Couldn't load research sources.</b> {load.message}
            </p>
            <Button tone="default" onClick={() => void refresh()}>
              Try again
            </Button>
          </div>
        </Callout>
      </div>
    );
  }

  const mine = userSources(list);
  const full = mine.length >= SOURCES_LIMIT;
  const migratedNames = mine.filter((s) => s.addedBy === "migration").map((s) => s.name);
  const noticeKey = notices.join("\n");
  const showNotice = notices.length > 0 && hiddenKey !== noticeKey;
  const menuSource = list.find((s) => s.id === menuId) ?? null;
  const removing = list.find((s) => s.id === removeId) ?? null;

  return (
    <div>
      {intro}
      {showNotice && (
        <div data-testid="research-notice" role="note">
          <Callout tone="info">
            <div className="flex items-start gap-3">
              <Info size={16} aria-hidden="true" className="mt-[2px] shrink-0 text-accent-tx" />
              <div className="min-w-0 flex-1">
                {migratedNames.length > 0 && (
                  <p className="m-0">
                    <b>
                      {migratedNames.length} {migratedNames.length === 1 ? "source" : "sources"} moved here from the Architect:
                    </b>{" "}
                    {migratedNames.join(", ")}. Every agent can search them now.
                  </p>
                )}
                <ul className="m-0 mt-1 list-disc pl-5">
                  {notices.map((n) => (
                    <li key={n} className="break-words">
                      {n}
                    </li>
                  ))}
                </ul>
              </div>
              <IconButton label="Hide this note" icon={<X />} onClick={() => (safeStorage.set(noticeKey), setHiddenKey(noticeKey), setAnnounce("Note hidden on this device"))} />
            </div>
          </Callout>
        </div>
      )}
      {mine.length === 0 && (
        <div data-testid="research-empty" className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-dashed border-border px-4 py-3 text-body text-text-muted">
          <p className="m-0 min-w-[18rem] flex-1">
            <b>No sources of your own yet.</b> Add one to have agents search it first: a forum you’re a member of, your team’s wiki, an internal search. Agents already use the defaults below.
          </p>
          <Button tone="default" hook="manta-research-add" onClick={openAdd}>
            <Plus size={14} aria-hidden="true" />
            Add source
          </Button>
        </div>
      )}
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 id="research-list-h" className="m-0 text-micro font-semibold uppercase text-text-muted">
          Sources, in priority order
        </h3>
        <span className="text-meta text-text-faint">
          {mine.length} of {SOURCES_LIMIT} of your own
        </span>
        {mine.length > 0 && (
          <span className="ml-auto">
            <Button tone="default" hook="manta-research-add" disabled={full || busy} onClick={openAdd} title={full ? `At most ${SOURCES_LIMIT} sources of your own. Remove one to add another.` : undefined}>
              <Plus size={14} aria-hidden="true" />
              Add source
            </Button>
          </span>
        )}
        {full && (
          <span id="research-limit" className="basis-full text-right text-meta text-text-faint">
            At most {SOURCES_LIMIT} sources of your own. Remove one to add another.
          </span>
        )}
      </div>
      <div className="mb-3 flex flex-wrap gap-x-5 gap-y-1 text-meta text-text-faint">
        <span className="flex max-w-[44ch] items-start gap-2">
          <Pill tone="accent" icon={<Lock />}>
            Private
          </Pill>
          may receive project details; agents use it but never quote or name it.
        </span>
        <span className="flex max-w-[44ch] items-start gap-2">
          <Pill tone="neutral" border icon={<Globe />}>
            Outside
          </Pill>
          agents keep private project details out of what they send.
        </span>
      </div>
      <p role="status" data-testid="research-saved" data-tone={saved?.tone} className={`m-0 mb-2 min-h-4 text-meta ${saved?.tone === "error" ? "text-danger" : "text-ok"}`}>
        {saved?.text}
      </p>
      <p role="status" data-testid="research-announce" className="sr-only">
        {announce}
      </p>
      <ol ref={listEl} aria-labelledby="research-list-h" data-testid="research-list-busy" aria-busy={busy || undefined} className="m-0 list-none border-t border-border-subtle p-0 [&_button:disabled]:cursor-not-allowed [&_button:disabled]:opacity-50">
        {list.map((s, i) => {
          const parts = metaLine(s);
          const t = test?.id === s.id ? test : null;
          const edge = i === 0 ? "up" : i === list.length - 1 ? "down" : null;
          return (
            <li key={s.id} data-testid="research-source" data-id={s.id} data-name={s.name} className="border-b border-border-subtle">
              <div className="grid grid-cols-[1.75rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 py-3 max-[600px]:grid-cols-[1.75rem_minmax(0,1fr)]">
                <span data-testid="source-position" className="pt-px text-center font-mono text-meta text-text-muted">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={`text-body font-semibold ${s.enabled ? "text-text" : "text-text-faint"}`}>{s.name}</span>
                    <span className="font-mono text-meta text-text-faint">{s.id}</span>
                    <Label s={s} />
                  </div>
                  <p className={`m-0 mt-1 max-w-[70ch] text-label ${s.enabled ? "text-text-muted" : "text-text-faint"}`}>{s.description}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-text-faint">
                    {parts.map((p, n) => (
                      <span key={n} className="inline-flex items-center gap-1">
                        {n > 0 && <span aria-hidden="true">·</span>}
                        <span className={`${p.mono ? "break-all font-mono" : ""} ${p.warn ? "font-medium text-warn" : ""}`}>
                          {p.warn && <AlertTriangle size={12} aria-hidden="true" className="mr-1 inline" />}
                          {p.text}
                        </span>
                        {p.secret && (
                          <button type="button" className="font-medium text-accent-tx hover:underline" onClick={() => onOpenSecrets(p.secret)}>
                            Add it in Secrets
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-1 max-[600px]:col-start-2">
                  <Button tone="default" ariaLabel={`Test ${s.name}`} onClick={() => void runTest(s, t?.query ?? "test")}>
                    Test
                  </Button>
                  <span data-move="up-wrap" className="[&_button:disabled]:opacity-40">
                    <IconButton label={`Move ${s.name} up`} icon={<ArrowUp />} disabled={busy || edge === "up"} onClick={() => void move(s, -1)} hook="manta-research-move-up" />
                  </span>
                  <span data-move="down-wrap" className="[&_button:disabled]:opacity-40">
                    <IconButton label={`Move ${s.name} down`} icon={<ArrowDown />} disabled={busy || edge === "down"} onClick={() => void move(s, 1)} hook="manta-research-move-down" />
                  </span>
                  {s.builtin ? (
                    <span data-testid="source-menu-slot" aria-hidden="true" className="inline-block w-6" />
                  ) : (
                    <IconButton
                      label={`More for ${s.name}`}
                      icon={<MoreHorizontal />}
                      ariaHaspopup="menu"
                      disabled={busy}
                      ariaExpanded={menuId === s.id}
                      hook="manta-research-menu-trigger"
                      onClick={() => {
                        menuAnchor.current = rowEl(s.id)?.querySelector<HTMLElement>(".manta-research-menu-trigger") ?? null;
                        setMenuId((cur) => (cur === s.id ? null : s.id));
                      }}
                    />
                  )}
                  <Toggle checked={s.enabled} disabled={busy} ariaLabel={`Search ${s.name}`} onChange={() => void toggle(s)} />
                </div>
                {t && (
                  <div data-testid="source-test" className="col-span-full col-start-2 mt-2 flex flex-wrap items-center gap-2 rounded-md bg-bg-elev px-3 py-2 text-label max-[600px]:col-start-2">
                    <label htmlFor={`tq-${s.id}`} className="text-text-faint">
                      Query
                    </label>
                    <input
                      id={`tq-${s.id}`}
                      aria-label="Test query"
                      type="text"
                      value={t.query}
                      disabled={t.phase === "run"}
                      className="h-8 w-[16ch] rounded-md border border-border-strong bg-bg-soft px-2 text-label text-text"
                      onChange={(e) => setTest({ ...t, query: e.target.value } as TestState)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void runTest(s, t.query);
                      }}
                    />
                    <Button tone="default" disabled={t.phase === "run"} onClick={() => void runTest(s, t.query)}>
                      Run again
                    </Button>
                    <Button tone="ghost" onClick={() => (testSeq.current++, setTest(null))}>
                      Close
                    </Button>
                    {t.phase === "run" && (
                      <div className="flex basis-full items-start gap-2 text-text-muted">
                        <MantaLoader size="inline" />
                        <span>Searching “{t.query}”… this can take up to a minute.</span>
                      </div>
                    )}
                    {t.phase === "done" && (
                      <div className={`flex basis-full flex-col gap-2 break-words ${t.result.tone === "ok" ? "text-ok" : "text-danger"}`}>
                        <span>
                          {t.result.text}
                          {"secret" in t.result && t.result.secret && (
                            <>
                              {" "}
                              <button type="button" className="font-medium text-accent-tx hover:underline" onClick={() => onOpenSecrets((t.result as { secret?: string }).secret)}>
                                Add it in Secrets
                              </button>
                            </>
                          )}
                        </span>
                        {t.result.tone === "ok" && t.result.sample && (
                          <pre data-testid="source-sample" aria-label="Sample of the answer, first 200 characters, not saved" className="m-0 whitespace-pre-wrap border-l-2 border-border pl-2 font-mono text-meta text-text-faint">
                            {t.result.sample}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      <Dropdown
        open={menuSource != null}
        onClose={() => setMenuId(null)}
        anchorRef={menuAnchor as React.RefObject<HTMLElement>}
        panelRef={menuPanel}
        onKeyDown={onMenuKey}
      >
        <MenuItem
          onSelect={() => {
            const s = menuSource;
            setMenuId(null);
            if (s) openEdit(s);
          }}
        >
          Edit…
        </MenuItem>
        <MenuItem
          variant="danger"
          onSelect={() => {
            const s = menuSource;
            setMenuId(null);
            if (s) setRemoveId(s.id);
          }}
        >
          Remove…
        </MenuItem>
      </Dropdown>

      <ResearchSourceDialog
        open={dialog.open}
        target={dialog.target}
        restored={dialog.restored}
        takenIds={mine.map((s) => s.id)}
        secretNames={secretNames}
        onSubmit={submitDialog}
        onTest={testDraft}
        onClose={closeDialog}
        onManageSecrets={(draft) => {
          keptForm = { target: dialog.target, draft };
          closeDialog();
          onOpenSecrets(undefined);
        }}
      />
      <RemoveDialog name={removing?.name ?? ""} open={removing != null} onClose={(remove) => (remove ? void confirmRemove() : setRemoveId(null))} />
    </div>
  );
}

// "Remove “Team wiki”?" — a native modal <dialog> (guide `dialog`, like StopTaskDialog): Cancel is the focused choice, so a stray
// Enter or Esc leaves the source alone. Which button closed it is read from `returnValue` ("" = Escape = just close).
function RemoveDialog({ name, open, onClose }: { name: string; open: boolean; onClose: (remove: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    else if (!open && dlg.open) dlg.close();
  }, [open]);
  useEffect(() => {
    ref.current?.querySelector("button")?.setAttribute("autofocus", "");
  }, []);
  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    const onNativeClose = () => {
      const chosen = dlg.returnValue;
      dlg.returnValue = "";
      if (!openRef.current) return;
      onCloseRef.current(chosen === "remove");
    };
    dlg.addEventListener("close", onNativeClose);
    return () => dlg.removeEventListener("close", onNativeClose);
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="research-remove-h"
      data-testid="remove-dialog"
      className="m-auto w-[min(420px,calc(100vw-32px))] rounded-lg border border-border bg-bg-soft p-5 text-text [overscroll-behavior:contain] backdrop:overflow-hidden backdrop:bg-black/45 backdrop:[overscroll-behavior:contain]"
    >
      <h1 id="research-remove-h" className="m-0 mb-2 text-body font-semibold text-text">
        Remove “{name}”?
      </h1>
      <p className="m-0 mb-2 text-label text-text-muted">
        Agents stop searching it. What they already learned from it stays in the research library. Its command and settings are deleted; the secret it uses stays in Secrets.
      </p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button tone="ghost" onClick={() => ref.current?.close("cancel")}>
          Cancel
        </Button>
        <Button tone="danger" onClick={() => ref.current?.close("remove")}>
          Remove
        </Button>
      </div>
    </dialog>
  );
}
