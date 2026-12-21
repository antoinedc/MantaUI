// The "Research library" block of a research report's Read panel (HTML artifacts step 3; mockup `research.html`): the findings the task saved, each with the quote the box checked and its source link, then
// the entry itself (topic, fresh / stale / thin, age, who saved it and, apart, which agents use it). The entry is read live by the box when the panel opens.

import { BookOpen } from "lucide-react";
import type { ArtifactResearch } from "../../shared/workTypes";
import { ExternalLink } from "../Linkified";
import { entryMeta, findingSource, siteOf } from "./researchView";
import { Pill } from "./StatusPill";

export function ResearchLibraryBlock({ research }: { research: ArtifactResearch }) {
  if (research.state !== "ok") {
    return (
      <section className="wm-rlib" data-testid="research-block" aria-label="Research library">
        <h2>Research library</h2>
        {research.state === "missing" ? (
          <p className="wm-rlib-note">“{research.topic}” is no longer in the research library.</p>
        ) : (
          <p className="wm-rlib-note wm-err" role="alert">
            Couldn’t read the research library, so the entry for “{research.topic}” can’t be shown here.
          </p>
        )}
      </section>
    );
  }
  return (
    <section className="wm-rlib" data-testid="research-block" aria-label="Research library">
      {(research.findings.length > 0 || research.privateFindings > 0) && (
        <>
          <h2>
            Findings <span className="wm-rlib-n">· {research.findings.length}</span>
          </h2>
          <ul className="wm-rlib-list">
            {research.findings.map((f, i) => (
              <li key={i} className="wm-rlib-f" data-testid="research-finding">
                <p className="wm-rlib-claim">{f.claim}</p>
                {f.quote && <blockquote>“{f.quote}”</blockquote>}
                <p className="wm-rlib-src">
                  {findingSource(f)}
                  {f.url && (
                    <>
                      {" · "}
                      <ExternalLink href={f.url} className="wm-rlib-link">
                        {siteOf(f.url) || f.url}
                      </ExternalLink>
                    </>
                  )}
                </p>
              </li>
            ))}
          </ul>
          {research.privateFindings > 0 && (
            <p className="wm-rlib-note">{research.privateFindings === 1 ? "1 finding rests on a private source and isn’t listed." : `${research.privateFindings} findings rest on private sources and aren’t listed.`}</p>
          )}
        </>
      )}
      <h2>Research library</h2>
      <div className="wm-rlib-card" data-testid="research-entry">
        <span className="wm-rlib-ico" aria-hidden="true">
          <BookOpen size={16} />
        </span>
        <div className="wm-rlib-body">
          <div className="wm-rlib-topic">{research.topic}</div>
          <div className="wm-rlib-meta">
            <Pill tone={research.status === "stale" ? "wait" : "ok"} label={research.status === "stale" ? "Stale" : "Fresh"} />
            {research.thin && <Pill tone="wait" label={`Thin: ${research.sourceCount === 1 ? "1 source" : `${research.sourceCount} sources`}`} />}
            <span>{entryMeta(research)}</span>
          </div>
          {research.usedByError ? (
            <div className="wm-rlib-used wm-err" role="alert">
              Couldn’t read which agents use it.
            </div>
          ) : (
            (research.usedBy?.length ?? 0) > 0 && (
              <div className="wm-rlib-used" data-testid="research-used-by">
                Used by {research.usedBy!.join(", ")}
              </div>
            )
          )}
        </div>
      </div>
    </section>
  );
}
