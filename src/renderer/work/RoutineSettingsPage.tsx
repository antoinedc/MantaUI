// A routine's settings, as a page (work modes; mockup `docs/superpowers/specs/work-modes/routines/settings.html`): what "Change it…" opens, on the report page and on the schedule's page. Two long texts (instructions, memory) next to
// the short settings, so a page and not a side sheet. One level under the report: `← Report | Schedules / <routine> / Settings`.
//
//   Status             the Active switch: it saves at once, as it does on the other pages
//   What it does       Instructions, Kind (Digest or Watch)
//   When it runs       the repeat: every day, weekdays, every week, every month, or a Custom cron
//   What it tells you  Ping me, what happens to a report you haven't read
//   Who runs it        Agent, Model (Auto and the models the box approves: the app's own model menu), What it may do
//   What it remembers  Memory
//   Delete             set apart at the bottom, behind a question whose first answer is "Keep it"
//
// Everything but the switch waits for ONE "Save changes" bar, drawn only once something differs from the box. The page keeps what the person changed (`edits`) apart from what the box has, so a read never overwrites an
// edit and a save sends only the fields that changed (`routineSettingsView.ts`). Leaving with unsaved edits asks first, whoever moves the shell (`shell/leaveGuard.ts`). Saving, a save the box refused (the edits stay and
// the reason is said), what stops a save (empty instructions, a schedule the box can't read: marked on the field, focus goes to the first), paused, a run going, watch, a custom schedule, a routine inside a chat (read-only;
// "Move back" where the box can), loading and couldn't load are all drawn. The last save of a field wins.

import { ChevronDown, TriangleAlert } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Routine, RoutineInput, RoutineKind, RoutineNotify } from "../../shared/routines";
import { nowMs } from "../clock";
import { useModelCatalog } from "../modelCatalog";
import { ModelMenu } from "../ModelMenu";
import { useModelsPicker } from "../modelsPicker";
import { usePackageAgents } from "../packageAgents";
import { useStore } from "../store";
import { errMessage, routinesToast, runAction, useAlive } from "../routinesData";
import { projectLabel, clockHM } from "../routinesView";
import { setLeaveGuard } from "../shell/leaveGuard";
import { WmNavButton } from "../shell/WmNarrow";
import { ConfirmDialog } from "./ConfirmDialog";
import { BackGlyph } from "./RoutineReportPage";
import { useActiveSwitch } from "./ScheduleControls";
import { runWhen } from "./routineReportView";
import {
  NOTIFY_CHOICES,
  REPEATS,
  WEEKDAY_NAMES,
  changedFields,
  cronOf,
  errorsOf,
  isTeamRoutine,
  labelOf,
  listWords,
  liveRunOf,
  nextWords,
  patchOf,
  switchRepeat,
  valuesOf,
  type FieldKey,
  type RepeatDraft,
  type SettingsValues,
} from "./routineSettingsView";
import { cadenceWords, dayLabel } from "./schedulesView";
import { useRoutineDetail } from "./useRoutineDetail";
import { catalogueOf, modelText } from "./projectView";
import { StatusLogo, type LogoState } from "./StatusLogo";
import { WmScroll } from "./WmGlass";

type Edits = Partial<SettingsValues>;
type Save = { state: "idle" } | { state: "saving" } | { state: "failed"; message: string };

const MAX_PROMPT = 8000;
const KIND_CHOICES: ReadonlyArray<{ value: RoutineKind; title: string; help: string }> = [
  { value: "digest", title: "Digest", help: "Every report with findings comes to you." },
  { value: "watch", title: "Watch", help: "Only when it trips a threshold or reaches its conclusion." },
];
const ROLL_UP_CHOICES = [
  { value: "yes", title: "Update it in place", help: "You read one up-to-date report." },
  { value: "no", title: "Add a new report each run", help: "Every run's report stays separate." },
] as const;
const ACCESS_CHOICES = [
  { value: "read", title: "Read and report", help: "Looks at what it needs; changes nothing." },
  { value: "edit", title: "Make changes", help: "Each run works on its own branch." },
] as const;

/** A group of radios with a legend: one card row. */
function Choices<T extends string>({ legend, name, value, choices, disabled, onChange }: {
  legend: string;
  name: string;
  value: T | null;
  choices: ReadonlyArray<{ value: T; title: string; help: string }>;
  disabled: boolean;
  onChange: (v: T) => void;
}) {
  return (
    <fieldset className="wm-fld">
      <legend>{legend}</legend>
      <div className="wm-rs-opts">
        {choices.map((c) => (
          <label key={c.value} className="wm-rs-opt">
            <input type="radio" name={name} value={c.value} checked={value === c.value} disabled={disabled} onChange={() => onChange(c.value)} />
            <b>{c.title}</b>
            <small>{c.help}</small>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Notice({ tone, logo, children }: { tone?: "bad"; logo?: LogoState; children: React.ReactNode }) {
  return (
    <div className={`wm-notice${tone ? ` wm-notice-${tone}` : ""}`} role={tone === "bad" ? "alert" : undefined}>
      {logo && <StatusLogo state={logo} still={logo !== "run"} />}
      {tone === "bad" && <TriangleAlert size={14} aria-hidden="true" className="wm-warn" />}
      <span>{children}</span>
    </div>
  );
}

export function RoutineSettingsPage({ routineId, backLabel, onBack, onOpenSchedules, onOpenSchedule, onDeleted, onChanged, onOpenMenu, menuOpen = false }: {
  routineId: string;
  /** What the way back is called: "Report" when the person came from a run's report, else "Routine". */
  backLabel: string;
  onBack: () => void;
  onOpenSchedules: () => void;
  /** The routine's own page (its runs). */
  onOpenSchedule: () => void;
  /** The routine is gone: leave for the list. */
  onDeleted: () => void;
  /** Something the list and the sidebar's count should pick up. */
  onChanged: () => void;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const alive = useAlive();
  const { detail, setDetail, error, load } = useRoutineDetail(routineId);
  const [edits, setEdits] = useState<Edits>({});
  const [save, setSave] = useState<Save>({ state: "idle" });
  // a Save pressed with something wrong marks the fields; a field marks itself when it is left (an error is never shown while it is being typed, and goes the moment it is fixed)
  const [attempted, setAttempted] = useState(false);
  const [shown, setShown] = useState<{ prompt: boolean; repeat: boolean }>({ prompt: false, repeat: false });
  const [attemptSeq, setAttemptSeq] = useState(0);
  const [leaving, setLeaving] = useState<{ proceed: () => void } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState<"delete" | "move" | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const modelBtn = useRef<HTMLButtonElement>(null);
  const gone = useRef(false);
  const ids = useId();
  const id = (s: string) => `${ids}-${s}`;
  const { models } = useModelCatalog();
  const catalogue = useMemo(() => catalogueOf(models), [models]);
  const approved = useModelsPicker(models).delegateGroups;
  const { agents } = usePackageAgents();

  useEffect(() => title.current?.focus({ preventScroll: true }), []);

  const routine = detail?.routine ?? null;
  const base = useMemo(() => (detail ? valuesOf(detail.routine, detail.memory) : null), [detail]);
  const now = useMemo<SettingsValues | null>(() => base && { ...base, ...edits }, [base, edits]);
  const changed = useMemo(() => (base && now ? changedFields(base, now) : []), [base, now]);
  const errors = useMemo(() => (now ? errorsOf(now) : {}), [now]); // (a Custom cron that never fires takes a moment to work out: not on every render)
  const active = useActiveSwitch(routine ?? { id: routineId, name: "" }, load, onChanged);
  const inChat = routine?.destination.type === "session";
  const team = routine != null && isTeamRoutine(routine);
  const readOnly = (key: FieldKey) => inChat === true || (team && key !== "repeat");
  const dirty = changed.length > 0 && !inChat;

  // the shell asks before it moves away from unsaved edits (every route out goes through App's setter)
  useEffect(() => {
    if (!dirty) return;
    return setLeaveGuard((proceed) => (gone.current ? proceed() : setLeaving({ proceed })));
  }, [dirty]);

  // after a refused save, focus goes to the first field that is marked
  useEffect(() => {
    if (attemptSeq > 0) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [attemptSeq]);

  if (!detail || !routine || !base || !now) {
    return (
      <div className="wm-screen wm-rs" data-screen="wm-routine-settings">
        <TopBar backLabel={backLabel} onBack={onBack} onOpenSchedules={onOpenSchedules} onOpenSchedule={onOpenSchedule} name={null} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
        <WmScroll>
          <div className="wm-fpage">
            <Head title={title} lede={null} />
            {error != null ? (
              <Notice tone="bad">
                <b>Couldn’t load this routine’s settings.</b> {error}
                <button type="button" className="wm-btn" onClick={() => void load()}>
                  Retry
                </button>
              </Notice>
            ) : (
              <div className="wm-skel" aria-busy="true" aria-label="Loading settings">
                <i style={{ height: 64 }} />
                <i style={{ height: 210 }} />
                <i style={{ height: 120 }} />
                <i style={{ height: 150 }} />
              </div>
            )}
          </div>
        </WmScroll>
        </div>
    );
  }

  const { runs } = detail;
  const live = liveRunOf(runs);
  const project = projectLabel(routine);
  const t = nowMs();
  const setField = <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => {
    setEdits((e) => ({ ...e, [key]: value }));
    setSave((s) => (s.state === "failed" ? { state: "idle" } : s));
    if (key === "prompt" && (value as string).trim() !== "") setShown((s) => ({ ...s, prompt: false }));
  };
  // every change of the schedule (a field of it, or the choice of repeat) goes through here: it clears a failed save's message and a mark that has been fixed
  const putRepeat = (next: RepeatDraft) => {
    setEdits((e) => ({ ...e, repeat: next }));
    setSave((s) => (s.state === "failed" ? { state: "idle" } : s));
    if (!errorsOf({ ...now, repeat: next }).repeat) setShown((s) => ({ ...s, repeat: false }));
  };
  const setRepeat = (p: Partial<RepeatDraft>) => putRepeat({ ...now.repeat, ...p });
  const markOnBlur = (field: "prompt" | "repeat") => setShown((s) => ({ ...s, [field]: Boolean(errors[field]) }));
  const showErr = (field: "prompt" | "repeat") => shown[field] && errors[field] != null;

  const errorCount = Object.keys(errors).length;
  const markedCount = (showErr("prompt") ? 1 : 0) + (showErr("repeat") ? 1 : 0);
  const invalid = attempted && markedCount > 0;
  const saving = save.state === "saving";

  const discard = () => {
    setEdits({});
    setAttempted(false);
    setShown({ prompt: false, repeat: false });
    setSave({ state: "idle" });
    routinesToast("info", "Changes discarded.");
  };

  const doSave = async () => {
    if (saving) return;
    if (errorCount > 0) {
      setAttempted(true);
      setShown({ prompt: errors.prompt != null, repeat: errors.repeat != null });
      setAttemptSeq((n) => n + 1);
      return;
    }
    const sent = edits;
    const patch: Partial<RoutineInput> = patchOf(base, now);
    setSave({ state: "saving" });
    let updated: Routine;
    try {
      updated = await window.api.routinesUpdate(routineId, patch);
    } catch (e) {
      if (alive.current) setSave({ state: "failed", message: errMessage(e) });
      return;
    }
    if (!alive.current) return;
    // what the box answered is the new base (its answer has no memory: that is what was sent); the edits that were saved go, any typed meanwhile stay
    setDetail((d) => (d ? { ...d, routine: updated, memory: patch.memory ?? d.memory } : d));
    setEdits((cur) => Object.fromEntries(Object.entries(cur).filter(([k, v]) => v !== sent[k as keyof SettingsValues])) as Edits);
    setSave({ state: "idle" });
    setAttempted(false);
    setShown({ prompt: false, repeat: false });
    routinesToast("info", "Saved. Applies from the next run.");
    onChanged();
  };

  const moveBack = async () => {
    setBusy("move");
    const r = await runAction("move it back to Routines", () => window.api.routinesMoveBack(routineId));
    if (alive.current) setBusy(null);
    if (r) {
      onChanged();
      await load();
    }
  };

  const doDelete = async () => {
    setBusy("delete");
    const r = await runAction(`delete ${routine.name}`, () => window.api.routinesDelete(routineId));
    if (!alive.current) return;
    setBusy(null);
    if (!r) return;
    gone.current = true; // what was unsaved goes with it
    routinesToast("info", r.deleted ? `Deleted ${routine.name}.` : `${routine.name} was already gone.`);
    onChanged();
    onDeleted();
  };

  const specialists = (agents ?? []).filter((a) => !a.error && a.role === "specialist");
  const agentGone = now.agent != null && !specialists.some((a) => a.slug === now.agent);
  const modelLabel = now.model ? `${modelText(`${now.model.providerID}/${now.model.modelID}`, false, catalogue) ?? now.model.modelID}${now.model.variant ? ` · ${now.model.variant}` : ""}` : "Auto";
  const cron = cronOf(now.repeat);
  const memoryRun = routine.memoryUpdatedByRunId ? runs.find((r) => r.id === routine.memoryUpdatedByRunId) : undefined;
  const r = now.repeat;
  const promptShown = showErr("prompt");
  const repeatShown = showErr("repeat");

  const barMessage =
    save.state === "saving" ? "Saving…" : save.state === "failed" ? `Couldn’t save: ${save.message.replace(/[.\s]+$/, "")}. Your changes are still here.` : invalid ? `Fix the ${markedCount === 1 ? "thing" : `${markedCount} things`} marked above to save.` : `Unsaved: ${listWords(changed.map(labelOf))}`;

  return (
    <div className="wm-screen wm-rs" data-screen="wm-routine-settings">
      <TopBar backLabel={backLabel} onBack={onBack} onOpenSchedules={onOpenSchedules} onOpenSchedule={onOpenSchedule} name={routine.name} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
      <WmScroll>
        <div className="wm-fpage">
          <Head title={title} lede={`${routine.name} · ${project}. Changes apply from the next run.`} />

          {inChat && (
            <Notice logo="idle">
              <b>This routine runs inside a chat</b>, so its settings are read-only here.
              {typeof window.api.routinesMoveBack === "function" && (
                <>
                  {" "}
                  Move it back to change them.{" "}
                  <button type="button" className="wm-btn" disabled={busy === "move"} onClick={() => void moveBack()}>
                    Move back to Routines
                  </button>
                </>
              )}
            </Notice>
          )}
          {team && !inChat && (
            <Notice>
              <b>This is one of the team’s own routines.</b> Only its schedule and the Active switch can be changed.
            </Notice>
          )}
          {live && (
            <Notice logo="run">
              <b>A run started at {clockHM(live.startedAt)} and is still going.</b> What you change applies from the next run. When this run ends it may update the memory.
            </Notice>
          )}

          <section className="wm-sec" aria-labelledby={id("sec-status")}>
            <h2 id={id("sec-status")}>Status</h2>
            <div className="wm-card">
              <div className="wm-srowf">
                <div>
                  <div className="wm-t1">{routine.enabled ? "Active" : "Paused"}</div>
                  <small id={id("actsub")}>
                    {routine.enabled ? `${cadenceWords(routine.cron)}${routine.nextRunAt != null && !inChat ? `. Next: ${dayLabel(routine.nextRunAt, t, "long")} at ${clockHM(routine.nextRunAt)}.` : "."}` : "Nothing runs until you switch it back on."}
                  </small>
                </div>
                <label className="wm-switch">
                  <span className="wm-vh">Active</span>
                  <input type="checkbox" role="switch" checked={routine.enabled} disabled={inChat === true || active.busy} aria-describedby={id("actsub")} onChange={(e) => void active.setActive(e.target.checked)} />
                </label>
              </div>
            </div>
            <p className="wm-help">The switch saves at once.</p>
          </section>

          <form ref={form} noValidate aria-labelledby={id("form")} onSubmit={(e) => e.preventDefault()}>
            <span id={id("form")} className="wm-vh">
              Settings of {routine.name}
            </span>

            <section className="wm-sec" aria-labelledby={id("sec-what")}>
              <h2 id={id("sec-what")}>What it does</h2>
              <div className="wm-card">
                <div className="wm-fld">
                  <div className="wm-lrow">
                    <label className="wm-lab" htmlFor={id("prompt")}>
                      Instructions
                    </label>
                    <span className="wm-count">
                      {now.prompt.length.toLocaleString("en")} / {MAX_PROMPT.toLocaleString("en")}
                    </span>
                  </div>
                  <textarea
                    id={id("prompt")}
                    name="prompt"
                    className="wm-ta"
                    value={now.prompt}
                    maxLength={MAX_PROMPT}
                    required
                    disabled={readOnly("prompt")}
                    aria-invalid={promptShown}
                    aria-describedby={promptShown ? id("perr") : id("phelp")}
                    onChange={(e) => setField("prompt", e.target.value)}
                    onBlur={() => markOnBlur("prompt")}
                  />
                  {/* one line under the field: the error takes the help's place while it is shown, so nothing below it moves (a click on a control further down, the one that left this field, must still land) */}
                  {promptShown ? (
                    <p id={id("perr")} className="wm-ferr">
                      <TriangleAlert size={14} aria-hidden="true" />
                      <span>{errors.prompt}</span>
                    </p>
                  ) : (
                    <p id={id("phelp")} className="wm-help">
                      Every run starts from these words. Name a skill with <code>$</code> to use it.
                    </p>
                  )}
                </div>
                <Choices legend="Kind" name="kind" value={now.kind} choices={KIND_CHOICES} disabled={readOnly("kind")} onChange={(v) => setField("kind", v)} />
              </div>
            </section>

            <section className="wm-sec" aria-labelledby={id("sec-when")}>
              <h2 id={id("sec-when")}>When it runs</h2>
              <div className="wm-card">
                <fieldset className="wm-fld">
                  <legend>Repeats</legend>
                  <div className="wm-segr">
                    {REPEATS.map((o) => (
                      <label key={o.value}>
                        <input className="wm-vh" type="radio" name="repeat" value={o.value} checked={r.kind === o.value} disabled={readOnly("repeat")} onChange={() => putRepeat(switchRepeat(r, o.value))} />
                        {o.label}
                      </label>
                    ))}
                  </div>
                  {r.kind !== "custom" ? (
                    <div className="wm-subf">
                      <label>
                        At{" "}
                        <input className="wm-inp" type="time" name="time" value={r.time} disabled={readOnly("repeat")} aria-invalid={repeatShown} aria-describedby={repeatShown ? id("rerr") : id("next")} onChange={(e) => setRepeat({ time: e.target.value })} onBlur={() => markOnBlur("repeat")} />
                      </label>
                      {r.kind === "weekly" && (
                        <label>
                          on{" "}
                          <select className="wm-inp" name="dow" value={r.dow} disabled={readOnly("repeat")} onChange={(e) => setRepeat({ dow: Number(e.target.value) })}>
                            {WEEKDAY_NAMES.map((d, i) => (
                              <option key={d} value={i}>
                                {d}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {r.kind === "monthly" && (
                        <label>
                          on day{" "}
                          <input className="wm-inp wm-inp-dom" type="number" min={1} max={28} name="dom" value={Number.isNaN(r.dom) ? "" : r.dom} disabled={readOnly("repeat")} aria-invalid={repeatShown} aria-describedby={repeatShown ? id("rerr") : id("next")} onChange={(e) => setRepeat({ dom: e.target.value === "" ? Number.NaN : Number(e.target.value) })} onBlur={() => markOnBlur("repeat")} />
                        </label>
                      )}
                    </div>
                  ) : (
                    <div className="wm-subf">
                      <label className="wm-cronl">
                        Cron, in the box’s time
                        <input
                          className="wm-inp wm-inp-cron"
                          name="cron"
                          value={r.cron}
                          disabled={readOnly("repeat")}
                          autoComplete="off"
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          aria-invalid={repeatShown}
                          aria-describedby={repeatShown ? id("rerr") : id("next")}
                          onChange={(e) => setRepeat({ cron: e.target.value })}
                          onBlur={() => markOnBlur("repeat")}
                        />
                      </label>
                    </div>
                  )}
                  {repeatShown ? (
                    <p id={id("rerr")} className="wm-ferr">
                      <TriangleAlert size={14} aria-hidden="true" />
                      <span>{errors.repeat}</span>
                    </p>
                  ) : (
                    <p id={id("next")} className="wm-help">
                      {nextWords(cron, t)}
                    </p>
                  )}
                </fieldset>
              </div>
            </section>

            <section className="wm-sec" aria-labelledby={id("sec-tell")}>
              <h2 id={id("sec-tell")}>What it tells you</h2>
              <div className="wm-card">
                <Choices<RoutineNotify>
                  legend="Ping me"
                  name="notify"
                  value={now.notify}
                  choices={NOTIFY_CHOICES.map((c) => ({ value: c.value, title: c.title, help: c.help(now.kind) }))}
                  disabled={readOnly("notify")}
                  onChange={(v) => setField("notify", v)}
                />
                <Choices legend="While the last report is unread" name="rollUp" value={now.rollUp ? "yes" : "no"} choices={ROLL_UP_CHOICES} disabled={readOnly("rollUp")} onChange={(v) => setField("rollUp", v === "yes")} />
              </div>
            </section>

            <section className="wm-sec" aria-labelledby={id("sec-who")}>
              <h2 id={id("sec-who")}>Who runs it</h2>
              <div className="wm-card">
                <div className="wm-fld">
                  <label className="wm-lab" htmlFor={id("agent")}>
                    Agent
                  </label>
                  <select id={id("agent")} name="agent" className="wm-inp wm-inp-wide" value={now.agent ?? ""} disabled={readOnly("agent")} aria-describedby={id("ahelp")} onChange={(e) => setField("agent", e.target.value || null)}>
                    <option value="">None: a general run</option>
                    {agentGone && <option value={now.agent ?? ""}>@{now.agent} (unavailable)</option>}
                    {specialists.map((a) => (
                      <option key={a.slug} value={a.slug}>
                        {a.name || a.slug}
                      </option>
                    ))}
                  </select>
                  <p id={id("ahelp")} className="wm-help">
                    Each run takes this agent’s role and its brief for {project}.
                  </p>
                </div>
                <div className="wm-fld">
                  <label className="wm-lab" htmlFor={id("model")}>
                    Model
                  </label>
                  <button ref={modelBtn} id={id("model")} type="button" className="wm-btn wm-model-btn" disabled={readOnly("model") || approved == null} aria-haspopup="listbox" aria-expanded={modelOpen} aria-describedby={id("mdhelp")} onClick={() => setModelOpen((o) => !o)}>
                    <span>{approved == null && !readOnly("model") ? "Loading models…" : modelLabel}</span>
                    <ChevronDown size={14} aria-hidden="true" />
                  </button>
                  <p id={id("mdhelp")} className="wm-help">
                    Auto lets the box choose a model for each run.
                  </p>
                </div>
                <Choices legend="What it may do" name="access" value={now.access} choices={ACCESS_CHOICES} disabled={readOnly("access")} onChange={(v) => setField("access", v)} />
              </div>
            </section>

            <section className="wm-sec" aria-labelledby={id("sec-mem")}>
              <h2 id={id("sec-mem")}>What it remembers</h2>
              <div className="wm-card">
                <div className="wm-fld">
                  <label className="wm-lab" htmlFor={id("memory")}>
                    Memory
                  </label>
                  <textarea id={id("memory")} name="memory" className="wm-ta wm-mono" value={now.memory} disabled={readOnly("memory")} aria-describedby={id("mhelp")} onChange={(e) => setField("memory", e.target.value)} />
                  <p id={id("mhelp")} className="wm-help">
                    Every run reads this first and updates it at the end.
                    {memoryRun ? ` Last changed by run #${memoryRun.seq}, ${runWhen(memoryRun, t)}.` : ""}
                  </p>
                </div>
              </div>
            </section>
          </form>

          <section className="wm-sec wm-sec-del" aria-labelledby={id("sec-del")}>
            <h2 id={id("sec-del")}>Delete</h2>
            <div className="wm-card">
              <div className="wm-srowf">
                <div>
                  <div className="wm-t1">Delete this routine</div>
                  <small>It stops for good. Its {detail.stats.runCount} runs, their reports and its memory are deleted.</small>
                </div>
                <button type="button" className="wm-btn wm-btn-del" disabled={inChat === true || team || busy === "delete"} onClick={() => setDeleting(true)}>
                  Delete…
                </button>
              </div>
            </div>
          </section>
        </div>

        {!inChat && (dirty || save.state !== "idle") && (
          <div className="wm-savebar">
            <div className="wm-savebar-in">
              <div className="wm-savebar-box" role="region" aria-label="Unsaved changes">
                <span className={`wm-savemsg${save.state === "failed" || invalid ? " wm-bad" : ""}`} role="status">
                  {barMessage}
                </span>
                <button type="button" className="wm-btn wm-btn-ghost" disabled={saving} onClick={discard}>
                  Discard
                </button>
                <button type="button" className="wm-btn wm-btn-p" disabled={saving} onClick={() => void doSave()}>
                  {saving ? "Saving…" : save.state === "failed" ? "Try again" : "Save changes"}
                </button>
              </div>
            </div>
          </div>
        )}
      </WmScroll>

      {approved != null && modelOpen && (
        <ModelMenu
          open
          anchorRef={modelBtn}
          groups={approved}
          modelOverride={now.model}
          defaultModel={null}
          defaultRow={{ label: "Auto", sub: "The box chooses a model for each run" }}
          onSelect={(m) => setField("model", m ? { providerID: m.providerID, modelID: m.modelID } : null)}
          onClose={() => setModelOpen(false)}
        />
      )}

      <ConfirmDialog
        open={deleting}
        title={`Delete ${routine.name}?`}
        safeLabel="Keep it"
        actLabel="Delete routine"
        danger
        lightDismiss
        onResult={(act) => {
          setDeleting(false);
          if (act) void doDelete();
        }}
      >
        <p>It stops for good. Its {detail.stats.runCount} runs, their reports and what it remembers are deleted. You can’t undo this.</p>
        {live && <p className="wm-help">The run that is going now is stopped too.</p>}
        <p className="wm-help">
          To stop it for a while instead, switch off <b>Active</b>.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={leaving != null}
        title="Leave without saving?"
        safeLabel="Keep editing"
        actLabel="Discard changes"
        onResult={(act) => {
          const go = leaving;
          setLeaving(null);
          if (act && go) {
            setEdits({});
            go.proceed();
          } else {
            // what asked to leave may have put a new-session screen over this page (⌘N, +): staying means that screen goes too
            useStore.setState({ activeDraftId: null });
          }
        }}
      >
        <p>
          Your changes to <b>{listWords(changed.map(labelOf))}</b> aren’t saved.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function Head({ title, lede }: { title: React.RefObject<HTMLHeadingElement>; lede: string | null }) {
  return (
    <header className="wm-fhead">
      <h1 ref={title} tabIndex={-1}>
        Settings
      </h1>
      {lede != null && <p className="wm-lede">{lede}</p>}
    </header>
  );
}

function TopBar({ backLabel, onBack, onOpenSchedules, onOpenSchedule, name, onOpenMenu, menuOpen }: { backLabel: string; onBack: () => void; onOpenSchedules: () => void; onOpenSchedule: () => void; name: string | null; onOpenMenu?: () => void; menuOpen: boolean }) {
  return (
    <div className="wm-top wm-top-rr">
      <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
      <button type="button" className="wm-back" onClick={onBack}>
        <BackGlyph />
        {backLabel}
      </button>
      <span className="wm-top-bar" aria-hidden="true">
        |
      </span>
      <nav aria-label="Breadcrumbs" className="wm-crumbs" data-testid="wm-settings-crumbs">
        <button type="button" className="wm-link wm-crumb" onClick={onOpenSchedules}>
          Routines
        </button>
        {name != null && (
          <>
            <span aria-hidden="true">/</span>
            <button type="button" className="wm-link wm-crumb" onClick={onOpenSchedule}>
              {name}
            </button>
          </>
        )}
        <span aria-hidden="true">/</span>
        <b aria-current="page">Settings</b>
      </nav>
    </div>
  );
}
