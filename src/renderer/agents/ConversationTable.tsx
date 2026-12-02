// The aligned list of conversations (docs/screens/agents/conversations-combined-v2.html `.ctable`): the profile's Conversations tab and
// the Conversations page draw the same rows. Columns: [agent ·] conversation (title and its last line) · workspace · [status ·] updated.
// The workspace is its OWN column and shows the project's display name (never a folder), "No project" when no task started here.
// A real table (`table-layout: fixed`, one-line cells that truncate with an ellipsis; the full text is the cell's title) — the
// `responsive-table` and `single-line-overflow` guides. Opening is the title button (keyboard and screen readers); a click anywhere
// on the row does the same.

import type { AgentConversation } from "../../shared/types";
import { AgentBadge } from "../AgentBadge";
import { conversationState, conversationTitle, projectColumn, STATE_WORD } from "../agentConversations";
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
  agents,
  withAgent,
  statusOf,
  now,
  onOpen,
  caption,
}: {
  rows: ReadonlyArray<AgentConversation>;
  agents: ReadonlyArray<ConversationAgent>;
  /** The page lists every agent's conversations (an Agent column + a Status word); the profile tab lists one agent's (a dot column). */
  withAgent: boolean;
  statusOf: (conversationId: string) => WindowStatusUI | undefined;
  now: number;
  onOpen: (c: AgentConversation) => void;
  /** The table's accessible name. */
  caption: string;
}) {
  const agentOf = (slug: string): ConversationAgent => agents.find((a) => a.slug === slug) ?? { slug, name: slug, color: null };
  return (
    <table className="w-full table-fixed border-collapse text-label" data-testid="conversation-table">
      <caption className="sr-only">{caption}</caption>
      <colgroup>
        {withAgent ? (
          <>
            <col style={{ width: 170 }} />
            <col />
            <col style={{ width: 170 }} />
            <col style={{ width: 130 }} />
            <col style={{ width: 72 }} />
          </>
        ) : (
          <>
            <col style={{ width: 28 }} />
            <col />
            <col style={{ width: 170 }} />
            <col style={{ width: 72 }} />
          </>
        )}
      </colgroup>
      <thead>
        <tr>
          {withAgent ? (
            <th scope="col" className={TH}>
              Agent
            </th>
          ) : (
            <th scope="col" className={TH}>
              <span className="sr-only">Status</span>
            </th>
          )}
          <th scope="col" className={TH}>
            Conversation
          </th>
          <th scope="col" className={TH}>
            Workspace
          </th>
          {withAgent && (
            <th scope="col" className={TH}>
              Status
            </th>
          )}
          <th scope="col" className={`${TH} text-right`}>
            Updated
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c) => {
          const a = agentOf(c.slug);
          const status = statusOf(c.id);
          const state = conversationState(status);
          const title = conversationTitle(c, a.name);
          const ws = projectColumn(c.projects);
          return (
            <tr
              key={c.id}
              data-testid="conversation-row"
              data-id={c.id}
              data-state={state}
              onClick={() => onOpen(c)}
              className="cursor-pointer hover:bg-fill-hover"
            >
              {withAgent ? (
                <td className={TD}>
                  <span className="flex items-center gap-2 font-medium text-text-muted">
                    <AgentBadge size="sm" agent={a} />
                    <span className="truncate">{a.name}</span>
                  </span>
                </td>
              ) : (
                <td className={TD}>{stateDot(status)}</td>
              )}
              <td className={`${TD} overflow-hidden`}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpen(c);
                  }}
                  title={title}
                  className="block w-full truncate border-0 bg-transparent p-0 text-left text-body font-semibold text-text outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  {title}
                  {c.parts > 1 && (
                    <span className="ml-2 align-middle text-micro font-normal text-text-faint" title="Continued after a handoff: the earlier part is folded in">
                      continued
                    </span>
                  )}
                </button>
                {c.line ? (
                  <div className="mt-[2px] truncate text-meta text-text-faint" title={c.line}>
                    {c.line}
                  </div>
                ) : null}
              </td>
              <td className={`${TD} truncate ${ws.muted ? "text-text-quiet" : "text-text-muted"}`} title={ws.title}>
                {ws.text}
              </td>
              {withAgent && (
                <td className={TD}>
                  <span className="flex items-center gap-2 text-text-muted">
                    {stateDot(status)}
                    {STATE_WORD[state]}
                  </span>
                </td>
              )}
              <td className={`${TD} text-right font-mono text-meta tabular-nums text-text-faint`}>{c.updatedAt != null ? formatAge(now - c.updatedAt) : ""}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
