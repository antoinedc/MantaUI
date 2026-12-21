// Home (UI build plan row 2; round 5 §2, round 9 §4, mockup `#home`): a greeting and one sentence on how the work is going, what needs you (decision cards), what is ready for you,
// and a card per project with its 24-hour strip. A section with nothing in it is not drawn, and nothing announces that it is empty. Loading is the delayed loader; a read that fails is
// one calm line with Retry. No projects at all is today's "new project" screen.
//
// A project card opens the project's page (P2).

import { useEffect, useMemo, useRef } from "react";
import type { NeedsYou } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { nowMs } from "../clock";
import { leadAgent } from "../agentDispatch";
import { usePackageAgents } from "../packageAgents";
import { WmNavButton } from "../shell/WmNarrow";
import { useStore } from "../store";
import { NeedsSection } from "./NeedsSection";
import type { OtherNeed } from "./needsCards";
import { ReadState } from "./ReadState";
import { ReadySection } from "./ReadySection";
import { StatusLogo } from "./StatusLogo";
import { applyProjectOrder, cardSentence, greeting, homeLede, logoForStatus, orderProjects, stripBars } from "./homeView";
import { useWorkRead } from "./useWorkRead";
import { WmScroll } from "./WmGlass";

export function Home({ needs, onOpenNeed, onOpenProject, onOpenMenu, menuOpen = false }: {
  /** The narrow layout's ≡ (the sidebar is behind it): drawn in the top bar when given. */
  onOpenMenu?: () => void;
  menuOpen?: boolean;
  /** The box's Needs-you read (App keeps it fresh for the rail too). */
  needs: AgentsRead<NeedsYou>;
  /** What a row the decision card can't answer does. */
  onOpenNeed: (need: OtherNeed) => void;
  /** A project card was pressed: its page opens. */
  onOpenProject: (slug: string) => void;
}) {
  const home = useWorkRead(() => window.api.workHome(), 0);
  const ready = useWorkRead(() => window.api.artifactsReady(), 0, { artifacts: true });
  const { agents } = usePackageAgents();
  const lead = leadAgent(agents);
  const createDraft = useStore((s) => s.createDraft);
  const hasProjectDraft = useStore((s) => s.drafts.some((d) => d.mode === "new-project"));

  const data = home.data;
  const names = useMemo(() => new Map((data?.projects ?? []).map((p) => [p.slug, p.name])), [data]);
  // The cards' order is taken once, from the first answer of this visit (Home mounts again each time the person comes back to it): a live update changes what a card says, never where it is.
  const order = useRef<string[] | null>(null);
  if (order.current == null && data != null) order.current = orderProjects(data.projects);
  const projects = useMemo(() => (data && order.current ? applyProjectOrder(data.projects, order.current) : []), [data]);
  const noProjects = data != null && data.projects.length === 0;
  // no projects at all: today's "new project" screen (the draft layer over this page), not an empty Home
  useEffect(() => {
    if (noProjects && !hasProjectDraft) createDraft("new-project");
  }, [noProjects, hasProjectDraft, createDraft]);

  const lede = data ? homeLede(data) : [];

  return (
    <div className="wm-screen" data-screen="wm-home">
      <div className="wm-top">
        <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
        <b>Home</b>
      </div>
      <WmScroll>
        <div className="wm-page">
          <h1>{greeting(new Date(nowMs()))}</h1>
          {home.error != null || home.unsupported ? (
            <div className="wm-card">
              <ReadState loading={false} error={home.error ?? "This box doesn’t answer that yet."} subject="your projects" onRetry={() => void home.reload()} />
            </div>
          ) : data == null ? (
            <ReadState loading={home.loading} error={null} subject="your projects" onRetry={() => void home.reload()} />
          ) : (
            <>
              {lede.length > 0 && (
                <ul className="wm-lede wm-lede-list" data-testid="wm-lede">
                  {lede.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
              <NeedsSection needs={needs} projectName={(slug) => (slug ? (names.get(slug) ?? null) : null)} leadName={lead?.name || "Manta"} onOpenNeed={onOpenNeed} />
              <ReadySection ready={ready} showProject />
              {data.projects.length > 0 && (
                <section className="wm-sec" aria-labelledby="wm-projects-h">
                  <h2 id="wm-projects-h">Projects</h2>
                  <div className="wm-grid">
                    {projects.map((p) => {
                      const line = cardSentence(p, nowMs());
                      return (
                        <button key={p.slug} type="button" className="wm-card wm-pc" data-testid="wm-project-card" data-slug={p.slug} onClick={() => onOpenProject(p.slug)}>
                          <span className="wm-pc-h">
                            <StatusLogo state={logoForStatus(p.status)} still />
                            {p.name}
                            {(p.facts.needs > 0 || p.facts.ready > 0) && (
                              <span className="wm-chips">
                                {p.facts.needs > 0 && <span className="wm-chip">{p.facts.needs} need you</span>}
                                {p.facts.ready > 0 && <span className="wm-chip wm-chip-ok">{p.facts.ready} ready</span>}
                              </span>
                            )}
                          </span>
                          <span className="wm-sent" title={line}>
                            {line}
                          </span>
                          <span className="wm-strip" aria-hidden="true">
                            {stripBars(p.strip).map((b, i) => (
                              <i key={i} className={b.zero ? "zero" : b.now ? "now" : undefined} style={{ height: `${b.height}%` }} />
                            ))}
                          </span>
                          <span className="wm-axis">
                            <span>24 h</span>
                            {p.facts.running > 0 && <span className="wm-run">{p.facts.running} running</span>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </WmScroll>
    </div>
  );
}
