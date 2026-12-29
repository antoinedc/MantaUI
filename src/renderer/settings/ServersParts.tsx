// Settings → Servers (#486): the parts of the page that only draw, plus the Copy button. Design: docs/screens/servers/mockup.html.

import { useEffect, useRef, useState, type RefObject } from "react";
import { Check, Copy, X } from "lucide-react";
import type { ServerBox, ServerRow } from "../../shared/servers";
import { Button } from "../Button";
import { Callout } from "../Callout";
import { ConfirmModal } from "../ConfirmModal";
import { IconButton } from "../IconButton";
import { Modal } from "../Modal";
import { getMantaPreload } from "../preloadAccess";
import { StatePill, type PillTone } from "../work/settingsParts";
import { LimitField } from "./LimitField";
import { UpdateBoxNote } from "../components/UpdateBoxNote";
import { canRemove, describeBox, describeServer, memoryLimitText, serverReadings, serverTime } from "./serversView";

/** "Copy command": says "Copied", or that it couldn't and selects the command (`target`) so the user can copy it by hand. */
export function CopyCommand({ command, target, primary = true, focus = false }: { command: string; target: RefObject<HTMLElement>; primary?: boolean; focus?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (focus) wrap.current?.querySelector("button")?.focus();
  }, [focus]);
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), state === "copied" ? 2000 : 6000);
    return () => clearTimeout(t);
  }, [state]);
  const copy = async () => {
    try {
      const preload = getMantaPreload();
      if (preload?.clipboardWriteText) await preload.clipboardWriteText(command);
      else await navigator.clipboard.writeText(command);
      setState("copied");
    } catch {
      if (target.current) window.getSelection()?.selectAllChildren(target.current);
      setState("failed");
    }
  };
  const said = state === "copied" ? "Copied" : state === "failed" ? "Couldn’t copy. It’s selected: copy it yourself" : "";
  return (
    <span ref={wrap}>
      <Button tone={primary ? "primary" : "default"} onClick={() => void copy()} hook="manta-servers-copy">
        {state === "idle" && <Copy size={14} aria-hidden="true" />}
        {state === "copied" && <Check size={14} aria-hidden="true" />}
        {said || "Copy command"}
      </Button>
      <span role="status" className="sr-only">
        {said}
      </span>
    </span>
  );
}

function Command({ id, command, innerRef }: { id?: string; command: string; innerRef: RefObject<HTMLElement> }) {
  return (
    <code ref={innerRef} id={id} className="block select-all rounded-md border border-border bg-[var(--sunk)] px-3 py-3 font-mono text-code [overflow-wrap:anywhere]">
      {command}
    </code>
  );
}

export const PulseDot = () => <span aria-hidden="true" className="inline-block h-[7px] w-[7px] shrink-0 rounded-full bg-accent motion-safe:animate-pulse" />;

export type PanelState =
  | { phase: "loading"; stopped?: string }
  | { phase: "error"; message: string; stopped?: string }
  | { phase: "command"; addId: string; command: string; expiresAt: number; tailnetOnly: boolean; renewed: boolean; stopped?: string };

export function AddPanel({ panel, joining, headingRef, onClose, onRetry }: {
  panel: PanelState;
  /** The command has been used: the server is setting itself up, or repairing. */
  joining: { name: string; again: boolean } | null;
  headingRef: RefObject<HTMLHeadingElement>;
  onClose: () => void;
  onRetry: () => void;
}) {
  const command = useRef<HTMLElement>(null);
  return (
    <section className="manta-servers-panel rounded-lg border border-border bg-[var(--card)] px-4 py-4 shadow-sm" aria-labelledby="servers-add-h">
      <header className="mb-1 flex items-center justify-between">
        <h2 ref={headingRef} id="servers-add-h" tabIndex={-1} className="text-prose font-semibold outline-none">
          Add a server
        </h2>
        <IconButton icon={<X />} label="Close" onClick={onClose} />
      </header>
      {joining ? (
        <>
          <p className="mt-1 flex items-baseline gap-2 text-body text-text-muted">
            <PulseDot />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <b className="font-medium text-text">{joining.name}</b>
              {joining.again ? " is already here. It’s repairing its connection." : " is setting itself up. It appears in the list when that’s done."}
            </span>
          </p>
          <p className="mt-3 max-w-[68ch] text-meta text-text-faint">This can take a few minutes. If the terminal stops with an error, close this and press Add server for a new command.</p>
        </>
      ) : (
        <>
          {panel.stopped && (
            <p className="mb-3 text-body text-warn">
              The setup on {panel.stopped} stopped. Its terminal says why.{panel.phase === "command" && " Below is a new command for the next try."}
            </p>
          )}
          <ul className="grid max-w-[68ch] list-disc gap-1 pl-5 text-body text-text-muted">
            <li>While a task runs, anyone with root access on the server can read the temporary Claude login it uses. Your full login stays on your box.</li>
            <li>Tasks can use programs on the server that answer on localhost without a password, such as a database.</li>
            <li>The code and history of any project you hand off work in can be copied to it.</li>
          </ul>
          <p className="mt-3 max-w-[68ch] text-meta text-text-faint">
            It needs Linux with systemd on a 64-bit Intel or AMD processor, 2.5 GB of memory and 20 GB of free disk. If something is missing, the command says what and leaves nothing behind.
            {panel.phase === "command" && panel.tailnetOnly && <b> Your box is only on Tailscale, so the server must be on the same tailnet.</b>}
          </p>
          <div className="mb-2 mt-5 flex flex-wrap items-center justify-between gap-2 text-body font-medium">
            <span>Run this in a terminal on the server</span>
            {panel.phase === "command" && <CopyCommand key={panel.command} command={panel.command} target={command} />}
          </div>
          {panel.phase === "loading" && (
            <div className="rounded-md border border-border bg-[var(--sunk)] px-3 py-3" aria-busy="true" aria-label="Getting the command">
              <span className="mb-2 block h-2 w-full rounded-xs bg-fill-active motion-safe:animate-pulse" />
              <span className="block h-2 w-64 rounded-xs bg-fill-active motion-safe:animate-pulse" />
            </div>
          )}
          {panel.phase === "error" && (
            <Callout tone="danger">
              <div role="alert" className="flex items-center justify-between gap-3 text-text">
                <span>{panel.message}</span>
                <Button tone="default" onClick={onRetry}>
                  Try again
                </Button>
              </div>
            </Callout>
          )}
          {panel.phase === "command" && (
            <>
              <Command command={panel.command} innerRef={command} />
              {panel.renewed && <p className="mt-2 text-meta text-warn">The earlier command ran out. This is a new one, so copy it again.</p>}
              <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-text-muted">
                <PulseDot />
                <span>Waiting for the server.</span>
                <span>The command works once, until {serverTime(panel.expiresAt, Date.now())}.</span>
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}

/** What every row shows: the name, a quiet note beside it, the pill, the readings and the reason. */
export function RowText({ name, note, tone, word, why, readings }: { name: string; note?: string; tone: PillTone; word: string; why: string; readings: string[] }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <b tabIndex={-1} data-server-name className="min-w-0 text-body font-[550] [overflow-wrap:anywhere]">
          {name}
        </b>
        {note && <small className="text-meta text-text-faint">{note}</small>}
        <StatePill tone={tone}>{word}</StatePill>
      </div>
      {readings.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-x-4 text-meta text-text-faint">
          {readings.map((r) => (
            <span key={r}>{r}</span>
          ))}
        </div>
      )}
      {why && <p className="mt-1 max-w-[62ch] text-meta text-text-muted">{why}</p>}
    </div>
  );
}

/** The box the user already has: always first, with its task limit and nothing to press (unpairing is on the Box page). */
export function BoxListRow({ box, updateForLimits, onSaved }: {
  box: ServerBox;
  /** The box is too old to have its limits set here, and nothing else on the page says to update it. */
  updateForLimits: boolean;
  onSaved: () => Promise<void>;
}) {
  return (
    <li data-box-row>
      <RowText name={box.name} note="This box" {...describeBox(box)} readings={serverReadings({ ...box, state: "ready" })} />
      {box.limits === "editable" && (
        <div className="wm-limits">
          <LimitField id="limit-box-tasks" name="maxRunningJobs" label="Tasks at once" value={box.places} onSaved={onSaved} />
        </div>
      )}
      {updateForLimits && <UpdateBoxNote text="Update your box to change limits here" className="mt-2 text-meta text-text-faint" />}
      {box.limits === "unreadable" && <p className="mt-2 text-meta text-warn">The task limit can’t be changed here: your box’s settings file can’t be read. Ask Manta to fix it.</p>}
    </li>
  );
}

export function ServerListRow({ server, twin, removing, onRemove, onSaved }: {
  server: ServerRow;
  /** Another row has the same name: say when this one was added. */
  twin: boolean;
  /** Its Remove request is under way. */
  removing: boolean;
  onRemove: () => void;
  onSaved: () => Promise<void>;
}) {
  const now = Date.now();
  const memory = memoryLimitText(server);
  return (
    <li data-server-id={server.id} className="flex items-start justify-between gap-4">
      <div className="min-w-0 flex-1">
        <RowText name={server.name} note={twin ? `added ${serverTime(server.addedAt, now)}` : undefined} {...describeServer(server, now)} readings={serverReadings(server)} />
        {/* (an older box sends no `maxTasks` and can't save one; a server being removed takes no new task) */}
        {server.maxTasks !== undefined && server.state !== "removing" && (
          <div className="wm-limits">
            <LimitField id={`limit-${server.id}-tasks`} name="serverTasks" serverId={server.id} label="Tasks at once" value={server.maxTasks ?? server.memoryPlaces ?? null} onSaved={onSaved} />
          </div>
        )}
        {memory && server.state !== "removing" && <p className="mt-2 max-w-[62ch] text-meta text-text-muted">{memory}</p>}
      </div>
      {canRemove(server) && (
        <div className="shrink-0">
          <Button tone="default" onClick={onRemove} loading={removing} ariaLabel={`Remove ${server.name}`} hook="manta-servers-remove">
            {removing ? "Removing…" : "Remove…"}
          </Button>
        </div>
      )}
    </li>
  );
}

const Which = ({ added }: { added?: string }) => (added ? <p>The one added {added}.</p> : null);

export function RemoveDialog({ open, server, added, onConfirm, onCancel }: {
  open: boolean;
  server: ServerRow;
  /** Set when another server has the same name. */
  added?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const silent = server.since !== undefined;
  const { running, unsaved } = server;
  const unknown = unsaved === null;
  const lost = !!unsaved?.length && (
    <ul className="list-disc pl-5 text-text [overflow-wrap:anywhere]">
      {unsaved.slice(0, 5).map((t, i) => (
        <li key={i}>{t}</li>
      ))}
      {unsaved.length > 5 && <li>and {unsaved.length - 5} more</li>}
    </ul>
  );
  return (
    <ConfirmModal
      open={open}
      title={`Remove ${server.name}?`}
      confirmLabel={lost && !silent ? "Remove and lose this work" : "Remove"}
      onConfirm={onConfirm}
      onCancel={onCancel}
      body={
        <div className="grid gap-3">
          <Which added={added} />
          {silent ? (
            <>
              <p>
                Manta has no contact with it, so it can’t clean it up. Its access ends now.
                {running ? ` Its ${running === 1 ? "task is" : `${running} tasks are`} stopped. Your chat is told and can continue ${running === 1 ? "it from its" : "them from their"} last saved work.` : ""} Next you get a command to clean it up yourself.
              </p>
              {lost && <p>This work is on that server only. It’s deleted when you run the command, or 7 days after the server is back online:</p>}
              {unknown && <p className="text-warn">Manta can’t tell right now if some work is only on that server. If there is, it’s deleted when you run the command, or 7 days after the server is back online.</p>}
            </>
          ) : (
            <>
              <p>
                {running ? `Its ${running === 1 ? "running task finishes" : `${running} running tasks finish`} first, and it gets no new ones. Then ` : ""}
                Manta deletes everything it put there. Your own programs and files stay.
              </p>
              {lost && <p>This work is on that server only and will be lost:</p>}
              {unknown && <p className="text-warn">Manta can’t tell right now if some work is only on this server. If there is, it will be lost.</p>}
            </>
          )}
          {lost}
        </div>
      }
    />
  );
}

/** The clean-up command of a server removed without contact. It is shown only here, so only Done closes it. */
export function CleanupDialog({ open, name, added, command, onDone }: { open: boolean; name: string; added?: string; command: string; onDone: () => void }) {
  const code = useRef<HTMLElement>(null);
  return (
    <Modal size="sm" open={open} label={`${name} was removed`}>
      <div className="space-y-4">
        <h3 className="text-title font-semibold [overflow-wrap:anywhere]">{name} was removed</h3>
        <div className="grid gap-3 text-body text-text-faint">
          <Which added={added} />
          <p>When you can, run this on it to delete what Manta left there. It works at any time.</p>
          <Command command={command} innerRef={code} />
        </div>
        <div className="flex justify-end gap-2">
          <Button tone="default" onClick={onDone}>
            Done
          </Button>
          <CopyCommand command={command} target={code} focus />
        </div>
      </div>
    </Modal>
  );
}
