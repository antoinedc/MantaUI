// Settings → Servers (#486): the user's own servers — list them, add one with a command, remove one. Desktop only.
//
// Design: docs/screens/servers/ (the mockup wins on looks and wording), as changed by
// docs/reviews/2026-12-26-dev-brief-own-servers-pr3.md. The box is the only source of state: the page reads the list on
// `servers.changed` and every 30 s while it is open, and the Add panel follows the list (`follow`, serversView.ts).

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import type { ServerRow, ServersList } from "../../shared/servers";
import { Button } from "../Button";
import { Callout } from "../Callout";
import { isUnknownChannelError } from "../chatUtils";
import { UpdateBoxNote } from "../components/UpdateBoxNote";
import { AddPanel, CleanupDialog, RemoveDialog, ServerListRow, type PanelState } from "./ServersParts";
import { WHY_NOT, doneText, follow, serverTime, type Watch } from "./serversView";

const POLL_MS = 30_000;
const LEAD =
  "Handed-off tasks that use a Claude model can run on servers of your own. Manta gives each one to the server with the most room, or to your box when none has any. Chats, routines and other models stay on your box.";
const NO_ANSWER = "the box didn’t answer.";

/** `hidden`: announced only — the Add panel already shows it. */
type Said = { text: string; bad?: boolean; hidden?: boolean } | null;
type FocusWish = { to: "add" } | { to: "heading" } | { to: "row"; id: string };

export function ServersCard() {
  const [list, setList] = useState<ServersList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [older, setOlder] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const [panel, setPanelState] = useState<PanelState | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const [cleanup, setCleanup] = useState<{ open: boolean; name: string; added?: string; command: string }>({ open: false, name: "", command: "" });

  const alive = useRef(true);
  const listRef = useRef<ServersList | null>(null);
  const panelRef = useRef<PanelState | null>(null);
  const reads = useRef(0);
  const mints = useRef(0);
  const watches = useRef(new Map<string, Watch>());
  /** Removals the box has begun: the row going is their end. */
  const pending = useRef(new Set<string>());
  /** Removed without contact: the answer already said how that ended. */
  const byHand = useRef(new Set<string>());
  const askedRef = useRef<ServerRow | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const addWrap = useRef<HTMLSpanElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const wish = useRef<FocusWish | null>(null);
  const lastFocus = useRef<{ el: Element; rowId?: string; inPanel: boolean } | null>(null);

  const setPanel = useCallback((next: PanelState | null) => {
    panelRef.current = next;
    setPanelState(next);
  }, []);

  /** A new Add command. `stopped`: the server whose setup just stopped; `renewed`: the earlier command ran out. */
  const mint = useCallback(
    async ({ stopped, renewed = false }: { stopped?: string; renewed?: boolean } = {}) => {
      const mine = ++mints.current;
      setPanel({ phase: "loading", stopped });
      let next: PanelState;
      try {
        const r = await window.api.serversAddCommand();
        if (mine !== mints.current || !alive.current) return;
        if ("ok" in r) next = { phase: "error", message: r.message, stopped };
        else {
          const knownIds = new Set(listRef.current?.servers.map((s) => s.id));
          watches.current.set(r.addId, { addId: r.addId, expiresAt: r.expiresAt, knownIds, seen: null });
          next = { phase: "command", addId: r.addId, command: r.command, expiresAt: r.expiresAt, tailnetOnly: r.tailnetOnly, renewed, stopped };
        }
      } catch (e) {
        console.warn("[servers] no Add command:", e);
        if (mine !== mints.current || !alive.current) return;
        next = { phase: "error", message: `Couldn’t get a command: ${NO_ANSWER}`, stopped };
      }
      setPanel(next);
    },
    [setPanel],
  );

  const closePanel = useCallback(() => {
    mints.current++;
    setPanel(null);
    wish.current = { to: "add" };
  }, [setPanel]);

  /** A new list: tell what ended since the last one. */
  const apply = useCallback(
    (next: ServersList) => {
      const ids = new Set(next.servers.map((s) => s.id));
      for (const was of listRef.current?.servers ?? []) {
        if (ids.has(was.id) || byHand.current.has(was.id)) continue;
        const begun = pending.current.delete(was.id);
        if (!begun && was.state !== "removing") continue;
        const clean = begun || was.since === undefined;
        setSaid({ text: `${was.name} was removed.${clean ? " Nothing of Manta is left on it." : ""}` });
      }
      for (const s of next.servers) if (s.reason === "clean_failed") pending.current.delete(s.id);

      listRef.current = next;
      setList(next);
      if (!next.canAdd && panelRef.current) setPanel(null); // no command can work: the reason shows beside the button

      for (const watch of [...watches.current.values()]) {
        const now = follow(watch, next);
        const shown = panelRef.current?.phase === "command" && panelRef.current.addId === watch.addId;
        if (now.kind === "setting-up") watch.seen = { name: now.name, again: now.again };
        else if (now.kind === "waiting") {
          if (!shown && Date.now() >= watch.expiresAt) watches.current.delete(watch.addId);
        } else {
          watches.current.delete(watch.addId);
          if (now.kind === "done") {
            if (shown) closePanel();
            setSaid({ text: doneText(now), bad: now.unsafe });
          } else if (now.kind === "stopped") {
            setSaid({ text: `The setup on ${now.name} stopped. Its terminal says why.`, bad: true, hidden: shown });
            if (shown) void mint({ stopped: now.name }); // the used command is dead: the panel shows the next one (or why not)
          }
        }
      }
    },
    [closePanel, mint, setPanel],
  );

  const load = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const r = await window.api.serversList();
      if (mine !== reads.current || !alive.current) return;
      if ("ok" in r) return setLoadError(r.message);
      setLoadError(null);
      setOlder(false);
      apply(r);
    } catch (e) {
      if (mine !== reads.current || !alive.current) return;
      if (isUnknownChannelError(e instanceof Error ? e.message : String(e))) return setOlder(true);
      console.warn("[servers] the list could not be read:", e);
      setLoadError(`The box didn’t answer.`);
    }
  }, [apply]);

  // the list is read while the page is open, and only then
  useEffect(() => {
    alive.current = true;
    void load();
    const off = window.api.onServersChanged(() => void load());
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      alive.current = false;
      off();
      clearInterval(timer);
    };
  }, [load]);

  const watch = panel?.phase === "command" ? watches.current.get(panel.addId) : undefined;
  const followed = watch && list ? follow(watch, list) : null;
  const joining = followed?.kind === "setting-up" ? followed : null;

  // a command that runs out while the panel shows it is replaced; with the panel closed none is made
  const shownId = panel?.phase === "command" && !joining ? panel.addId : null;
  useEffect(() => {
    if (!shownId) return;
    const expiresAt = watches.current.get(shownId)?.expiresAt ?? 0;
    const timer = setTimeout(
      async () => {
        await load(); // it may have been used just now
        const now = panelRef.current;
        if (now?.phase === "command" && now.addId === shownId && !watches.current.get(shownId)?.seen) await mint({ renewed: true });
      },
      Math.max(expiresAt - Date.now(), POLL_MS), // (never in a tight loop, should this computer's clock be ahead)
    );
    return () => clearTimeout(timer);
  }, [shownId, load, mint]);

  // Escape closes the panel, not all of Settings (unless a dialog is up: it owns the key)
  const open = panel !== null;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (Array.from(document.querySelectorAll('[role="dialog"]')).some((d) => !d.contains(root.current))) return;
      e.preventDefault();
      e.stopPropagation();
      closePanel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, closePanel]);

  const addButton = () => addWrap.current?.querySelector("button");
  const rowName = (id: string) =>
    Array.from(root.current?.querySelectorAll<HTMLElement>("[data-server-id]") ?? [])
      .find((r) => r.dataset.serverId === id)
      ?.querySelector<HTMLElement>("[data-server-name]");

  // a redraw that takes away the focused control never drops the focus
  useLayoutEffect(() => {
    const last = lastFocus.current;
    if (cleanup.open || !last || last.el.isConnected || document.activeElement !== document.body) return;
    lastFocus.current = null;
    if (last.inPanel && heading.current) heading.current.focus();
    else ((last.rowId ? rowName(last.rowId) : null) ?? addButton())?.focus();
  });
  useEffect(() => {
    const w = wish.current;
    if (!w) return;
    const target = w.to === "add" ? addButton() : w.to === "heading" ? heading.current : (rowName(w.id) ?? addButton());
    if (!target) return;
    wish.current = null;
    target.focus();
  });

  const toggleAdd = () => {
    if (panelRef.current) return closePanel();
    setSaid(null);
    wish.current = { to: "heading" };
    void mint();
  };

  const names = list?.servers.map((s) => s.name) ?? [];
  const addedIfTwin = (s: ServerRow) => (names.filter((n) => n === s.name).length > 1 ? serverTime(s.addedAt, Date.now()) : undefined);
  const askedNow = asking ? list?.servers.find((s) => s.id === asking) : undefined;
  if (askedNow) askedRef.current = askedNow; // (kept while the dialog fades out)
  const asked = askedRef.current;

  const remove = async (server: ServerRow) => {
    const added = addedIfTwin(server);
    const { id, name } = server;
    setAsking(null);
    setSaid(null);
    wish.current = { to: "row", id };
    setRemoving((r) => new Set(r).add(id));
    const failed = (why: string) => setSaid({ text: `Couldn’t remove ${name}${why}`, bad: true });
    try {
      const r = await window.api.serversRemove(id);
      if (r.ok === false) failed(`. ${r.message}`);
      else if (r.cleanupCommand) {
        byHand.current.add(id);
        wish.current = null; // the dialog takes the focus; Done sends it to Add server
        setSaid({ text: `${name} was removed.` });
        setCleanup({ open: true, name, added, command: r.cleanupCommand });
      } else if (listRef.current?.servers.some((s) => s.id === id)) pending.current.add(id);
      else setSaid({ text: `${name} was removed. Nothing of Manta is left on it.` });
    } catch (e) {
      console.warn("[servers] remove failed:", e);
      failed(`: ${NO_ANSWER} Try again.`);
    }
    await load();
    setRemoving((r) => new Set([...r].filter((x) => x !== id)));
  };

  const cant = list && !list.canAdd ? WHY_NOT[list.whyNot ?? "no_address"] : null;
  const empty = list !== null && !list.servers.length && !panel;
  const addControl = (
    <span ref={addWrap}>
      <Button tone={panel ? "default" : "primary"} onClick={toggleAdd} disabled={!!cant} ariaExpanded={!!panel} describedBy={cant ? "servers-cant" : undefined} hook="manta-servers-add">
        <Plus size={14} aria-hidden="true" />
        Add server
      </Button>
    </span>
  );

  return (
    <div
      ref={root}
      className="space-y-3"
      onFocusCapture={(e) => {
        const el = e.target as Element;
        if (!root.current?.contains(el)) return; // (a dialog's own controls: it gives the focus back itself)
        lastFocus.current = { el, rowId: el.closest<HTMLElement>("[data-server-id]")?.dataset.serverId, inPanel: !!el.closest(".manta-servers-panel") };
      }}
    >
      <p className="max-w-[68ch] text-body text-text-muted">{LEAD}</p>

      {older && (
        <Callout tone="info">
          <UpdateBoxNote className="" />
        </Callout>
      )}
      {!older && loadError && (
        <Callout tone="danger">
          <div role="alert" className="flex items-center justify-between gap-3 text-text">
            <span>
              <b className="font-medium">Couldn’t load your servers.</b> {loadError}
            </span>
            <Button tone="default" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        </Callout>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
        <p role="status" className={said && !said.hidden ? `min-w-0 flex-[1_1_260px] text-label ${said.bad ? "text-danger" : "text-ok"}` : "sr-only"}>
          {said?.text ?? ""}
        </p>
        {list && !older && !empty && (
          <>
            {cant && (
              <p id="servers-cant" className="min-w-0 flex-[1_1_260px] text-meta text-text-muted">
                {cant}
              </p>
            )}
            <span className="ml-auto">{addControl}</span>
          </>
        )}
      </div>

      {!older && panel && <AddPanel panel={panel} joining={joining} headingRef={heading} onClose={closePanel} onRetry={() => void mint({ stopped: panel.stopped })} />}

      {!older && !list && !loadError && (
        <ul className="wm-card" aria-busy="true" aria-label="Loading servers">
          {[0, 1].map((i) => (
            <li key={i}>
              <span className="mb-3 block h-2 w-36 rounded-xs bg-fill-active motion-safe:animate-pulse" />
              <span className="block h-2 w-72 rounded-xs bg-fill-active motion-safe:animate-pulse" />
            </li>
          ))}
        </ul>
      )}
      {!older && empty && (
        <div className="wm-card">
          <div className="text-center">
            {cant ? (
              <p id="servers-cant" className="mx-auto mb-4 mt-4 max-w-[52ch] text-body text-text-muted">
                {cant}
              </p>
            ) : (
              <p className="mx-auto mb-4 mt-4 max-w-[52ch] text-body text-text-muted">No servers yet. Tasks run on your box.</p>
            )}
            <div className="mb-4">{addControl}</div>
          </div>
        </div>
      )}
      {!older && list && list.servers.length > 0 && (
        <ul className="wm-card" aria-label="Your servers">
          {list.servers.map((s) => (
            <ServerListRow key={s.id} server={s} twin={addedIfTwin(s) !== undefined} removing={removing.has(s.id)} onRemove={() => setAsking(s.id)} />
          ))}
        </ul>
      )}

      {asked && <RemoveDialog open={!!askedNow} server={asked} added={addedIfTwin(asked)} onConfirm={() => void remove(asked)} onCancel={() => setAsking(null)} />}
      <CleanupDialog
        open={cleanup.open}
        name={cleanup.name}
        added={cleanup.added}
        command={cleanup.command}
        onDone={() => {
          setCleanup((c) => ({ ...c, open: false }));
          wish.current = { to: "add" };
        }}
      />
    </div>
  );
}
