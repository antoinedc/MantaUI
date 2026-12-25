// Activity on the project page (UI build plan row 4; round 6 §2, round 9 §5, mockup `#act`): one continuous line down the left with a logo for each row, the label column (Earlier, Now,
// Next) at its left, the model on each row. Earlier is ONE summary row until you press "Show all N" (then every row of the window, oldest first, and "Hide"); Now is a row per task
// (a task with two runs is one row), its rail the brand gradient; Next is queued, waits, open, scheduled, its rail dashed. A row that is about a task opens the task panel; a wait or a
// schedule is not a button (nothing to open). The range select changes the window the earlier rows cover. Under 760 px the label column goes; the rail and the logos stay.

import { useId, useMemo, useState } from "react";
import type { WorkProject } from "../../shared/workTypes";
import { nowMs, useAgeTick } from "../clock";
import { useModelCatalog } from "../modelCatalog";
import { ReadState } from "./ReadState";
import { StatusLogo } from "./StatusLogo";
import { TaskRefs } from "./TaskRefs";
import { FailureActions } from "./FailureActions";
import { loadActivity } from "./activityLoad";
import { catalogueOf, earlierLines, earlierRowView, nextRowViews, nowRowView, rangeOptions, rangeStart, type Range, type RowView } from "./projectView";
import { openWorkItem } from "./taskPanelStore";
import { useWorkRead } from "./useWorkRead";
import { useRecoveryOn } from "./workModes";

type Earlier = WorkProject["earlier"];

function RowLi({ r, label, first, last, gap, project }: { r: RowView; label: string | null; first: boolean; last: boolean; gap: boolean; project: string }) {
  // a long title or activity line is one line with an ellipsis (the whole text is in `title`, and in the task panel a press opens)
  const body = (
    <>
      <span className="wm-bt">
        <span className="wm-t wm-1line" title={r.title}>
          {r.number != null && <span className="wm-id">#{r.number}</span>}
          {r.title}
        </span>
        {r.sub && (
          <span className={r.recovering ? "wm-s wm-rec-line" : "wm-s wm-1line"} title={r.sub}>
            {r.recovering && <><b>Recovering</b> · </>}
            {r.sub}
          </span>
        )}
      </span>
      <span className="wm-r">
        {r.time}
        {r.who && <span className="wm-mdl">{r.who}</span>}
      </span>
    </>
  );
  return (
    <li className={`wm-row ${r.phase}${first ? " first" : ""}${last ? " last" : ""}${gap ? " gap" : ""}${r.failure ? " has-fail" : ""}`} data-testid="wm-activity-row" data-phase={r.phase}>
      <span className={`wm-ph${r.phase === "now" ? " on" : ""}`}>{label}</span>
      <span className="wm-rl">
        <span className="wm-dotbg">
          <StatusLogo state={r.logo} label={r.recovering ? "Recovering" : undefined} />
        </span>
      </span>
      {r.item != null ? (
        <button type="button" className="wm-b" onClick={() => openWorkItem({ item: r.item as string, project, number: r.number, title: r.title })}>
          {body}
        </button>
      ) : (
        <div className="wm-b wm-b-still">{body}</div>
      )}
      {r.failure && r.item != null && <FailureActions project={project} item={r.item} number={r.number} title={r.title} actions={r.failure.actions} endReason={r.failure.endReason} model={r.failure.model} />}
    </li>
  );
}

export function Activity({ project, data, earlier }: {
  project: string;
  data: WorkProject;
  /** Earlier as it was when the visit began: it keeps its boundary for the rest of the visit (the box moves its own once the page has been looked at). */
  earlier: Earlier;
}) {
  const headId = useId();
  const [range, setRange] = useState<Range>("look");
  const [expanded, setExpanded] = useState(false);
  const { models } = useModelCatalog();
  const catalogue = useMemo(() => catalogueOf(models), [models]);
  useAgeTick(); // "28 min" moves on its own (a render, never a read)
  const now = nowMs();

  const options = rangeOptions({ lastLookedAt: data.lastLookedAt, earlier });
  const recovery = useRecoveryOn();
  const summary = range === "look" ? earlierLines(earlier, undefined, { recovery }) : null;
  // the rows of the window: asked for only when they are shown (Show all, or a range of its own); the box's hints refetch them like any other read
  const after = rangeStart(range, earlier?.since ?? null, now);
  const wantRows = range !== "look" || (expanded && summary != null);
  const rows = useWorkRead(wantRows ? () => loadActivity(project, after) : null, `${project}:${range}:${wantRows}:${range === "look" ? (earlier?.since ?? "") : ""}`, { project });

  const nowRows = data.now.map((r) => nowRowView(r, now, catalogue));
  const nextRows = nextRowViews(data.next, now, catalogue);
  const earlierRows = wantRows ? (rows.data ?? []).map((r) => earlierRowView(r, now, catalogue, recovery)) : [];

  // the rows, in the order they are drawn, each knowing whether it opens a phase (its label, its gap) and whether it is the first or last of the line
  const drawn: Array<{ r: RowView; label: string | null; gap: boolean }> = [];
  const phase = (list: RowView[], label: string, withGap: boolean) =>
    list.forEach((r, i) => drawn.push({ r, label: i === 0 ? label : null, gap: i === 0 && withGap && drawn.length > 0 }));
  if (range !== "look") phase(earlierRows, "Earlier", false);
  else if (expanded) earlierRows.forEach((r) => drawn.push({ r, label: null, gap: false }));
  phase(nowRows, "Now", true);
  phase(nextRows, "Next", true);
  const summaryOn = range === "look" && summary != null;
  const total = summaryOn ? 1 + drawn.length : drawn.length;
  if (total === 0 && !(wantRows && (rows.loading || rows.error != null))) return null;

  return (
    <section className="wm-sec" aria-labelledby={headId} data-testid="wm-activity">
      <div className="wm-acth">
        <h2 id={headId}>Activity</h2>
        <select aria-label="Show activity since" value={range} onChange={(e) => setRange(e.target.value as Range)}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <div className="wm-card wm-actcard">
        <ol className="wm-act">
          {summaryOn && summary && (
            <li className="wm-row first" data-testid="wm-earlier">
              <span className="wm-ph">Earlier</span>
              <span className="wm-rl">
                <span className="wm-dotbg">
                  <StatusLogo state="ok" />
                </span>
              </span>
              <div className="wm-esum">
                <span className="wm-l1" data-testid="wm-earlier-l1">
                  {summary.line1}
                </span>
                {summary.line2 && (
                  <span className="wm-l2" data-testid="wm-earlier-l2">
                    <TaskRefs text={summary.line2} project={project} />
                  </span>
                )}
                <button type="button" className="wm-btn" aria-expanded={expanded} onClick={() => setExpanded((x) => !x)}>
                  {expanded ? "Hide" : `Show all ${earlier?.total ?? ""}`.trim()}
                </button>
              </div>
            </li>
          )}
          {wantRows && (rows.loading || rows.error != null) && (
            <li className="wm-row wm-act-note">
              <span />
              <span />
              <div className="wm-b wm-b-still">
                <ReadState loading={rows.loading} error={rows.error} subject="earlier activity" onRetry={() => void rows.reload()} />
              </div>
            </li>
          )}
          {drawn.map(({ r, label, gap }, i) => (
            <RowLi key={r.key} r={r} label={label} first={!summaryOn && i === 0} last={i === drawn.length - 1} gap={gap} project={project} />
          ))}
        </ol>
      </div>
    </section>
  );
}
