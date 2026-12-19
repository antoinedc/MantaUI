// ===== BackgroundWorkCard (background work budget spec §10, §17.20/§17.21; follow-ups spec §3, §4) =====
//
// Settings → Background work: the ONE budget for everything Manta does in the background (shared knowledge).
// Controls — "Background work on plans" (Off / Light / Normal, the existing Segmented),
// "Keep running when my plan is busy" (a checkbox, hidden while the level is Off) and "API keys: daily cap"
// (dollars) — each shown only when it applies, plus a status row per plan with the reason and the local time
// when background work resumes.
//
// Every control reports its outcome (AGENTS.md "never stub a control"): a save says what the box now has, a
// failure shows the box's message and puts the previous value back. A half-typed cap survives the 30 s refresh
// (the field shows what was typed until it is saved or cleared).

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../Button";
import { Card } from "../Card";
import { INPUT_BASE, LABEL_CLS } from "../Field";
import { Segmented } from "../Segmented";
import { UpdateBoxNote } from "../components/UpdateBoxNote";
import type { BackgroundWorkLevel, BudgetStatus } from "../../shared/api";
import { Checkbox } from "../Checkbox";
import { SettingsRow } from "../SettingsRow";
import { useWorkModes } from "../work/workModes";
import { Meter } from "../work/settingsParts";
import {
  CAP_HELP,
  LEVEL_HELP,
  LEVEL_LIMITS_HELP,
  LEVEL_OPTIONS,
  runWhenBusyHelp,
  RUN_WHEN_BUSY_LABEL,
  capInputText,
  formatUsd,
  levelLabel,
  paygUsageText,
  parseApiKeyCap,
  planName,
  showCapControl,
  showLevelControl,
  statusRows,
} from "../backgroundWorkFormat";
import {
  BACKGROUND_WORK_ANCHOR_ID,
  consumeBackgroundWorkFocus,
  useBackgroundStatus,
} from "../useBackgroundStatus";

type Patch = { level?: BackgroundWorkLevel; dailyCapUsd?: number; runWhenBusy?: boolean };
type Notice = { tone: "ok" | "error"; text: string };
const NOTICE_CLS = { ok: "text-ok", error: "text-danger" } as const;
const ROW_CLS = { info: "text-text-muted", warn: "text-warn" } as const;

const errText = (e: unknown): string => String((e as Error)?.message ?? e ?? "").trim() || "Something went wrong.";

export function BackgroundWorkCard() {
  // Work modes (P10): the same controls drawn as rows of the settings pattern inside the section's card, with today's spend as a meter. Off: today's card.
  const wm = useWorkModes();
  const wmRef = useRef(wm);
  wmRef.current = wm;
  const { state, refresh, adopt } = useBackgroundStatus(true);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  // What the user is choosing/typing right now; null = show what the box has.
  const [pendingLevel, setPendingLevel] = useState<BackgroundWorkLevel | null>(null);
  const [pendingBusy, setPendingBusy] = useState<boolean | null>(null);
  const [capText, setCapText] = useState<string | null>(null);
  const [capError, setCapError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLSpanElement>(null);
  const capRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const capId = useId();
  const capHelpId = useId();
  const busyId = useId();
  const busyHelpId = useId();
  const capErrorId = useId();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // "Change" links elsewhere open Settings here: scroll the card into view and move focus to its heading.
  const reveal = useCallback(() => {
    // With the switch on the card's wrapper is `display: contents` (no box to scroll to), so the heading is the anchor.
    (wmRef.current ? heading : root).current?.scrollIntoView?.({ block: "start" });
    heading.current?.focus();
  }, []);
  useEffect(() => {
    if (consumeBackgroundWorkFocus()) reveal();
    const onOpen = (ev: Event) => {
      const d = (ev as CustomEvent<{ backgroundWork?: boolean }>).detail;
      if (d?.backgroundWork && consumeBackgroundWorkFocus()) reveal();
    };
    window.addEventListener("manta-open-settings", onOpen);
    return () => window.removeEventListener("manta-open-settings", onOpen);
  }, [reveal]);

  const header = (
    <span ref={heading} id={wm ? BACKGROUND_WORK_ANCHOR_ID : undefined} tabIndex={-1} className={`${wm ? "sr-only " : ""}text-micro uppercase text-text-faint focus:outline-none focus-visible:outline-2 focus-visible:outline-accent`}>
      Background work
    </span>
  );
  const wrap = (children: React.ReactNode) =>
    wm ? (
      <div ref={root} data-testid="background-work-card" className="wm-flat">
        {header}
        {children}
      </div>
    ) : (
      <div id={BACKGROUND_WORK_ANCHOR_ID} ref={root} data-testid="background-work-card">
        <Card header={header}>{children}</Card>
      </div>
    );

  if (state.kind === "loading") return wrap(<div className="text-meta text-text-faint">Reading the background work budget…</div>);
  if (state.kind === "unsupported") return wrap(<UpdateBoxNote />);
  if (state.kind === "error") {
    return wrap(
      <div className="space-y-3">
        <div role="alert" className="text-meta text-danger break-words">
          Couldn't read the background work budget: {state.message}
        </div>
        <Button tone="default" onClick={() => void refresh()}>
          Try again
        </Button>
      </div>,
    );
  }

  const status: BudgetStatus = state.status;
  const showLevel = showLevelControl(status);
  const level = pendingLevel ?? status.level;
  // An older box sends no such field: the control isn't offered rather than shown dead.
  const showRunWhenBusy = showLevel && level !== "off" && typeof status.runWhenBusy === "boolean";
  const runWhenBusy = pendingBusy ?? status.runWhenBusy === true;
  const capShown = capText ?? capInputText(status.dailyCapUsd);
  const capDirty = capText !== null && capText.trim() !== capInputText(status.dailyCapUsd);
  const rows = statusRows(status);
  const showCap = showCapControl(status);

  const run = async (patch: Patch, check: (s: BudgetStatus) => string | null): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    try {
      try {
        await window.api.configUpdate({ backgroundWork: patch });
      } catch (e) {
        if (alive.current) setNotice({ tone: "error", text: `Couldn't save: ${errText(e)}` });
        return false;
      }
      // Saved. The status read that follows is its own step: a failure there is not a failed save.
      let fresh: BudgetStatus | null = null;
      try {
        fresh = await window.api.backgroundStatus();
      } catch {
        if (alive.current) {
          setNotice({ tone: "ok", text: "Saved, but couldn't refresh the status. It will update shortly." });
          void refresh();
        }
        return true;
      }
      if (!alive.current) return true;
      if (fresh && Array.isArray(fresh.plans)) adopt(fresh);
      else void refresh();
      // The status is what the box has now; say that, not what was asked for.
      const problem = fresh ? check(fresh) : null;
      setNotice(problem ? { tone: "error", text: problem } : { tone: "ok", text: okText(patch, fresh) });
      return !problem;
    } finally {
      savingRef.current = false;
      if (alive.current) {
        setSaving(false);
        setPendingLevel(null);
        setPendingBusy(null);
      }
    }
  };

  const okText = (patch: Patch, fresh: BudgetStatus | null): string => {
    if (patch.level !== undefined) return `Background work on plans set to ${levelLabel(fresh?.level ?? patch.level)}.`;
    if (patch.runWhenBusy !== undefined) {
      return (fresh?.runWhenBusy ?? patch.runWhenBusy)
        ? "Background work will keep running when your plan is busy."
        : "Background work will wait when your plan is busy.";
    }
    return `API-key daily cap set to ${formatUsd(fresh?.dailyCapUsd ?? patch.dailyCapUsd ?? 0)}.`;
  };

  const pickLevel = (next: BackgroundWorkLevel) => {
    if (savingRef.current || next === status.level) return;
    setPendingLevel(next);
    void run({ level: next }, (s) => (s.level === next ? null : `The box kept ${levelLabel(s.level)} instead of ${levelLabel(next)}.`));
  };

  const pickRunWhenBusy = (next: boolean) => {
    if (savingRef.current || next === status.runWhenBusy) return;
    setPendingBusy(next);
    void run({ runWhenBusy: next }, (s) =>
      s.runWhenBusy === next ? null : `The box kept "${RUN_WHEN_BUSY_LABEL}" ${s.runWhenBusy ? "on" : "off"} instead of ${next ? "on" : "off"}.`,
    );
  };

  const onCapSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const r = parseApiKeyCap(capShown);
    if (!r.ok) {
      setCapError(r.error);
      capRef.current?.focus();
      return;
    }
    setCapError(null);
    // Saved or refused, the field goes back to what the box has (a refusal's message stays above).
    void run({ dailyCapUsd: r.value }, (s) => (Math.abs(s.dailyCapUsd - r.value) < 0.005 ? null : `The box kept ${formatUsd(s.dailyCapUsd)} instead of ${formatUsd(r.value)}.`)).then(() => {
      if (alive.current) setCapText(null);
    });
  };

  const planNames = status.plans.map(planName).join(", ");
  const paygNames = status.payg.providers.join(", ");

  const intro = (
    <p className="text-meta text-text-faint max-w-[62ch]">
      Shared knowledge uses models on its own. This is the one budget for it; it never touches
      what you run yourself.
    </p>
  );
  const noticeEl = notice && (
    <div className={`text-meta break-words ${NOTICE_CLS[notice.tone]}`} role={notice.tone === "error" ? "alert" : "status"} data-testid="background-work-notice">
      {notice.text}
    </div>
  );
  const emptyEl = !showLevel && !showCap && (
    <div className="text-meta text-text-faint" data-testid="background-work-empty">
      No model accounts are connected yet. The budget appears here once you connect a plan or an API key.
    </div>
  );
  const levelControl = <Segmented label="Background work on plans" options={LEVEL_OPTIONS} value={level} onChange={pickLevel} hook="manta-bgwork-level" />;
  const capInput = (
    <input
      id={capId}
      ref={capRef}
      name="dailyCapUsd"
      type="text"
      inputMode="decimal"
      autoComplete="off"
      spellCheck={false}
      value={capShown}
      disabled={saving}
      aria-invalid={capError ? true : undefined}
      aria-describedby={capError ? `${capHelpId} ${capErrorId}` : capHelpId}
      onChange={(e) => {
        setCapText(e.target.value);
        setCapError(null);
      }}
      onBlur={() => {
        if (!capDirty) return;
        const r = parseApiKeyCap(capShown);
        if (!r.ok) setCapError(r.error);
      }}
      className={`${INPUT_BASE} px-4 py-3 font-mono`}
    />
  );
  const capField = (
    <div className="flex items-center gap-2">
      <span aria-hidden="true" className="text-body text-text-muted">
        $
      </span>
      <div className="w-28">{capInput}</div>
      <Button type="submit" tone="default" disabled={saving || !capDirty}>
        Save cap
      </Button>
    </div>
  );
  const capErrorEl = capError && (
    <div id={capErrorId} role="alert" className="text-meta text-danger break-words">
      {capError}
    </div>
  );
  const paygUsageEl = status.payg.providers.length > 0 && (
    <div className="text-meta text-text-muted" data-testid="background-work-payg-usage">
      {paygUsageText(status)}
    </div>
  );
  const statusRowsEl = rows.length > 0 && (
    <ul className="space-y-1" data-testid="background-work-status">
      {rows.map((r) => (
        <li key={r.id} className={`text-meta break-words ${ROW_CLS[r.tone]}`} data-status={r.id}>
          {r.text}
        </li>
      ))}
    </ul>
  );
  const limitsEl = (showLevel || showCap) && <div className="text-meta text-text-faint max-w-[62ch]">{LEVEL_LIMITS_HELP}</div>;

  if (wm) {
    const cap = status.dailyCapUsd;
    return wrap(
      <>
        {intro}
        {noticeEl}
        {emptyEl}
        {showLevel && (
          <SettingsRow name="Background work on plans" help={`${planNames} · ${LEVEL_HELP}`}>
            <div aria-busy={saving || undefined}>{levelControl}</div>
          </SettingsRow>
        )}
        {showRunWhenBusy && (
          <SettingsRow name={RUN_WHEN_BUSY_LABEL} help={runWhenBusyHelp(level === "light" ? "light" : "normal")}>
            <Checkbox id={busyId} checked={runWhenBusy} onChange={pickRunWhenBusy} disabled={saving} ariaLabel={RUN_WHEN_BUSY_LABEL} />
          </SettingsRow>
        )}
        {showCap && (
          <SettingsRow
            name={<label htmlFor={capId}>API keys: daily cap</label>}
            help={
              <span id={capHelpId}>
                {paygNames ? `${paygNames} · ` : ""}
                {CAP_HELP}
              </span>
            }
          >
            <form onSubmit={onCapSubmit} noValidate aria-label="API-key daily cap">
              {capField}
            </form>
          </SettingsRow>
        )}
        {capErrorEl}
        {showCap && (cap > 0 && status.payg.providers.length > 0 ? (
          <div>
            <Meter label="Budget today" pct={(status.payg.usdToday / cap) * 100} note={paygUsageText(status)} />
          </div>
        ) : (
          // no meter to draw (a $0 cap has no share to fill): the same spend line the card shows today
          paygUsageEl && <div>{paygUsageEl}</div>
        ))}
        {statusRowsEl}
        {limitsEl}
      </>,
    );
  }

  return wrap(
    <div className="space-y-5">
      {intro}
      {noticeEl}
      {emptyEl}

      {showLevel && (
        <div className="space-y-2" aria-busy={saving || undefined}>
          <div>
            <span className={LABEL_CLS}>Background work on plans</span>
            <div className="text-meta text-text-faint">{planNames}</div>
          </div>
          {levelControl}
          <div className="text-meta text-text-faint max-w-[62ch]">{LEVEL_HELP}</div>
          {showRunWhenBusy && (
            <div className="space-y-1 pt-1">
              <Checkbox id={busyId} checked={runWhenBusy} onChange={pickRunWhenBusy} disabled={saving} label={RUN_WHEN_BUSY_LABEL} describedBy={busyHelpId} />
              <div id={busyHelpId} className="text-meta text-text-faint max-w-[62ch]">
                {runWhenBusyHelp(level === "light" ? "light" : "normal")}
              </div>
            </div>
          )}
        </div>
      )}

      {showCap && (
        <form onSubmit={onCapSubmit} noValidate className="space-y-1" aria-label="API-key daily cap">
          <label htmlFor={capId} className={LABEL_CLS}>
            API keys: daily cap
          </label>
          {paygNames && <div className="text-meta text-text-faint">{paygNames}</div>}
          {capField}
          <div id={capHelpId} className="text-meta text-text-faint max-w-[62ch]">
            {CAP_HELP}
          </div>
          {capErrorEl}
          {paygUsageEl}
        </form>
      )}

      {statusRowsEl}
      {limitsEl}
    </div>,
  );
}
