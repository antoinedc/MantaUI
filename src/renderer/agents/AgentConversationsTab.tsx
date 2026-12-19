// The profile's Past conversations tab: every existing conversation with this agent, newest first, in an aligned table (a dot column).
// The rows only list them. Opening one would put it in a window with a composer, which is continuing it; new work reaches the agent through Manta.

import { nowMs, useAgeTick } from "../clock";
import { Button } from "../Button";
import { conversationsOf } from "../agentConversations";
import { ConversationTable, type ConversationAgent } from "./ConversationTable";
import { useAgentConversations } from "./useAgentConversations";
import { useConversationStatus } from "./useConversationStatus";

export function AgentConversationsTab({ agent }: { agent: ConversationAgent }) {
  const read = useAgentConversations({ lines: true });
  const statusOf = useConversationStatus();
  useAgeTick();

  if (read.unsupported) return <p className="m-0 text-label text-text-faint">Update the box to list conversations.</p>;
  if (!read.data && read.error) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-label">
        <span role="alert" className="break-words text-danger">
          Couldn't load the conversations: {read.error}
        </span>
        <Button tone="default" onClick={() => void read.reload()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!read.data) return <p className="m-0 text-label text-text-faint">Loading…</p>;

  const list = conversationsOf(read.data, agent.slug);

  return (
    <div className="flex flex-col gap-3" data-testid="agent-conversations-tab">
      <p className="m-0 text-meta text-text-faint">Newest first. Workspace = where the tasks started from that conversation ran.</p>
      {list.length === 0 ? (
        <p className="m-0 py-4 text-center text-body text-text-faint">No conversations.</p>
      ) : (
        <ConversationTable rows={list} agent={agent} statusOf={statusOf} now={nowMs()} caption={`Conversations with ${agent.name}`} />
      )}
    </div>
  );
}
