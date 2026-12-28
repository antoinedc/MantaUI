// StatusLogo — the Manta mark, coloured by state (UI build plan §2.2 #6, round-9 mockup `.logo`). The shipped mark as a CSS mask (manta-mark-128.png, never a
// redrawn path), so one asset is the brand in every colour. `run` breathes; every other state is still. The state is also its accessible name: nothing is said by
// colour or motion alone.

export type LogoState = "run" | "ok" | "you" | "wait" | "bad" | "queued" | "idle";

/** What a screen reader (and a tooltip) says for each state. */
export const LOGO_WORDS: Record<LogoState, string> = {
  run: "Running",
  ok: "Done",
  you: "Needs you",
  wait: "Waiting",
  bad: "Failed",
  queued: "Queued",
  idle: "Idle",
};

/** `still`: the state is the same and so is its name, but the mark doesn't breathe (the Home cards: "Home cards don't animate at all", round 5 §1). */
export function StatusLogo({ state, still = false, label = LOGO_WORDS[state] }: { state: LogoState; still?: boolean; label?: string }) {
  return <span role="img" aria-label={label} data-state={state} data-still={still || undefined} className="wm-logo" />;
}
