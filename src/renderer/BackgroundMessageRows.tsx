// ===== Background messages in the transcript (proposal A: source rows) =====
//
// A background user message (a scheduled check, a webhook, a message from another chat, a plugin result, a tracker question) is not drawn as the
// user's own bubble. It is ONE quiet row naming where it came from, with Manta's reply folded under it (first line visible). Opening the row shows
// what was sent and the whole reply. A reply that asks the user something is never folded: the row stays and the reply is drawn in full.
//
// Native <details>/<summary> (modern-web-guidance: accordion): keyboard and assistive-tech behaviour come from the platform. The open state lives in
// the shared expansion store (toolGroupExpansion), keyed by the row's message id, because Virtuoso unmounts a row that scrolls away and a re-render
// must not close what the user opened. The opened body is only mounted while open: a day of "nothing changed" replies costs no markdown work.
//
// Drawn by Transcript.tsx in place of a row's MessageRow; the pure planning (which messages fold into which row) is backgroundMessages.ts.

import { memo } from "react";
import { Clock, Flag, MessagesSquare, Plug, Webhook } from "lucide-react";
import type { OpencodeMessage, TruncationView } from "../shared/types";
import { MessageRow } from "./MessageRow";
import { Linkified } from "./Linkified";
import { DisclosureChevron } from "./ToolGroup";
import { setGroupExpanded, useGroupExpanded } from "./toolGroupExpansion";
import type { Block } from "./toolActivity";
import type { StepsSummary } from "./work/stepSummary";
import type { MediaEntry, WidgetEntry } from "./chatUtils";
import { bgGroupKey, bgRowKey, bgSentKey, describeUnit, digestUnits, sentPreview, timeSpan, type BackgroundBlock, type BackgroundKind, type BackgroundUnit, type SourceNames } from "./backgroundMessages";

const ICONS: Record<BackgroundKind, typeof Clock> = {
  schedule: Clock,
  webhook: Webhook,
  peer: MessagesSquare,
  plugin: Plug,
  tracker: Flag,
};

/** What a folded reply needs to draw itself exactly as it would as an ordinary row (all stable references from the panel's memos). */
export type ReplyDrawing = {
  showThinking: boolean;
  turnInfo: Map<string, { turnDurationMs: number | null; turnTokens: number | null; verbSeedId: string | null }>;
  finishByMessageId: Map<string, TruncationView>;
  mediaByMessageId: Map<string, MediaEntry>;
  widgetsByMessageId: Map<string, WidgetEntry>;
  liveMediaHandles: ReadonlySet<string>;
  blocksByMessage: Map<string, Block[]>;
  /** Work modes: the "N steps" line of a folded reply, by message id (absent with the switch off). */
  stepsByMessage?: ReadonlyMap<string, StepsSummary>;
};

const NO_BLOCKS: Block[] = [];

function Replies({ replies, d }: { replies: ReadonlyArray<OpencodeMessage>; d: ReplyDrawing }) {
  return (
    <>
      {replies.map((m) => (
        <MessageRow
          key={m.info.id}
          msg={m}
          showThinking={d.showThinking}
          turnDurationMs={d.turnInfo.get(m.info.id)?.turnDurationMs ?? null}
          turnTokens={d.turnInfo.get(m.info.id)?.turnTokens ?? null}
          verbSeedId={d.turnInfo.get(m.info.id)?.verbSeedId ?? null}
          truncation={d.finishByMessageId.get(m.info.id) ?? m.view?.truncation ?? null}
          commandInfo={null}
          media={d.mediaByMessageId.get(m.info.id) ?? null}
          liveMediaHandles={d.liveMediaHandles}
          widget={d.widgetsByMessageId.get(m.info.id) ?? null}
          blocks={d.blocksByMessage.get(m.info.id) ?? NO_BLOCKS}
          steps={d.stepsByMessage?.get(m.info.id) ?? null}
        />
      ))}
    </>
  );
}

/** `<label> · <name> · <cadence>`: the part of the row that names the sender. */
function SourceName({ unit, names }: { unit: BackgroundUnit; names: SourceNames }) {
  const d = describeUnit(unit, names);
  return (
    <span className="min-w-0">
      <span className={`font-semibold ${unit.failed ? "text-danger" : "text-text"}`}>{d.label}</span>
      {d.name && <span className="text-text-faint"> · </span>}
      {d.name && <span>{d.name}</span>}
      {d.cadence && <span className="text-text-faint"> · {d.cadence}</span>}
    </span>
  );
}

const SUMMARY_GRID =
  "grid grid-cols-[16px_16px_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1 px-2 py-1 rounded-md cursor-pointer list-none " +
  "[&::-webkit-details-marker]:hidden hover:bg-fill-hover text-label text-text-muted";

/** The one-line preview under a closed row: what the sender said when it matters (a failure), then Manta's first line. */
function Preview({ unit, names }: { unit: BackgroundUnit; names: SourceNames }) {
  const { preview } = describeUnit(unit, names);
  const waiting = unit.replies.length === 0;
  return (
    <span className={`col-start-3 col-span-2 truncate group-open/row:hidden ${unit.failed ? "text-danger" : "text-text-muted"}`}>
      {preview.lead && <span>{preview.lead}</span>}
      {preview.lead && (preview.reply || waiting) && <span className="text-text-faint"> · </span>}
      {waiting ? (
        <span className="text-text-faint">Manta hasn’t replied yet</span>
      ) : (
        preview.reply && (
          <>
            <span className="text-text-faint">Manta: </span>
            {preview.reply}
          </>
        )
      )}
    </span>
  );
}

/** What was sent, as the box wrote it (the prompt, wrapper text and all): the first thing the opened row shows. */
function SentText({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="text-micro uppercase text-text-faint">What was sent to Manta</div>
      <div className="font-mono text-meta whitespace-pre-wrap break-words bg-fill border border-border-subtle rounded-md px-3 py-2 text-text-muted max-h-[200px] overflow-auto">
        <Linkified text={text} />
      </div>
    </div>
  );
}

/** One source row: closed = label · name · cadence · time over Manta's first line; open = what was sent, then the whole reply. */
export const SourceRow = memo(function SourceRow({ unit, names, drawing, storeKey }: { unit: BackgroundUnit; names: SourceNames; drawing: ReplyDrawing; storeKey?: string }) {
  const key = storeKey ?? bgRowKey(unit.id);
  const [open] = useGroupExpanded(key);
  const Icon = ICONS[unit.kind];
  const d = describeUnit(unit, names);
  return (
    <details
      className="manta-bg-src group/row"
      data-testid="background-source-row"
      data-kind={unit.kind}
      data-failed={unit.failed ? "" : undefined}
      data-message-id={unit.id}
      open={open}
      onToggle={(e) => setGroupExpanded(key, e.currentTarget.open)}
    >
      <summary className={SUMMARY_GRID}>
        <DisclosureChevron open={open} />
        <Icon size={14} aria-hidden="true" className={`mt-px ${unit.failed ? "text-danger" : "text-text-faint"}`} />
        <SourceName unit={unit} names={names} />
        <span className="text-meta tabular-nums text-text-faint">{d.time}</span>
        <Preview unit={unit} names={names} />
      </summary>
      {open && (
        <div className="ml-[42px] mt-1 mb-2 flex flex-col" style={{ gap: "var(--block-gap)" }}>
          <SentText text={d.sent} />
          {unit.replies.length > 0 && (
            <div className="flex flex-col" style={{ gap: "var(--block-gap)" }}>
              <div className="text-micro uppercase text-text-faint">Manta’s reply</div>
              <Replies replies={unit.replies} d={drawing} />
            </div>
          )}
        </div>
      )}
    </details>
  );
});

/**
 * A background message whose reply asks the user something: the source row stays (closed on what was sent: the question is the point), and the
 * reply is drawn in full below it. The question card itself is the transcript tail's, as for any question.
 */
const AskingRow = memo(function AskingRow({ unit, names, drawing }: { unit: BackgroundUnit; names: SourceNames; drawing: ReplyDrawing }) {
  const key = bgSentKey(unit.id);
  const [open] = useGroupExpanded(key);
  const Icon = ICONS[unit.kind];
  const d = describeUnit(unit, names);
  const lead = sentPreview(unit.kind, d.sent);
  return (
    <div className="flex flex-col" style={{ gap: "var(--block-gap)" }} data-testid="background-asking" data-message-id={unit.id}>
      <details className="manta-bg-src group/row" data-testid="background-source-row" data-kind={unit.kind} open={open} onToggle={(e) => setGroupExpanded(key, e.currentTarget.open)}>
        <summary className={SUMMARY_GRID}>
          <DisclosureChevron open={open} />
          <Icon size={14} aria-hidden="true" className="mt-px text-text-faint" />
          <SourceName unit={unit} names={names} />
          <span className="text-meta tabular-nums text-text-faint">{d.time}</span>
          <span className="col-start-3 col-span-2 truncate group-open/row:hidden text-text-muted">{lead}</span>
        </summary>
        {open && (
          <div className="ml-[42px] mt-1 mb-2">
            <SentText text={d.sent} />
          </div>
        )}
      </details>
      <Replies replies={unit.replies} d={drawing} />
    </div>
  );
});

/**
 * A run of background messages nothing interrupted (proposal B): ONE block. Closed, it says how many and over what time, then one line per source
 * ("App Store review check ×3 — latest: …"; failures first and always listed). Open, it lists each message as an ordinary source row, in order.
 * Same native disclosure and shared open state as a row, keyed by the block's first message, so a check joining the block while it is open (or while
 * the user scrolls) neither closes it nor moves what is on screen.
 */
const GroupBlock = memo(function GroupBlock({ units, names, drawing }: { units: ReadonlyArray<BackgroundUnit>; names: SourceNames; drawing: ReplyDrawing }) {
  const key = bgGroupKey(units[0].id);
  const [open] = useGroupExpanded(key);
  const failed = units.filter((u) => u.failed).length;
  const { lines, more } = digestUnits(units, names);
  return (
    <details
      className="manta-bg-group group/grp rounded-lg border border-border bg-bg-elev"
      data-testid="background-group"
      data-count={units.length}
      data-message-id={units[0].id}
      open={open}
      onToggle={(e) => setGroupExpanded(key, e.currentTarget.open)}
    >
      <summary className="flex flex-col gap-1 px-3 py-2 rounded-lg cursor-pointer list-none [&::-webkit-details-marker]:hidden hover:bg-fill text-label">
        <span className="flex items-center gap-2">
          <DisclosureChevron open={open} />
          <span className="font-semibold text-text">{units.length} background updates</span>
          <span className="text-text-faint">· {timeSpan(units)}</span>
          {failed > 0 && <span className="text-danger font-semibold whitespace-nowrap">· {failed} failed</span>}
        </span>
        <span className="group-open/grp:hidden flex flex-col gap-1 ml-6 text-text-muted" data-testid="background-digest">
          {lines.map((l) => {
            const Icon = ICONS[l.kind];
            return (
              <span key={l.key} className={`flex items-start gap-2 min-w-0 ${l.failed ? "text-danger" : ""}`} data-failed={l.failed ? "" : undefined}>
                <Icon size={14} aria-hidden="true" className={`mt-px shrink-0 ${l.failed ? "" : "text-text-faint"}`} />
                <span className="truncate">
                  <span className={`font-semibold ${l.failed ? "" : "text-text"}`}>{l.name}</span>
                  {l.failed && <span> failed</span>}
                  {l.count > 1 && <span> ×{l.count}</span>}
                  {l.text && <span> — {l.count > 1 ? "latest: " : ""}{l.text}</span>}
                </span>
              </span>
            );
          })}
          {more > 0 && <span className="ml-6 text-text-faint">+{more} more</span>}
        </span>
      </summary>
      {open && (
        <div className="px-2 pb-2 flex flex-col gap-1 border-t border-border-subtle pt-1">
          {/* newest first: the latest update is the one a person opens the group for */}
          {[...units].reverse().map((u) => (
            <SourceRow key={u.id} unit={u} names={names} drawing={drawing} />
          ))}
        </div>
      )}
    </details>
  );
});

/** What the transcript list draws for the row that stands for a background block. */
export const BackgroundBlockRow = memo(function BackgroundBlockRow({ block, names, drawing }: { block: BackgroundBlock; names: SourceNames; drawing: ReplyDrawing }) {
  if (block.type === "group") return <GroupBlock units={block.units} names={names} drawing={drawing} />;
  return block.unit.asks ? <AskingRow unit={block.unit} names={names} drawing={drawing} /> : <SourceRow unit={block.unit} names={names} drawing={drawing} />;
});
