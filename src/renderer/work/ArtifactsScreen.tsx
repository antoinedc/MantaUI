// The Artifacts screens (UI build plan rows 9 and 10; round 7 §3.3, 7c, round 9 §4; mockup `#artifacts` and `#artifacts-all`): everything agents made for the person, newest first, one read
// (`artifacts:all`) for both.
//
//   a project's tab   its name's lede, a Type row of chips (All · Text · Links · Files · Reports, each with its count), one card of rows
//   the global screen under Workspace: a Project row and a Type row (any of within a row, and across rows), "Clear filters" only while a filter is on, one card per day (Today, Yesterday, then the date)
//
// The box filters and counts; the page asks again when a chip changes and whenever the box says something changed (no polling). The rows are the shared `ArtifactRow`: the title opens its Context, the
// primary acts, and there is no Dismiss here (it belongs to Ready for you). Nothing shows when there is nothing to show: with no artifact at all the filters and the list are absent, only the heading (and
// the lede) stay; loading is the delayed loader; a read that failed is "Couldn't load artifacts. Retry". A page of rows is about 50: the next is read when the end of the list scrolls into view (a sentinel after the last card; no control).

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { ArtifactKind, ArtifactRow as Row, ArtifactsAll } from "../../shared/workTypes";
import { WmMenuButton } from "../shell/WmNarrow";
import { nowMs } from "../clock";
import { ArtifactRow } from "./ArtifactRow";
import { dayCards, isFiltered, kindChips, loadArtifacts, projectChips, toggled, type Chip, type Filter } from "./artifactsView";
import { ReadState } from "./ReadState";
import { useWorkRead } from "./useWorkRead";

function FilterRow({ label, chips, onPick, children }: { label: string; chips: Chip[]; onPick: (value: string) => void; children?: ReactNode }) {
  const id = useId();
  return (
    <div className="wm-frow">
      <span className="wm-flab" id={id}>
        {label}
      </span>
      <div className="wm-fchips" role="group" aria-labelledby={id}>
        {chips.map((c) => (
          <button key={c.value} type="button" aria-pressed={c.on} onClick={() => onPick(c.value)}>
            {c.label}
            <span className="wm-fn">{c.count}</span>
          </button>
        ))}
      </div>
      {children}
    </div>
  );
}

export function ArtifactsScreen({ project, onOpenMenu, menuOpen = false }: {
  /** A project's own tab; left out for the global screen. */
  project?: { slug: string; name: string };
  /** The narrow layout's ≡ (the sidebar is behind it): drawn in the global screen's top bar when given. */
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const [kinds, setKinds] = useState<ArtifactKind[]>([]);
  const [projects, setProjects] = useState<string[]>([]);
  const [acted, setActed] = useState<ReadonlySet<string>>(new Set());
  const [moreBusy, setMoreBusy] = useState(false);
  const filter = useMemo<Filter>(() => ({ projects: project ? [project.slug] : projects, kinds }), [project, projects, kinds]);
  const key = JSON.stringify(filter);

  // How many pages the person has asked for under this filter: the read below asks for all of them again when the box says something changed, so a row's state never lags on an older page.
  const pages = useRef({ key: "", n: 1 });
  const wanted = () => (pages.current.key === key ? pages.current.n : 1);
  const read = useWorkRead(
    async () => {
      const n = wanted();
      try {
        return await loadArtifacts(filter, n);
      } catch (e) {
        // a page that wouldn't load is not asked for again: what is shown stays, with the sentence below
        if (n > 1 && pages.current.key === key) pages.current = { key, n: n - 1 };
        throw e;
      }
    },
    key,
    { project: project?.slug, artifacts: true },
  );
  const names = useWorkRead(project ? null : () => window.api.workHome(), 0);

  // a new filter keeps the last answer on screen until its own arrives (the chips and the list don't blink)
  const last = useRef<ArtifactsAll | null>(null);
  if (read.data) last.current = read.data;
  const shown = read.data ?? (read.loading ? last.current : null);

  // the names of the projects, remembered across filters: a filtered answer has rows of fewer projects, but the Project row still lists every one
  const known = useRef(new Map<string, string>());
  const nameOf = useMemo(() => {
    for (const p of names.data?.projects ?? []) known.current.set(p.slug, p.name);
    for (const r of shown?.rows ?? []) known.current.set(r.project, r.projectName);
    return (slug: string) => known.current.get(slug) ?? slug;
  }, [names.data, shown]);

  // The next page, read when the end of the list comes into view: one at a time, one per page, none once the box has no more. A page that failed is not asked for again while the end stays in
  // view (the sentence under the list says why); scrolling away from it and back is the next try.
  const cursor = shown?.nextCursor ?? null;
  const sentinel = useRef<HTMLDivElement>(null);
  const loading = useRef(false);
  const failedAt = useRef<string | null>(null);
  const showMore = async () => {
    if (loading.current) return;
    loading.current = true;
    setMoreBusy(true);
    const asked = wanted() + 1;
    const from = cursor;
    pages.current = { key, n: asked };
    try {
      await read.reload();
    } finally {
      // the read puts the count back when the page wouldn't load
      if (pages.current.key === key && pages.current.n < asked) failedAt.current = from;
      loading.current = false;
      setMoreBusy(false);
    }
  };
  const showMoreRef = useRef(showMore);
  showMoreRef.current = showMore;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || cursor == null || typeof IntersectionObserver === "undefined") return;
    failedAt.current = null;
    const watch = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (!last) return;
      if (!last.isIntersecting) {
        failedAt.current = null;
        return;
      }
      if (loading.current || failedAt.current === cursor) return;
      void showMoreRef.current();
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [cursor, key]);

  const userFiltered = isFiltered({ projects, kinds });
  const clear = () => {
    setProjects([]);
    setKinds([]);
  };
  const onActed = (row: Row) => setActed((s) => new Set(s).add(row.id));
  const total = shown ? Object.values(shown.counts.byKind).reduce((n, c) => n + c, 0) : 0;
  const empty = shown != null && total === 0 && !userFiltered;
  const failed = shown == null && (read.error != null || read.unsupported);

  const row = (r: Row) => <ArtifactRow key={r.id} row={r} projectName={project ? null : r.projectName} acted={acted.has(r.id)} onActed={onActed} />;
  const rows = shown?.rows ?? [];

  return (
    <div className="wm-screen wm-artifacts" data-screen={project ? "wm-artifacts-project" : "wm-artifacts-all"}>
      {!project && (
        <div className="wm-top">
          {onOpenMenu && <WmMenuButton open={menuOpen} onOpen={onOpenMenu} />}
          <b>Artifacts</b>
        </div>
      )}
      <div className="wm-page">
        <h1>Artifacts</h1>
        {project && <p className="wm-lede">Everything the agents made for you in {project.name}: links, text to paste, files and reports. Each one links back to its task and to the message that asked for it.</p>}
        {failed ? (
          <div className="wm-card wm-sec">
            <ReadState loading={false} error={read.error ?? "This box doesn’t answer that yet."} subject="artifacts" onRetry={() => void read.reload()} />
          </div>
        ) : shown == null ? (
          <ReadState loading={read.loading} error={null} subject="artifacts" onRetry={() => void read.reload()} />
        ) : (
          !empty && (
            <>
              <div className="wm-fgroups" data-testid="wm-artifact-filters">
                {!project && <FilterRow label="Project" chips={projectChips(shown.counts.byProject, projects, nameOf)} onPick={(v) => setProjects(v === "*" ? [] : toggled(projects, v))} />}
                <FilterRow label="Type" chips={kindChips(shown.counts.byKind, kinds)} onPick={(v) => setKinds(v === "*" ? [] : toggled(kinds, v as ArtifactKind))}>
                  {!project && userFiltered && (
                    <button type="button" className="wm-btn wm-btn-ghost wm-fclear" onClick={clear}>
                      Clear filters
                    </button>
                  )}
                </FilterRow>
              </div>
              <div aria-busy={read.loading || moreBusy || undefined} data-testid="wm-artifact-list">
                {rows.length === 0 ? (
                  <div className="wm-card">
                    <p className="wm-fnone">{project ? "Nothing of this kind yet." : "No artifacts match these filters."}</p>
                  </div>
                ) : project ? (
                  <div className="wm-card">{rows.map(row)}</div>
                ) : (
                  dayCards(rows, nowMs()).map((d) => (
                    <section key={d.label} className="wm-card wm-dayc" aria-label={d.label} data-testid="wm-artifact-day">
                      <h2 className="wm-dayh">{d.label}</h2>
                      {d.rows.map(row)}
                    </section>
                  ))
                )}
              </div>
              {cursor != null && <div ref={sentinel} className="wm-sentinel" aria-hidden="true" data-testid="wm-artifact-more" />}
              {read.refreshError && (
                <p className="wm-err wm-fnote" role="alert">
                  {read.refreshError}
                </p>
              )}
              {project && rows.length > 0 && <p className="wm-fnote">Images, plans and links pasted in the conversation stay in the conversation’s Artifacts panel, as today.</p>}
            </>
          )
        )}
      </div>
    </div>
  );
}
