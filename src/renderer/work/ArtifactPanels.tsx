// The two artifact side panels (UI build plan rows 7 and 8; round 7 §3.4, 7b; mockup `openActx`). Both are a `Sheet`, mounted once by App; `artifactPanelStore.ts` says which artifact they show.
//
//   Context   what it is and why it was made, the request it answers (with "Show in conversation" when the box can say which message), what to do with it, and "Open #n" for its task. The text is the
//             box's, written once; opening the panel is one `artifacts:get` and never a model call. A link or file that can't be used says so under the heading.
//   Read      a report's words, under its title and the row's own line. Opened by the Read action, which has already asked the box to mark it seen.
//
// Neither panel marks anything seen by being opened: only an action does. A control without its action is not drawn: "Show in conversation" needs the project's conversation to open, and
// the box to say which message it was; "Open #n" needs the task.

import { useEffect, useMemo, useRef, useState } from "react";
import { MarkdownBody, MarkdownTablesFocusable } from "../MarkdownBody";
import type { ArtifactRow } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { nowMs } from "../clock";
import { useTaskModelLabel } from "../taskModel";
import { closeArtifactContext, closeArtifactRead, useArtifactContextRow, useArtifactReading, type ArtifactReading } from "./artifactPanelStore";
import { contextView } from "./artifactContextView";
import { KIND_LABEL, artifactSub, availabilityNote, sizeText } from "./readyView";
import { ReadState } from "./ReadState";
import { ResearchLibraryBlock } from "./ResearchLibraryBlock";
import { Sheet } from "./Sheet";
import { Pill } from "./StatusPill";
import { openWorkItem } from "./taskPanelStore";
import { useWorkRead } from "./useWorkRead";

export type ShowInConversation = (project: string, from: { sessionId: string; messageId: string }) => Promise<void>;

function ContextPanel({ onShowWhere }: { onShowWhere: ShowInConversation }) {
  const ref = useArtifactContextRow();
  const read = useWorkRead(ref ? () => window.api.artifactsGet({ id: ref.id }) : null, ref?.id ?? null, { project: ref?.project, artifacts: true });
  const data = ref ? read.data : null;
  const row: ArtifactRow | null = data?.row ?? ref;
  const model = useTaskModelLabel(row?.model);
  const now = nowMs();
  const view = useMemo(() => (data ? contextView(data, now) : null), [data, now]);
  const unusable = data ? availabilityNote(data.row.kind, data.availability) : null;

  // "Show in conversation": the quoted request is the message the task started from. The task says which conversation; where it doesn't, or it was another message, there is nothing to open.
  const quoted = view?.request ?? null;
  const canAsk = quoted != null && row?.itemId != null && typeof window.api.workItem === "function";
  const task = useWorkRead(canAsk && row ? () => window.api.workItem({ item: row.itemId as string, project: row.project }) : null, canAsk && row ? `${row.project}:${row.itemId}` : null, { project: row?.project });
  const from = task.data?.header.startedFrom;
  const where = quoted && from && from.messageId === quoted.messageRef ? from : null;
  const [opening, setOpening] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });

  // another artifact, or the panel closed and opened again: nothing of the last one's outcome stays
  useEffect(() => setOpening({ busy: false, error: null }), [ref?.id]);

  // the heading and subtitle stay while the panel slides out (its body does the same inside Sheet)
  const head = useRef({ title: "", subtitle: "" });
  if (ref && row) head.current = { title: row.title, subtitle: [KIND_LABEL[row.kind], sizeText(row.size), artifactSub(row, model, now)].filter(Boolean).join(" · ") };

  const showInConversation = async () => {
    if (!where || !row || opening.busy) return;
    setOpening({ busy: true, error: null });
    try {
      await onShowWhere(row.project, { sessionId: where.sessionId, messageId: where.messageId });
      setOpening({ busy: false, error: null });
      closeArtifactContext();
    } catch (e) {
      setOpening({ busy: false, error: errText(e) });
    }
  };

  const openTask = () => {
    if (!row?.itemId) return;
    closeArtifactContext();
    openWorkItem({ item: row.itemId, project: row.project, number: row.number ?? null });
  };

  return (
    <Sheet open={ref != null} onClose={closeArtifactContext} title={head.current.title} header={<Pill tone="idle" label="Context" />} subtitle={head.current.subtitle} testId="wm-artifact-context">
      {read.error != null ? (
        <ReadState loading={false} error={read.error} subject="this artifact’s context" onRetry={() => void read.reload()} />
      ) : data == null || view == null ? (
        <ReadState loading={read.loading} error={null} subject="this artifact’s context" onRetry={() => void read.reload()} />
      ) : (
        <div className="wm-sb wm-cx">
          {unusable && (
            <p className="wm-cx-gone" role="status">
              {unusable}
            </p>
          )}
          {view.what && (
            <>
              <h2>What it is and why it was made</h2>
              <p>{view.what}</p>
            </>
          )}
          {view.request && (
            <>
              <h2>The request it answers</h2>
              <p>
                “{view.request.quote}”
                {where && (
                  <>
                    {" · "}
                    <button type="button" className="wm-cx-link" disabled={opening.busy} aria-busy={opening.busy || undefined} onClick={() => void showInConversation()}>
                      Show in conversation
                    </button>
                  </>
                )}
              </p>
            </>
          )}
          {view.todo && (
            <>
              <h2>What to do with it</h2>
              <p>{view.todo}</p>
            </>
          )}
          {view.waits && (
            <>
              <h2>What waits on it</h2>
              <p>{view.waits}</p>
            </>
          )}
          {view.own && (
            <>
              <h2>The agent’s own words</h2>
              <p>{view.own}</p>
            </>
          )}
          {opening.error && (
            <p className="wm-err" role="alert">
              {opening.error}
            </p>
          )}
          {(view.foot || row?.itemId) && (
            <div className="wm-gen">
              <span>
                {view.foot}
                {view.stale && " The task has moved on since."}
                {view.foot && row?.itemId ? " " : ""}
                {row?.itemId && (
                  <button type="button" className="wm-ref" onClick={openTask}>
                    {row.number != null ? `Open #${row.number}` : "Open the task"}
                  </button>
                )}
              </span>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

function ReadPanel() {
  const reading = useArtifactReading();
  const last = useRef<ArtifactReading>({ title: "", subtitle: "", body: "" });
  if (reading) last.current = reading;
  return (
    <Sheet open={reading != null} onClose={closeArtifactRead} title={last.current.title} subtitle={last.current.subtitle || undefined} testId="wm-artifact-read">
      <div className="wm-sheet-body wm-sheet-md">
        <div className="wm-rd">
          <MarkdownTablesFocusable.Provider value={true}>
            <MarkdownBody text={last.current.body} />
          </MarkdownTablesFocusable.Provider>
        </div>
        {last.current.research && (
          <ResearchLibraryBlock
            research={last.current.research}
            onOpenEntry={(agent) => {
              // the Read panel is a modal dialog over the page: close it, then open the agent's Research tab
              closeArtifactRead();
              window.dispatchEvent(new CustomEvent("manta-open-agent-profile", { detail: { slug: agent, tab: "research" } }));
            }}
          />
        )}
      </div>
    </Sheet>
  );
}

/** Both panels. App mounts it once. `onShowWhere` opens the conversation a message is in (App owns where that is); it throws the sentence that says why not. */
export function ArtifactPanels({ onShowWhere }: { onShowWhere: ShowInConversation }) {
  return (
    <>
      <ContextPanel onShowWhere={onShowWhere} />
      <ReadPanel />
    </>
  );
}
