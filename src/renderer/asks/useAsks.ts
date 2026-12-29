// The state of the list and of the line opened in place of the conversation. App owns the views; `project` is the slug while its Conversation tab is on screen.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AskCard, AskLine, AsksList } from "../../shared/askTypes";
import { requestScrollToQuestion } from "../chatUtils";
import { useStore } from "../store";
import { askRows, holdDone, type AskRow, type MainAsks } from "./model";

export type OpenedLine = { line: AskLine; project: string; uploadProject: string | null };

const errText = (e: unknown) => String((e as Error)?.message ?? e);

export function useAsks({ project, uploadProject, showWhere, showCard }: {
  project: string | null;
  /** The main conversation's workspace: where files attached in a line are uploaded. */
  uploadProject: string | null;
  showWhere: (project: string, from: { sessionId: string; messageId: string }) => Promise<void>;
  /** The conversation that shows a card no line shows. */
  showCard: (project: string, at: AskCard["open"]) => Promise<void>;
}) {
  const toast = useStore((s) => s.pushAppToast);
  const fail = useCallback((message: string) => toast({ tone: "error", message }), [toast]);
  const [read, setRead] = useState<{ project: string; list: AsksList } | null>(null);
  const [wanted, setWanted] = useState<{ project: string; id: string } | null>(null);
  const [visited, setVisited] = useState<OpenedLine[]>([]);
  const shownDone = useRef(new Set<string>());
  const seenSent = useRef(new Set<string>());
  const failed = useRef(false);

  useEffect(() => {
    if (!project) return;
    let live = true;
    let latest = 0;
    const load = async () => {
      const mine = ++latest;
      try {
        const list = await window.api.asksList({ project });
        if (!live || mine !== latest) return;
        failed.current = false;
        setRead({ project, list });
      } catch (e) {
        // The last list stays and the conversation is untouched; the failure is said once until a read works again.
        if (!live || mine !== latest || failed.current) return;
        failed.current = true;
        fail(errText(e));
      }
    };
    void load();
    const off = window.api.onAsksChanged?.((p) => {
      if (p.project === project) void load();
    });
    // What changed while the box wasn't connected was announced to nobody.
    const offStream = window.api.onStreamEvent?.((ev) => {
      if (ev.sub === "resync") void load();
    });
    return () => {
      live = false;
      off?.();
      offStream?.();
      // the visit is over: its done lines move on, and the line that was open is closed
      shownDone.current.clear();
      seenSent.current.clear();
      setWanted((w) => (w?.project === project ? null : w));
    };
  }, [project, fail]);

  const list = read && read.project === project && read.list?.enabled ? read.list : null;
  const asks = list ? holdDone(list.asks, shownDone.current) : [];
  for (const a of asks) if (a.state === "done") shownDone.current.add(a.id);
  const openLine = wanted && wanted.project === project ? (asks.find((a) => a.id === wanted.id && !a.open.messageId) ?? null) : null;
  const openId = openLine?.id ?? null;

  // A line that has been opened keeps its panel (and so its unsent text), with the newest data of it.
  useEffect(() => {
    if (!openLine || !project) return;
    setVisited((v) => {
      const old = v.find((o) => o.line.id === openLine.id);
      if (old && JSON.stringify(old.line) === JSON.stringify(openLine)) return v;
      const next = { line: openLine, project, uploadProject: old?.uploadProject ?? uploadProject };
      return old ? v.map((o) => (o === old ? next : o)) : [...v, next];
    });
  }, [openLine, project, uploadProject]);

  const seen = useCallback(
    (id: string) => {
      if (seenSent.current.has(id)) return;
      seenSent.current.add(id);
      window.api.asksSeen({ ask: id }).catch((e: unknown) => {
        seenSent.current.delete(id);
        fail(errText(e));
      });
    },
    [fail],
  );
  const openUnseen = openLine?.state === "done" && !openLine.seen ? openLine.id : null;
  useEffect(() => {
    if (openUnseen) seen(openUnseen);
  }, [openUnseen, seen]);

  const focusing = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(focusing.current), []);
  const back = useCallback(() => {
    if (!openId) return;
    setWanted(null);
    // after the main conversation has taken the focus it takes on coming back
    clearTimeout(focusing.current);
    focusing.current = setTimeout(() => {
      const row = document.querySelector<HTMLElement>(`[data-ask-row="${openId}"]`);
      row?.focus({ preventScroll: true });
      if (row && document.activeElement !== row) document.querySelector<HTMLElement>(".asks-bar-btn")?.focus();
    }, 60);
  }, [openId]);

  /** The main conversation of a project, at one of its messages. */
  const show = useCallback(
    (p: string, from: { sessionId: string; messageId: string }) => {
      setWanted(null);
      showWhere(p, from).catch((e: unknown) => fail(errText(e)));
    },
    [showWhere, fail],
  );

  const open = useCallback(
    (line: AskLine) => {
      if (!project) return;
      const { sessionId, messageId } = line.open;
      if (!messageId) return setWanted({ project, id: line.id });
      // done on the spot: the main conversation, at its message
      show(project, { sessionId, messageId });
    },
    [project, show],
  );

  const openRow = useCallback(
    (row: AskRow) => {
      if ("runs" in row) return open(row);
      if (!project) return;
      if (row.open.sessionId) requestScrollToQuestion(row.open.sessionId, row.id);
      if (row.open.ask && asks.some((a) => a.id === row.open.ask)) return setWanted({ project, id: row.open.ask });
      setWanted(null);
      showCard(project, row.open).catch((e: unknown) => fail(`Couldn’t open “${row.title}”: ${errText(e)}`));
    },
    [project, open, asks, showCard, fail],
  );

  /** A notification leads here: the line opens once that project's list is read. */
  const openIn = useCallback((p: string, id: string) => setWanted({ project: p, id }), []);

  // Escape goes back from anywhere in the line or the list, unless something else took the key (a menu, a suggestion list, a recording).
  useEffect(() => {
    if (!openId) return;
    let overlay = false;
    const before = () => {
      overlay = !!document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]');
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || overlay) return;
      const t = e.target as Element;
      if (t !== document.body && !t.closest("[data-asks-region]")) return;
      e.preventDefault();
      back();
    };
    window.addEventListener("keydown", before, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", before, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [openId, back]);

  const rows = askRows(asks, list?.cards);
  const on = rows.length > 0;
  // One object per read of the list, so the main conversation isn't handed a new one on every render.
  const openRef = useRef(open);
  openRef.current = open;
  const openStable = useCallback((line: AskLine) => openRef.current(line), []);
  // A card alone leaves the conversation as it is: only lines are followed in the list instead of in the conversation.
  const hasLines = asks.length > 0;
  const main = useMemo<MainAsks | undefined>(
    () => (hasLines && list ? { lines: holdDone(list.asks, shownDone.current), filed: list.filed, finishes: list.finishes, open: openStable } : undefined),
    [hasLines, list, openStable],
  );

  return { on, main, finishes: list?.finishes, asks, rows, openId, openLine, visited, open, openRow, openIn, show, back, seen };
}
