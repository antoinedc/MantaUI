// The profile's Conversations tab: every conversation with this agent, newest first, in the same aligned table as the Conversations
// page (a dot column instead of an agent column). "All N conversations" in the sidebar lands here. The sidebar lists the three
// newest; the older ones are here without anyone having to archive anything.

import { useState } from "react";
import { nowMs, useAgeTick } from "../clock";
import { Button } from "../Button";
import { conversationsOf } from "../agentConversations";
import { ConversationTable, type ConversationAgent } from "./ConversationTable";
import { errText } from "./agentsView";
import { openConversation } from "./conversationActions";
import { useAgentConversations } from "./useAgentConversations";
import { useConversationStatus } from "./useConversationStatus";

export function AgentConversationsTab({ agent }: { agent: ConversationAgent }) {
  const read = useAgentConversations({ lines: true });
  const statusOf = useConversationStatus();
  useAgeTick();
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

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
  const open = async (id: string) => {
    if (opening) return;
    setOpening(true);
    setError(null);
    try {
      await openConversation(agent.slug, id);
    } catch (e) {
      setError(`Couldn't open that conversation: ${errText(e)}`);
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="flex flex-col gap-3" data-testid="agent-conversations-tab">
      <p className="m-0 text-meta text-text-faint">Newest first; the sidebar shows the three newest. Workspace = where the tasks started from that conversation ran.</p>
      {error && (
        <div role="alert" className="break-words text-meta text-danger" data-testid="agent-conversations-error">
          {error}
        </div>
      )}
      {list.length === 0 ? (
        <p className="m-0 py-4 text-center text-body text-text-faint">No conversations yet. Start one with “New conversation”.</p>
      ) : (
        <ConversationTable rows={list} agents={[agent]} withAgent={false} statusOf={statusOf} now={nowMs()} caption={`Conversations with ${agent.name}`} onOpen={(c) => void open(c.id)} />
      )}
    </div>
  );
}
