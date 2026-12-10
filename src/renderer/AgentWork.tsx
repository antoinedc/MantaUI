// The sidebar's "Agent work · N" line (consolidated work, phase 1): live work that started from a chat — a background task, a
// subagent, a routine run, an agent's conversation — is not a row of its own. It is counted here, under the chat that started it, as
// one folded line (a native <details>, closed by default). Opened, each item shows what it is (its plain title, never a slug),
// which agent runs it, how long it has run and on which model, and Open, which opens its session the way a row would.
//
// Native <details>/<summary> (modern-web-guidance `accordion`): no heading inside the summary, no arrow-key handling or roving
// tabindex of our own, the open state is the element's own and is mirrored into the caller's per-row state only so it survives a
// re-render (it is kept for as long as the app runs).

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { SessionDot } from "./SessionRow";
import { nowMs, useAgeTick } from "./clock";
import { formatTimerDuration } from "./chatUtils";
import { useTaskModelLabel } from "./taskModel";

/** What one live item shows: resolved by the sidebar from the tree node, the job record and the box's status rollup. */
export type AgentWorkItem = {
  key: string;
  title: string;
  agent: string | null;
  startedAt: number | null;
  /** "provider/model" as the box records it, if it knows. */
  model: string | null;
  /** The item is waiting on an answer (the dot is the attention one, not the running one). */
  attention: boolean;
};

function Item({ item, opening, onOpen }: { item: AgentWorkItem; opening: boolean; onOpen: () => Promise<void> }) {
  useAgeTick();
  const model = useTaskModelLabel(item.model);
  // The press awaits the open and keeps the button disabled meanwhile; a failure is reported by the opener (a toast), never dropped here.
  const [pending, setPending] = useState(false);
  const busy = opening || pending;
  const meta = [item.agent, item.startedAt != null ? formatTimerDuration(nowMs() - item.startedAt) : null, model].filter((x): x is string => !!x);
  return (
    <li data-testid="agent-work-item" data-key={item.key} className="flex min-h-[var(--row-h)] items-center gap-2 px-[var(--row-px)] py-[var(--row-py)]">
      <SessionDot status={item.attention ? "att" : "run"} title={item.attention ? "Waiting for an answer" : "Working"} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-label font-medium text-text-muted" title={item.title}>
          {item.title}
        </span>
        {meta.length > 0 && (
          <span data-testid="agent-work-meta" className="block truncate text-micro text-text-faint">
            {meta.join(" · ")}
          </span>
        )}
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setPending(true);
          try {
            await onOpen();
          } finally {
            setPending(false);
          }
        }}
        title={`Open ${item.title}`}
        className="shrink-0 rounded-md border border-border px-2 py-[2px] text-micro font-medium text-text-muted outline-none hover:bg-fill-hover hover:text-text focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
      >
        {busy ? "Opening…" : "Open"}
      </button>
    </li>
  );
}

export function AgentWorkLine({
  items,
  open,
  onToggle,
  isOpening,
  onOpenItem,
}: {
  items: ReadonlyArray<AgentWorkItem>;
  open: boolean;
  onToggle: (open: boolean) => void;
  isOpening: (key: string) => boolean;
  onOpenItem: (key: string) => Promise<void>;
}) {
  if (items.length === 0) return null;
  return (
    <details
      data-testid="agent-work"
      open={open}
      onToggle={(e) => {
        if (e.currentTarget.open !== open) onToggle(e.currentTarget.open);
      }}
      className="group mb-1 pl-[26px] [&>summary::-webkit-details-marker]:hidden"
    >
      <summary
        data-testid="agent-work-summary"
        className="flex min-h-[var(--row-h)] cursor-pointer list-none items-center gap-2 rounded-md px-[var(--row-px)] py-[var(--row-py)] text-label font-medium text-text-faint outline-none hover:bg-fill-hover hover:text-text focus-visible:ring-2 focus-visible:ring-accent"
      >
        <ChevronRight size={11} aria-hidden="true" className="shrink-0 transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none group-open:rotate-90" />
        <span>Agent work · {items.length}</span>
        <SessionDot status={items.some((i) => i.attention) ? "att" : "run"} />
      </summary>
      <ul className="m-0 list-none p-0" aria-label="Agent work">
        {items.map((it) => (
          <Item key={it.key} item={it} opening={isOpening(it.key)} onOpen={() => onOpenItem(it.key)} />
        ))}
      </ul>
    </details>
  );
}
