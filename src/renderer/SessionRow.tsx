// The status dot of a session (the sidebar's old row is gone with the rail, UI build plan P11): Fleet's conversation table draws its states with it, and `rowStatus` maps a window's
// live status to a variant. `run` → accent, ringed and pulsing; `att` → danger, ringed and pulsing; `idle` → warn; `ok` → ok; `default` → the quiet ink; `halted` → a hollow warn ring.

export type SessionStatus = "run" | "att" | "idle" | "ok" | "default" | "halted";

// The 7px status dot. The base carries no background — the variant owns the
// colour outright so two bg-* classes never fight over CSS source order. The
// ring+pulse echo the spec's box-shadow ring / running-blinking dot
// (`animate-pulse` is the app's shared status-dot pulse).
const DOT_BASE = "h-[7px] w-[7px] shrink-0 rounded-full";
const DOT: Record<SessionStatus, string> = {
  default: "bg-text-quiet",
  run: "bg-accent ring-[3px] ring-accent-bg animate-pulse",
  att: "bg-danger ring-[3px] ring-danger-bg animate-pulse",
  idle: "bg-warn",
  ok: "bg-ok",
  // BET-1049: a conversation stopped by a provider limit. A hollow warn ring
  // is deliberately distinct from the solid idle (`bg-warn`) and attention
  // (`bg-danger` + pulse) dots — it waits on a clock, not on the user.
  halted: "bg-transparent border border-warn",
};

/** The status dot on its own: Fleet's conversation table draws its states with it. `run` is blue, ringed and pulsing (the global reduced-motion rule stops `animate-pulse`). */
export function SessionDot({ status, title }: { status: SessionStatus; title?: string }) {
  return <span data-testid="session-dot" data-status={status} className={`${DOT_BASE} ${DOT[status]}`} title={title} aria-hidden="true" />;
}
