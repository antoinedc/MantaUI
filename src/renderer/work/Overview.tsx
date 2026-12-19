// The project's Overview (UI build plan row 4, P2; round 6 §1–§2, round 9 §4, mockup `#project`): the name and the status pill (press it for the rule), one sentence on how the work
// is going, Needs you (the decision cards of Home, this project's only), Ready for you (this project's), Activity, and the instruct box at the bottom. A section with nothing in it is
// not drawn; loading is the delayed loader under the title; a read that fails is one calm line with Retry, the title kept.
//
// `work:looked`: once the page has been on screen for about two seconds the project is marked as looked at. Earlier keeps the boundary it had when the visit began (the box moves its
// own as soon as the mark is written).

import { useEffect, useRef } from "react";
import type { NeedsYou } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { nowMs } from "../clock";
import { leadAgent } from "../agentDispatch";
import { usePackageAgents } from "../packageAgents";
import { Activity } from "./Activity";
import { InstructBox } from "./InstructBox";
import { NeedsSection } from "./NeedsSection";
import { ReadState } from "./ReadState";
import { ReadySection } from "./ReadySection";
import { StatusPill } from "./StatusPill";
import { TaskRefs } from "./TaskRefs";
import { hasActivity, needsOfProject, statusSentence } from "./projectView";
import { useWorkRead } from "./useWorkRead";

/** The box (and the transport) can take a message for the project's conversation: otherwise the instruct box is not drawn. */
const canTell = (): boolean => typeof window.api.agentsOpenProjectChat === "function" && typeof window.api.opencodePrompt === "function";

/** How long the page is on screen before the project counts as looked at. */
export const LOOKED_AFTER_MS = 2000;

export function Overview({ slug, name, needs, onOpenNeedsPage }: {
  slug: string;
  name: string;
  /** The box's Needs-you read (App keeps it fresh); this page shows the project's part. */
  needs: AgentsRead<NeedsYou>;
  /** Today's Needs you page, for what the decision card can't answer. */
  onOpenNeedsPage: () => void;
}) {
  const project = useWorkRead(() => window.api.workProject({ project: slug }), slug, { project: slug });
  const ready = useWorkRead(() => window.api.artifactsReady({ project: slug }), slug, { project: slug, artifacts: true });
  const { agents } = usePackageAgents();
  const lead = leadAgent(agents);
  const data = project.data;

  // looked at: ~2 s after the page has something on screen, once per visit
  const lookedSent = useRef(false);
  const shown = data != null;
  useEffect(() => {
    if (!shown || lookedSent.current) return;
    const t = setTimeout(() => {
      lookedSent.current = true;
      // a bookkeeping write, not the person's action: nothing to tell them if the box didn't take it, so the next visit simply asks again
      window.api.workLooked({ project: slug, at: nowMs() }).catch((e: unknown) => console.warn("work:looked failed", e));
    }, LOOKED_AFTER_MS);
    return () => clearTimeout(t);
  }, [shown, slug]);

  // Earlier as the visit began: it follows the box until the mark is written, then stays
  const boundary = useRef<{ earlier: NonNullable<typeof data>["earlier"] } | null>(null);
  if (data && !lookedSent.current) boundary.current = { earlier: data.earlier };
  const earlier = boundary.current ? boundary.current.earlier : (data?.earlier ?? null);

  const mine = needsOfProject(needs.data, slug);
  const mineRead: AgentsRead<NeedsYou> = { ...needs, data: mine };

  return (
    <div className="wm-screen" data-screen="wm-project" role="tabpanel" aria-labelledby="wm-tab-overview">
      <div className="wm-page">
        <div className="wm-titlerow">
          <h1>{name}</h1>
          {data && <StatusPill status={data.status} name={name} />}
        </div>
        {project.error != null || project.unsupported ? (
          <div className="wm-card">
            <ReadState loading={false} error={project.error ?? "This box doesn’t answer that yet."} subject={name} onRetry={() => void project.reload()} />
          </div>
        ) : data == null ? (
          <ReadState loading={project.loading} error={null} subject={name} onRetry={() => void project.reload()} />
        ) : (
          <>
            <p className="wm-lede" data-testid="wm-sentence">
              <TaskRefs text={statusSentence(data.facts)} project={slug} />
            </p>
            <NeedsSection needs={mineRead} projectName={() => null} leadName={lead?.name || "Manta"} onOpenAll={onOpenNeedsPage} />
            <ReadySection ready={ready} showProject={false} />
            {hasActivity({ earlier, now: data.now, next: data.next }) && <Activity project={slug} data={data} earlier={earlier} />}
          </>
        )}
      </div>
      {(data != null || project.error != null || project.unsupported) && canTell() && <InstructBox slug={slug} name={name} />}
    </div>
  );
}
