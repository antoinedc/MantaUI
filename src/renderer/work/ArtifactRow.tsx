// ArtifactRow — one thing an agent made for the person (UI build plan row 8; round 7 §3, 7b, 7e, 7f; mockup `.arow`). The one row of Ready for you (Home, Overview), the project's Artifacts tab and the
// global Artifacts screen; lane B's compact chat card reuses the pieces exported here (`KindTile`, `ActionGlyph`, `actOn` of readyView.ts, `openArtifactContext`).
//
//   kind tile · title (a button: its Context panel; a routine's report leads with the routine's name and its title opens the run's report page, like Read) [project pill, only where the list mixes projects]
//   "Dev with Sonnet 5.5 today at 9:58 AM"                                          [Copy | Open | Download | Read: 116 px] [×: 32 px slot]
//
// An unopened artifact (`row.ready`) has a bold title and a blue primary: nothing else says "new" (no label, no dot, no band). The primary action sits in a fixed 116 px slot and Dismiss is a quiet × in
// its own 32 px slot, so the primaries of a list line up. Dismiss exists only where the caller gives `onDismiss` (the Ready sections); where it is not given, no slot is left for it.
// A press ends visibly: the action's own outcome as a line under the row, or the sentence that says why not; the row stays bold until the action worked.
// A control with nothing behind it is not drawn (UI build plan §0 rule 2): no `artifacts:get` → the title is plain text; a link or file past its expiry has no action, only the sentence.

import { useState } from "react";
import type { ArtifactRow as Row } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { projectHue } from "../../shared/projectHue.mjs";
import { useTaskModelLabel } from "../taskModel";
import { nowMs } from "../clock";
import { openArtifactContext, openArtifactRead } from "./artifactPanelStore";
import { ACTION_LABEL, KIND_LABEL, actOn, artifactSub, expiredNote, rowWords, type Performed } from "./readyView";
import { researchTag } from "./researchView";
import { routineReportOf } from "./routineReportStore";

const KIND_PATH: Record<Row["kind"], string> = {
  text: "M3 4h10M3 7h10M3 10h7M3 13h5",
  link: "M7 9a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8M9 7a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.8-.8",
  file: "M4 2h5l3 3v9H4zM9 2v3h3",
  report: "M3 2.5h10v11H3zM5.5 6h5M5.5 8.5h5M5.5 11h3",
  page: "M2.5 3h11v10h-11zM2.5 6h11M5 8.5h3M5 10.5h6",
};
const ACTION_PATH: Record<Row["action"], string> = {
  copy: "M5 5h8v8H5zM3 10.5V4a1 1 0 0 1 1-1h6.5",
  open: "M9 3h4v4M13 3 7.5 8.5M11.5 9.5V13H3V4.5h3.5",
  download: "M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13h10",
  read: "M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
};

const Glyph = ({ d, size }: { d: string; size: number }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

/** The kind's tile (its name is the tooltip: the kind is not in the subline). */
export const KindTile = ({ kind }: { kind: Row["kind"] }) => (
  <span className="wm-akind" title={KIND_LABEL[kind]}>
    <Glyph d={KIND_PATH[kind]} size={16} />
  </span>
);

/** The icon of a primary action (Copy, Open, Download, Read). */
export const ActionGlyph = ({ action }: { action: Row["action"] }) => <Glyph d={ACTION_PATH[action]} size={14} />;

/** Does this transport read an artifact's Context? An older one doesn't: the title is then plain text. */
const canOpenContext = (): boolean => typeof window.api.artifactsGet === "function";

export function ArtifactRow({ row, projectName, acted, leaving = false, onActed, onDismiss }: {
  row: Row;
  /** The project pill: where the list mixes projects (Home, the global screen), left out inside a project. */
  projectName?: string | null;
  /** The row has been acted on (or dismissed): its title drops to regular weight and it has no Dismiss. */
  acted: boolean;
  /** The row is on its way out of Ready for you: faded. */
  leaving?: boolean;
  /** The action worked: the box has the row as seen. */
  onActed: (row: Row) => void;
  /** Dismiss: clear from Ready without opening. Not given: no Dismiss, and no slot for it. */
  onDismiss?: (row: Row) => Promise<void>;
}) {
  const model = useTaskModelLabel(row.model);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const unread = row.ready && !acted;
  const expired = expiredNote(row, nowMs());

  const run = async (go: () => Promise<Performed | void>) => {
    if (busy) return;
    setBusy(true);
    setNote("");
    setError("");
    try {
      const done = await go();
      if (done && "read" in done) openArtifactRead({ title: done.read.title, subtitle: artifactSub(row, model, nowMs()), body: done.read.body, ...(done.read.research ? { research: done.read.research } : {}) });
      else if (done && "note" in done) setNote(done.note);
      onActed(row);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const { lead, sub } = rowWords(row);
  // rows of one routine all lead with its name: the report's title (the visible second line) tells their title buttons and Dismiss buttons apart for assistive technology
  const label = sub ? `${lead}: ${sub}` : lead;
  // a routine's report: the title and Read are ONE action (the run's report page, the row marked seen); every other row's title opens its Context
  const title = routineReportOf(row) ? (
    <button type="button" className={`wm-atitle${unread ? " unread" : ""}`} aria-label={label} title={`${lead}: open this run’s report`} onClick={() => void run(() => actOn(row))}>
      {lead}
    </button>
  ) : canOpenContext() ? (
    <button type="button" className={`wm-atitle${unread ? " unread" : ""}`} title={`${row.title}: what it is and why it was made`} onClick={() => openArtifactContext(row)}>
      {row.title}
    </button>
  ) : (
    <span className={`wm-atitle${unread ? " unread" : ""}`} title={row.title}>
      {row.title}
    </span>
  );

  return (
    <div className={`wm-arow${leaving ? " wm-seen" : ""}`} data-testid="wm-artifact" data-id={row.id} data-unread={unread || undefined}>
      <KindTile kind={row.kind} />
      <div className="wm-abody">
        <div className="wm-tline">
          {projectName && (
            <span className="wm-aproj" style={{ ["--pc" as string]: projectHue(row.project) }}>
              <i />
              {projectName}
            </span>
          )}
          {title}
        </div>
        {sub && (
          <div className="wm-asub" title={sub}>
            {sub}
          </div>
        )}
        <div className="wm-am">
          {row.research && <span className="wm-tag wm-tag-research">{researchTag(row.research)}</span>}
          {artifactSub(row, model, nowMs())}
        </div>
        {row.kind === "text" && row.preview && <div className="wm-apv">{row.preview}</div>}
        <p className="wm-anote" role="status">
          {note || expired}
        </p>
        {error && (
          <p className="wm-err" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="wm-aact">
        {expired ? (
          <span className="wm-abtn" aria-hidden="true" />
        ) : (
          <button type="button" className={`wm-btn wm-abtn${unread ? " wm-btn-p" : ""}`} disabled={busy} onClick={() => void run(() => actOn(row))}>
            <ActionGlyph action={row.action} />
            {ACTION_LABEL[row.action]}
          </button>
        )}
        {onDismiss &&
          (unread ? (
            <button type="button" className="wm-adis" disabled={busy} title="Dismiss: clear from Ready without opening" aria-label={`Dismiss ${label}`} onClick={() => void run(() => onDismiss(row))}>
              <Glyph d="M4 4l8 8M12 4l-8 8" size={14} />
            </button>
          ) : (
            <span className="wm-adis" aria-hidden="true" />
          ))}
      </div>
    </div>
  );
}
