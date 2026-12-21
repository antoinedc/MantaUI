// The "Research library" block of a research report's Read panel (HTML artifacts step 3; mockup `research.html`): the findings the task saved, each with the quote the box checked and its source link, then
// the entry itself (topic, fresh / stale / thin, age) and a way to the agent's Research tab, where library entries live today. The entry is read live by the box when the panel opens.

import { BookOpen } from "lucide-react";
import type { ArtifactResearch } from "../../shared/workTypes";
import { ExternalLink } from "../Linkified";
import { entryMeta, findingSource, siteOf } from "./researchView";
import { Pill } from "./StatusPill";

export function ResearchLibraryBlock({ research, onOpenEntry }: { research: ArtifactResearch; onOpenEntry: (agent: string) => void }) {
  if (research.state !== "ok") {
    return (
      <section className="wm-rl" data-testid="research-block" aria-label="Research library">
        <h2>Research library</h2>
        {research.state === "missing" ? (
          <p className="wm-rl-note">“{research.topic}” is no longer in the research library.</p>
        ) : (
          <p className="wm-rl-note wm-err" role="alert">
            Couldn’t read the research library, so the entry for “{research.topic}” can’t be shown here.
          </p>
        )}
      </section>
    );
  }
  const agent = research.checkedBy;
  return (
    <section className="wm-rl" data-testid="research-block" aria-label="Research library">
      {(research.findings.length > 0 || research.privateFindings > 0) && (
        <>
          <h2>
            Findings <span className="wm-rl-n">· {research.findings.length}</span>
          </h2>
          <ul className="wm-rl-list">
            {research.findings.map((f, i) => (
              <li key={i} className="wm-rl-f" data-testid="research-finding">
                <p className="wm-rl-claim">{f.claim}</p>
                {f.quote && <blockquote>“{f.quote}”</blockquote>}
                <p className="wm-rl-src">
                  {findingSource(f)}
                  {f.url && (
                    <>
                      {" · "}
                      <ExternalLink href={f.url} className="wm-rl-link">
                        {siteOf(f.url) || f.url}
                      </ExternalLink>
                    </>
                  )}
                </p>
              </li>
            ))}
          </ul>
          {research.privateFindings > 0 && (
            <p className="wm-rl-note">{research.privateFindings === 1 ? "1 finding rests on a private source and isn’t listed." : `${research.privateFindings} findings rest on private sources and aren’t listed.`}</p>
          )}
        </>
      )}
      <h2>Research library</h2>
      <div className="wm-rl-card" data-testid="research-entry">
        <span className="wm-rl-ico" aria-hidden="true">
          <BookOpen size={16} />
        </span>
        <div className="wm-rl-body">
          <div className="wm-rl-topic">{research.topic}</div>
          <div className="wm-rl-meta">
            <Pill tone={research.status === "stale" ? "wait" : "ok"} label={research.status === "stale" ? "Stale" : "Fresh"} />
            {research.thin && <Pill tone="wait" label={`Thin: ${research.sourceCount === 1 ? "1 source" : `${research.sourceCount} sources`}`} />}
            <span>{entryMeta(research)}</span>
          </div>
        </div>
        {agent && (
          <button type="button" className="wm-btn wm-rl-open" onClick={() => onOpenEntry(agent)}>
            Open entry
          </button>
        )}
      </div>
    </section>
  );
}
