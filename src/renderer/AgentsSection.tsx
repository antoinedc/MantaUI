// The sidebar's Agents section (agent screens spec §1.1): the Needs you and Fleet rows, a New agent button and one row per agent
// on the box.
//
//  - Needs you and Fleet open their own pages. Needs you carries ONE red number — the decisions waiting on the user — or, when only
//    optional questions are open, a small blue dot; Fleet carries the number of tasks in progress (a plain number, not an alert).
//  - Manta (the lead) is a disclosure: its row opens its NEWEST conversation, the chevron lists the three newest (newest first, each with
//    the project of the tasks it started as a muted label), then "All N conversations" (lists every one inline; the row then reads
//    "Show less") and "New conversation". Closed, the row carries ONE roll-up dot — the most urgent of its conversations'. Manta's chats
//    outside any project live only here: the rail hides the agents' "manta-agents" tmux session.
//  - Every OTHER agent row opens that agent's PROFILE; its existing conversations are read from the profile's Conversations tab. A
//    specialist has no conversation list, "Conversations" row or "New conversation" here (consolidated work, phase 1).
//  - New agent opens a new-chat draft with Manta, "Create an agent that " typed, in the active project. Nothing is created
//    until the user sends it; the old name-and-description dialog is gone.
//
// Every control here does something visible: a page opens, a draft opens. An invalid agent's row still opens (its profile says
// what is wrong) and carries its error as the tooltip.

import { useEffect, useId, useState } from "react";
import { ChevronRight, Inbox, LayoutGrid, Plus } from "lucide-react";
import type { AgentConversation, AgentInfo } from "../shared/types";
import { Button } from "./Button";
import { agentInitial, leadAgent } from "./agentDispatch";
import { conversationProject, conversationState, conversationTitle, rollUp, sidebarConversations, conversationsOf, type ConversationState } from "./agentConversations";
import type { AgentsView } from "./agents/agentsView";
import { formatAge } from "./chatUtils";
import { nowMs, useAgeTick } from "./clock";
import { openNewAgentDraft } from "./newAgentDraft";
import { usePackageAgents } from "./packageAgents";
import { dotFor } from "./rowStatus";
import { ROW_SELECTED, SessionDot, SessionRow, type SessionStatus } from "./SessionRow";
import type { WindowStatusUI } from "./store";
import { Tag } from "./Tag";

export const ROW_CLASS =
  "group relative z-[1] flex w-full items-center gap-2 rounded-md min-h-[var(--row-h)] px-[var(--row-px)] py-[var(--row-py)] text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1";

/** Manta's one conversation (live feedback, phase 3), carried on the agents' workspace entry: the lead's row opens it, wears its dot, and lists no conversations. */
export type MantaConversationRow = {
  /** The conversation's own dot (the box decides it). */
  dot: { variant: SessionStatus; title: string };
  /** The conversation's window is the one on screen. */
  selected: boolean;
  /** The box is making its window: the row ignores presses until it answers. */
  opening: boolean;
  /** Open the conversation. Reports its own failure. */
  onOpen: () => void;
};

function AgentRow({ agent, selected, onOpen, conversation }: { agent: AgentInfo; selected: boolean; onOpen: () => void; conversation?: MantaConversationRow }) {
  const invalid = !!agent.error;
  const isLead = agent.role === "lead" && !invalid;
  const isArchitect = agent.role === "architect" && !invalid;
  const noticeId = useId();
  const showNotice = !!agent.notice;
  const title = invalid
    ? `${agent.name || agent.slug}: ${agent.error}`
    : conversation
      ? `${agent.description || agent.name} · opens the conversation`
      : isArchitect
      ? `${agent.description || agent.name} Ask Manta to build or improve an agent; the Architect does it as a task.`
      : agent.description || agent.name;
  return (
    <>
      <button
        type="button"
        data-rail-row=""
        data-testid="agent-row"
        data-slug={agent.slug}
        onClick={onOpen}
        disabled={conversation?.opening}
        aria-current={selected ? "page" : undefined}
        aria-describedby={showNotice ? noticeId : undefined}
        title={title}
        className={`${ROW_CLASS} ${selected ? ROW_SELECTED : "hover:bg-fill-hover"}${invalid ? " opacity-70" : ""}`}
      >
        <span
          aria-hidden="true"
          className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-sm bg-fill-hover text-micro font-semibold text-text"
          style={agent.color ? { backgroundColor: agent.color, color: "#fff" } : undefined}
        >
          {agentInitial(agent)}
        </span>
        <span className="flex-1 min-w-0 truncate text-label font-medium text-text">{agent.name || agent.slug}</span>
        {isLead && (
          <Tag size="sm" tone="accent" title="Leads every chat and hands work to the other agents">
            lead
          </Tag>
        )}
        {isArchitect && (
          <Tag size="sm" title="Works through tasks Manta hands it; ask Manta to build or improve an agent">
            via Manta
          </Tag>
        )}
        {invalid && <span className="shrink-0 text-micro text-danger">invalid</span>}
        {conversation && <SessionDot status={conversation.dot.variant} title={conversation.dot.title} />}
      </button>
      {showNotice && (
        <p id={noticeId} data-testid="agent-notice" className="m-0 px-[var(--row-px)] pb-1 text-micro text-text-faint">
          {agent.notice}
        </p>
      )}
    </>
  );
}

const DOT_OF_STATE: Record<ConversationState, SessionStatus> = { asking: "att", working: "run", done: "ok", idle: "default" };
const DOT_TITLE: Record<ConversationState, string> = { asking: "Asking you something — click to answer", working: "Working", done: "Done — click to view", idle: "Idle" };

/** What the sidebar needs to list and act on the agents' conversations (all optional behaviour hangs off this one prop). */
export type SidebarConversations = {
  /** Every conversation of every agent, newest first; null before the first read or on a box that can't list them. */
  list: ReadonlyArray<AgentConversation> | null;
  /** A conversation's live status (its window's, rolled up with the box's per-session rollup). */
  statusOf: (conversationId: string) => WindowStatusUI | undefined;
  /** The conversation whose window is showing, if any. */
  selectedId: string | null;
  /** The agent a press is opening a window for (its row is dimmed and ignores presses meanwhile). */
  busySlug: string | null;
  /** Open a conversation (null → the agent's newest, or a first one). Reports its own failure. */
  onOpen: (slug: string, sessionId: string | null) => void;
  /** Start a new conversation with the agent. Reports its own failure. */
  onNew: (slug: string) => void;
};

const KID_BASE =
  "group relative z-[1] mb-1 flex min-h-[var(--row-h)] w-full items-center gap-2 rounded-md py-[var(--row-py)] pl-[26px] pr-[var(--row-px)] text-left outline-none transition-colors " +
  "focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1";

/** One conversation under its agent: the sidebar's session row, with the project label where the age would be. */
function ConversationRow({ c, agentName, state, status, selected, last, onOpen }: { c: AgentConversation; agentName: string; state: ConversationState; status: WindowStatusUI | undefined; selected: boolean; last: boolean; onOpen: () => void }) {
  useAgeTick();
  const dot = dotFor(status);
  const project = conversationProject(c.projects);
  const title = conversationTitle(c, agentName);
  const age = c.updatedAt != null ? formatAge(nowMs() - c.updatedAt) : "";
  return (
    <div
      data-testid="conversation-row"
      data-id={c.id}
      data-state={state}
      role="presentation"
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        onOpen();
      }}
    >
      <SessionRow
        child
        lastChild={last}
        status={dot.variant}
        statusTitle={dot.title}
        selected={selected}
        name={title}
        marquee
        // the project label takes the age's slot (the age is in the tooltip): one slot, so the title keeps the room
        age={
          project.label ? (
            <span data-testid="conversation-project" className="inline-block max-w-[72px] truncate align-bottom font-sans font-medium">
              {project.label}
            </span>
          ) : undefined
        }
        title={`${title} · ${project.title} · ${age}${c.parts > 1 ? " · continued after a handoff" : ""}`}
        tabIndex={0}
        ariaSelected={selected}
        ariaLevel={2}
        onClick={onOpen}
      />
    </div>
  );
}

/** A quiet text row under an agent ("All N conversations" / "Show less", "New conversation"): same indent as a conversation, no dot. */
function KidAction({ label, icon, testId, title, expanded, controls, onClick }: { label: string; icon?: React.ReactNode; testId: string; title?: string; expanded?: boolean; controls?: string; onClick: () => void }) {
  return (
    <button type="button" data-rail-row="" data-testid={testId} title={title} aria-expanded={expanded} aria-controls={controls} onClick={onClick} className={KID_BASE}>
      <span className="flex w-[7px] shrink-0 items-center justify-center text-text-faint group-hover:text-text">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-label font-medium text-text-faint group-hover:text-text">{label}</span>
    </button>
  );
}

/**
 * An agent that has conversations: the row (chevron · badge · name · roll-up dot) and, when open, its three newest conversations (all of
 * them after "All N conversations", back to three after "Show less"; kept while the chevron is closed and reopened, gone on reload). The
 * row opens the newest conversation (or starts the first); the chevron only discloses the list.
 */
function AgentWithConversations({
  agent,
  conversations,
  open,
  onToggle,
  profileSelected,
}: {
  agent: AgentInfo;
  conversations: SidebarConversations;
  open: boolean;
  onToggle: () => void;
  profileSelected: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const list = conversationsOf(conversations.list, agent.slug);
  const { shown, more } = sidebarConversations(list, showAll);
  const states = list.map((c) => conversationState(conversations.statusOf(c.id)));
  const roll = rollUp(states);
  const selectedHere = list.some((c) => c.id === conversations.selectedId);
  const busy = conversations.busySlug === agent.slug;
  const isLead = agent.role === "lead";
  const label = agent.name || agent.slug;
  const listId = useId();
  return (
    <div aria-busy={busy || undefined} className={busy ? "opacity-60" : undefined} data-testid="agent-block" data-slug={agent.slug}>
      <div className="flex items-center gap-[2px]">
        <button
          type="button"
          data-testid="agent-chevron"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={`${open ? "Hide" : "Show"} ${label}'s conversations`}
          onClick={onToggle}
          className="-ml-1 grid h-6 w-5 flex-none place-items-center rounded-sm text-text-quiet outline-none hover:bg-fill-hover hover:text-text focus-visible:ring-2 focus-visible:ring-accent"
        >
          <ChevronRight size={12} aria-hidden="true" className={`transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
        </button>
        <button
          type="button"
          data-rail-row=""
          data-testid="agent-row"
          data-slug={agent.slug}
          disabled={busy}
          onClick={() => conversations.onOpen(agent.slug, list[0]?.id ?? null)}
          aria-current={(profileSelected || (!open && selectedHere)) ? "page" : undefined}
          title={`${agent.description || label} · opens the newest conversation`}
          className={`${ROW_CLASS} ${profileSelected || (!open && selectedHere) ? ROW_SELECTED : "hover:bg-fill-hover"}`}
        >
          <span
            aria-hidden="true"
            className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-sm bg-fill-hover text-micro font-semibold text-text"
            style={agent.color ? { backgroundColor: agent.color, color: "#fff" } : undefined}
          >
            {agentInitial(agent)}
          </span>
          <span className="min-w-0 flex-1 truncate text-label font-medium text-text">{label}</span>
          {isLead && (
            <Tag size="sm" tone="accent" title="Leads every chat and hands work to the other agents">
              lead
            </Tag>
          )}
          {!open && <span data-testid="agent-rollup" data-state={roll}><SessionDot status={DOT_OF_STATE[roll]} title={DOT_TITLE[roll]} /></span>}
        </button>
      </div>
      {open && (
        <div id={listId} role="group" aria-label={`${label}'s conversations`}>
          {list.length === 0 && <p className="m-0 mb-[6px] ml-[28px] text-meta text-text-faint">{conversations.list ? "No conversations yet." : "Conversations load once the box answers."}</p>}
          {shown.map((c, i) => (
            <ConversationRow
              key={c.id}
              c={c}
              agentName={label}
              state={states[list.indexOf(c)]}
              status={conversations.statusOf(c.id)}
              selected={c.id === conversations.selectedId}
              last={i === shown.length - 1 && more === 0}
              onOpen={() => conversations.onOpen(agent.slug, c.id)}
            />
          ))}
          {more > 0 && (
            <KidAction
              testId="agent-conversations-toggle"
              label={showAll ? "Show less" : `All ${list.length} conversations`}
              expanded={showAll}
              controls={listId}
              onClick={() => setShowAll((v) => !v)}
            />
          )}
          <KidAction testId="agent-new-conversation" label="New conversation" icon={<Plus size={11} aria-hidden="true" />} title={`Starts a fresh conversation with ${label}; the others stay listed`} onClick={() => conversations.onNew(agent.slug)} />
        </div>
      )}
    </div>
  );
}

function NavRow({
  name,
  label,
  icon,
  selected,
  badge,
  dot,
  count,
  onClick,
}: {
  name: "needs" | "fleet";
  label: string;
  icon: React.ReactNode;
  selected: boolean;
  /** The red number (decisions waiting on the user). */
  badge?: number;
  /** A small blue dot: only optional questions are open. */
  dot?: boolean;
  /** A plain number (tasks in progress). */
  count?: number;
  onClick: () => void;
}) {
  const waiting = badge ?? 0;
  const describe = waiting > 0 ? `${label}, ${waiting} ${waiting === 1 ? "decision" : "decisions"} waiting` : dot ? `${label}, an optional question is open` : count ? `${label}, ${count} in progress` : label;
  return (
    <button
      type="button"
      data-rail-row=""
      data-testid={`agents-nav-${name}`}
      onClick={onClick}
      aria-current={selected ? "page" : undefined}
      aria-label={describe}
      className={`${ROW_CLASS} ${selected ? ROW_SELECTED : "hover:bg-fill-hover"}`}
    >
      <span aria-hidden="true" className={`flex shrink-0 ${selected ? "text-accent-tx" : "text-text-faint"}`}>
        {icon}
      </span>
      <span className="flex-1 min-w-0 truncate text-label font-medium text-text">{label}</span>
      {waiting > 0 && (
        <span data-testid="agents-needs-badge" aria-hidden="true" className="rounded-full bg-danger px-1 text-[11px] font-semibold leading-5 text-white">
          {waiting}
        </span>
      )}
      {waiting === 0 && dot && <span data-testid="agents-needs-dot" aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
      {(count ?? 0) > 0 && (
        <span data-testid="agents-fleet-count" aria-hidden="true" className="text-meta tabular-nums text-text-faint">
          {count}
        </span>
      )}
    </button>
  );
}

export function AgentsSection({
  view,
  needs,
  fleetCount,
  onOpenView,
  conversations,
  mantaConversation,
}: {
  /** The agent page showing now (selected-row state). */
  view: AgentsView;
  /** The Needs you row: decisions waiting on the user (the red number), or whether only optional questions are open (the blue dot). */
  needs: { decisions: number; questionDot: boolean };
  /** Tasks in progress, box-wide (the Fleet row's number). */
  fleetCount: number;
  onOpenView: (v: AgentsView) => void;
  /** The lead's conversations (see SidebarConversations); absent (an older box that can't list them) → the lead's row opens its profile. */
  conversations?: SidebarConversations;
  /** Manta's one conversation, when the box sent it: the lead's row opens it and no conversation list, "All N conversations" or "New conversation" is drawn for it. */
  mantaConversation?: MantaConversationRow;
}) {
  const { agents } = usePackageAgents();
  // Which agents' lists are open. The agent whose conversation is showing opens by itself (and stays open until the user closes it).
  const [openSlugs, setOpenSlugs] = useState<ReadonlySet<string>>(() => new Set());
  const selectedAgent = conversations?.list?.find((c) => c.id === conversations.selectedId)?.slug ?? null;
  useEffect(() => {
    if (selectedAgent) setOpenSlugs((prev) => (prev.has(selectedAgent) ? prev : new Set(prev).add(selectedAgent)));
  }, [selectedAgent]);
  const toggle = (slug: string) =>
    setOpenSlugs((prev) => {
      const next = new Set(prev);
      if (!next.delete(slug)) next.add(slug);
      return next;
    });

  // A box without the feature (or the demo transport) has no agents to show.
  if (!agents || agents.length === 0) return null;

  // The valid lead first, then the rest in the box's order (one row per package, no synthetic rows).
  const lead = leadAgent(agents);
  const ordered = lead ? [lead, ...agents.filter((a) => a !== lead)] : agents;
  const onNeeds = view?.page === "needs";
  const onFleet = view?.page === "fleet";

  return (
    <div className="px-1 pb-2" data-testid="agents-section">
      <div className="space-y-px">
        <NavRow
          name="needs"
          label="Needs you"
          icon={<Inbox size={14} />}
          selected={onNeeds}
          badge={needs.decisions}
          dot={needs.questionDot}
          onClick={() => onOpenView({ page: "needs" })}
        />
        <NavRow name="fleet" label="Fleet" icon={<LayoutGrid size={14} />} selected={onFleet} count={fleetCount} onClick={() => onOpenView({ page: "fleet" })} />
      </div>
      <div className="flex items-center justify-between px-1 pb-1 pt-3">
        <h3 className="m-0 text-micro font-semibold uppercase tracking-wider text-text-quiet">Agents</h3>
      </div>
      <div className="flex flex-col items-start gap-px px-[var(--row-px)] pb-1">
        <Button tone="default" onClick={() => openNewAgentDraft()} title="Opens a chat with Manta to describe it">
          <Plus size={12} aria-hidden="true" />
          New agent
        </Button>
        <span className="text-micro tracking-normal text-text-faint">opens a chat with Manta to describe it</span>
      </div>
      <div className="space-y-px">
        {ordered.map((a) =>
          mantaConversation && a === lead ? (
            <AgentRow
              key={a.slug}
              agent={a}
              selected={mantaConversation.selected || (view?.page === "profile" && view.slug === a.slug)}
              onOpen={mantaConversation.onOpen}
              conversation={mantaConversation}
            />
          ) : conversations && a === lead ? (
            <AgentWithConversations
              key={a.slug}
              agent={a}
              conversations={conversations}
              open={openSlugs.has(a.slug)}
              onToggle={() => toggle(a.slug)}
              profileSelected={view?.page === "profile" && view.slug === a.slug}
            />
          ) : (
            <AgentRow key={a.slug} agent={a} selected={view?.page === "profile" && view.slug === a.slug} onOpen={() => onOpenView({ page: "profile", slug: a.slug })} />
          ),
        )}
      </div>
    </div>
  );
}
