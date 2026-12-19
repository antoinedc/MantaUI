// Ready for you (UI build plan row 2; round 7 §3, round 5 §2): what agents made for the person and they haven't opened. The section is GONE when there is nothing (no heading, no
// "nothing yet" line). A row you acted on stays for 3 s, not bold, then leaves (at once under `prefers-reduced-motion`). Read opens the report in a side panel.

import { useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactRow as Row, ArtifactsReady } from "../../shared/workTypes";
import type { AgentsRead } from "../agents/useAgentsRead";
import { ArtifactRow } from "./ArtifactRow";
import { ReadState } from "./ReadState";
import { Sheet } from "./Sheet";

export const LEAVE_MS = 3000;

const prefersReducedMotion = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function ReadySection({ ready, showProject }: { ready: AgentsRead<ArtifactsReady>; showProject: boolean }) {
  const [acted, setActed] = useState<ReadonlyMap<string, Row>>(new Map());
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [reading, setReading] = useState<{ title: string; body: string } | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const live = timers.current;
    return () => live.forEach(clearTimeout);
  }, []);

  const leave = (row: Row) => {
    if (prefersReducedMotion()) {
      setGone((g) => new Set(g).add(row.id));
      return;
    }
    setActed((m) => new Map(m).set(row.id, row));
    const t = setTimeout(() => {
      timers.current.delete(t);
      setActed((m) => {
        const next = new Map(m);
        next.delete(row.id);
        return next;
      });
      setGone((g) => new Set(g).add(row.id));
    }, LEAVE_MS);
    timers.current.add(t);
  };

  const rows = useMemo(() => {
    const byId = new Map((ready.data?.rows ?? []).map((r) => [r.id, r]));
    // a row the box no longer lists (it was just seen) stays until its three seconds are up
    for (const [id, r] of acted) if (!byId.has(id)) byId.set(id, r);
    return [...byId.values()].filter((r) => !gone.has(r.id)).sort((a, b) => b.createdAt - a.createdAt);
  }, [ready.data, acted, gone]);

  // the report panel outlives the row: its three seconds are up long before the person has read it
  const panel = (
    <Sheet open={reading != null} onClose={() => setReading(null)} title={reading?.title ?? ""}>
      <div className="wm-sheet-body">{reading?.body}</div>
    </Sheet>
  );

  if (ready.error != null) {
    return (
      <>
        <section className="wm-sec" aria-labelledby="wm-ready-h">
          <h2 id="wm-ready-h">Ready for you</h2>
          <ReadState loading={false} error={ready.error} subject="what’s ready for you" onRetry={() => void ready.reload()} />
        </section>
        {panel}
      </>
    );
  }

  return (
    <>
      {rows.length > 0 && (
        <section className="wm-sec" aria-labelledby="wm-ready-h" data-testid="wm-ready">
          <h2 id="wm-ready-h">
            Ready for you <span className="wm-new">New</span>
          </h2>
          <div className="wm-card">
            {rows.map((r) => (
              <ArtifactRow
                key={r.id}
                row={r}
                projectName={showProject ? r.projectName : null}
                acted={acted.has(r.id)}
                onActed={leave}
                onDismiss={async (row) => {
                  const done = await window.api.artifactsDismiss({ id: row.id });
                  if (!done.ok) throw new Error("The box didn’t take that. Try again.");
                }}
                onRead={(_row, read) => setReading(read)}
              />
            ))}
          </div>
        </section>
      )}
      {panel}
    </>
  );
}
