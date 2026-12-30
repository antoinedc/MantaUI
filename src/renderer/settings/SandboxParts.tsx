// Settings → Servers, the Sandboxes section: one always-open panel per provider, with its two limits to set and nothing to press.
// Every name, limit and price comes from the box's entry. Design: docs/screens/servers/freestyle-mockup.html; spec
// docs/superpowers/specs/2026-12-26-freestyle-on-servers-page.md. CSS: `.wm-sandbox*` in settingsWm.css.

import type { Sandbox, ServersList } from "../../shared/servers";
import { UpdateBoxNote } from "../components/UpdateBoxNote";
import { LimitField } from "./LimitField";
import { RowText } from "./ServersParts";
import { describeSandbox, sandboxView, type SandboxView } from "./serversView";

/** A state line, with the secret's name as code. */
function Line({ text, secret }: { text: string; secret: string }) {
  const parts = text.split(secret);
  return (
    <p className="wm-sandbox-line mt-1 text-meta text-text-muted">
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 && <code className="font-mono [overflow-wrap:anywhere]">{secret}</code>}
          {part}
        </span>
      ))}
    </p>
  );
}

function Figures({ figures }: { figures: SandboxView["figures"] }) {
  if (!figures) return null;
  if (figures === "nothing") return <p className="wm-sandbox-figs">Nothing has run here yet</p>;
  return (
    <p className="wm-sandbox-figs">
      <span>
        <b>{figures.cost}</b> {figures.period}
      </span>{" "}
      <span>
        <b>{figures.hours}</b> agent hours
      </span>{" "}
      <span>
        <b>{figures.perHour}</b> per agent hour
      </span>
    </p>
  );
}

function Days({ name, days }: { name: string; days: SandboxView["days"] }) {
  return (
    <table className="wm-sandbox-table">
      <caption className="sr-only">{name}: usage by day</caption>
      <thead>
        <tr>
          <th scope="col">Day</th>
          <th scope="col">Cost</th>
          <th scope="col">
            <span className="sr-only">Agent </span>Hours
          </th>
          <th scope="col">Per hour</th>
        </tr>
      </thead>
      <tbody>
        {days.map((d) => (
          <tr key={d.label}>
            <th scope="row">{d.label}</th>
            <td>{d.cost}</td>
            <td>{d.hours}</td>
            <td>{d.perHour}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Unsaved({ name, unsaved }: { name: string; unsaved: NonNullable<SandboxView["unsaved"]> }) {
  return (
    <div>
      <table className="wm-sandbox-table wm-sandbox-unsaved">
        <caption className="sr-only">
          {name}: {unsaved.heading}, first to be deleted on top
        </caption>
        <thead>
          <tr>
            <th scope="col" className="text-warn">
              {unsaved.heading}
            </th>
            <th scope="col">Files deleted on</th>
          </tr>
        </thead>
        <tbody>
          {unsaved.rows.map((r, i) => (
            <tr key={i}>
              <th scope="row">
                {r.title} <small className="text-meta text-text-faint">{r.project}</small>
              </th>
              <td>{r.deletedOn}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="wm-sandbox-keep">{unsaved.keep}</p>
    </div>
  );
}

function Limits({ sandbox, onSaved }: { sandbox: Sandbox; onSaved: () => Promise<void> }) {
  if (!sandbox.limits) return null;
  if (sandbox.limits === "unreadable") {
    return <p className="wm-sandbox-unreadable mt-2 text-meta text-warn">The limits can’t be changed here: your box’s {sandbox.name} settings file can’t be read. Ask Manta to fix it.</p>;
  }
  return (
    <div className="wm-limits">
      <LimitField id={`limit-${sandbox.id}-usd`} name="dailyUsd" label="Dollars a day" value={sandbox.dailyUsd} onSaved={onSaved} />
      <LimitField id={`limit-${sandbox.id}-machines`} name="maxMachines" label="Machines at once" value={sandbox.maxRunning} onSaved={onSaved} />
    </div>
  );
}

function SandboxPanel({ sandbox, now, onSaved }: { sandbox: Sandbox; now: number; onSaved: () => Promise<void> }) {
  const { tone, word, why } = describeSandbox(sandbox, now);
  const view = sandboxView(sandbox, now);
  return (
    <li data-sandbox-id={sandbox.id} className="wm-card wm-sandbox">
      <div>
        <div className="wm-sandbox-head">
          <RowText name={sandbox.name} tone={tone} word={word} why="" readings={view.readings} />
          <Figures figures={view.figures} />
        </div>
        {why && <Line text={why} secret={sandbox.secret} />}
        <Limits sandbox={sandbox} onSaved={onSaved} />
        {(view.days.length > 0 || view.unsaved) && (
          <div className="wm-sandbox-body" data-two={view.days.length > 0 && view.unsaved ? true : undefined}>
            {view.days.length > 0 && <Days name={sandbox.name} days={view.days} />}
            {view.unsaved && <Unsaved name={sandbox.name} unsaved={view.unsaved} />}
          </div>
        )}
        {view.each && <p className="mt-2 text-meta text-text-faint">{view.each}</p>}
      </div>
    </li>
  );
}

/** `list`: null while it loads. */
export function SandboxSection({ list, onSaved }: { list: ServersList | null; onSaved: () => Promise<void> }) {
  const now = Date.now();
  return (
    <section aria-labelledby="sandboxes-h" className="pt-3">
      <h2 id="sandboxes-h" className="wm-group-h">
        Sandboxes
      </h2>
      {!list ? (
        <ul className="wm-card" aria-busy="true" aria-label="Loading sandboxes">
          <li>
            <span className="mb-3 block h-2 w-36 rounded-xs bg-fill-active motion-safe:animate-pulse" />
            <span className="block h-2 w-72 rounded-xs bg-fill-active motion-safe:animate-pulse" />
          </li>
        </ul>
      ) : !list.sandboxes ? (
        <UpdateBoxNote text="Update your box to see sandboxes here" />
      ) : (
        <ul className="grid gap-3">
          {[...list.sandboxes]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((s) => (
              <SandboxPanel key={s.id} sandbox={s} now={now} onSaved={onSaved} />
            ))}
        </ul>
      )}
    </section>
  );
}
