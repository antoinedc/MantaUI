// The aligned list of one agent's conversations (docs/screens/agents/conversations-combined-v2.html `.ctable`), drawn by the profile's
// Conversations tab. Columns: status dot · conversation (title and its last line) · workspace · updated.
// The workspace is its OWN column and shows the project's display name (never a folder), "No project" when no task started here.
// A real table (`table-layout: fixed`, one-line cells that truncate with an ellipsis; the full text is the cell's title) — the
// `responsive-table` and `single-line-overflow` guides. Opening is the title button (keyboard and screen readers); a click anywhere
// on the row does the same. With no `onOpen` the list is read-only: the title is plain text and the row does nothing.

import type { AgentConversation } from "../../shared/types";
import { conversationState, conversationTitle, projectColumn } from "../agentConversations";
import { formatAge } from "../chatUtils";
import { dotFor } from "../rowStatus";
import { SessionDot } from "../SessionRow";
import type { WindowStatusUI } from "../store";

export type ConversationAgent = { slug: string; name: string; color: string | null };

const TH = "px-2 py-[6px] text-left text-meta font-semibold text-text-faint border-b border-border";
const TD = "px-2 py-3 align-middle border-b border-border-subtle";

// the dot is the one the sidebar draws for the same status
const stateDot = (status: WindowStatusUI | undefined) => {
  const d = dotFor(status);
  return (
    <span className="flex items-center">
      <SessionDot status={d.variant} title={d.title} />
    </span>
  );
};

export function ConversationTable({
  rows,
  agent,
  statusOf,
  now,
  onOpen,
  caption,
}: {
  rows: ReadonlyArray<AgentConversation>;
  agent: ConversationAgent;
  statusOf: (conversationId: string) => WindowStatusUI | undefined;
  now: number;
  /** Absent: the rows are only read. */
  onOpen?: (c: AgentConversation) => void;
  /** The table's accessible name. */
  caption: string;
}) {
  return (
    <table className="w-full table-fixed border-collapse text-label" data-testid="conversation-table">
      <caption className="sr-only">{caption}</caption>
      <colgroup>
        <col style={{ width: 28 }} />
        <col />
        <col style={{ width: 170 }} />
        <col style={{ width: 72 }} />
      </colgroup>
      <thead>
        <tr>
          <th scope="col" className={TH}>
            <span className="sr-only">Status</span>
          </th>
          <th scope="col" className={TH}>
            Conversation
          </th>
          <th scope="col" className={TH}>
            Workspace
          </th>
          <th scope="col" className={`${TH} text-right`}>
            Updated
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c) => {
          const status = statusOf(c.id);
          const state = conversationState(status);
          const title = conversationTitle(c, agent.name);
          const ws = projectColumn(c.projects);
          const label = (
            <>
              {title}
              {c.parts > 1 && (
                <span className="ml-2 align-middle text-micro font-normal text-text-faint" title="Continued after a handoff: the earlier part is folded in">
                  continued
                </span>
              )}
            </>
          );
          return (
            <tr
              key={c.id}
              data-testid="conversation-row"
              data-id={c.id}
              data-state={state}
              onClick={onOpen ? () => onOpen(c) : undefined}
              className={onOpen ? "cursor-pointer hover:bg-fill-hover" : undefined}
            >
              <td className={TD}>{stateDot(status)}</td>
              <td className={`${TD} overflow-hidden`}>
                {onOpen ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(c);
                    }}
                    title={title}
                    className="block w-full truncate border-0 bg-transparent p-0 text-left text-body font-semibold text-text outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    {label}
                  </button>
                ) : (
                  <div title={title} className="truncate text-body font-semibold text-text">
                    {label}
                  </div>
                )}
                {c.line ? (
                  <div className="mt-[2px] truncate text-meta text-text-faint" title={c.line}>
                    {c.line}
                  </div>
                ) : null}
              </td>
              <td className={`${TD} truncate ${ws.muted ? "text-text-quiet" : "text-text-muted"}`} title={ws.title}>
                {ws.text}
              </td>
              <td className={`${TD} text-right font-mono text-meta tabular-nums text-text-faint`}>{c.updatedAt != null ? formatAge(now - c.updatedAt) : ""}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
