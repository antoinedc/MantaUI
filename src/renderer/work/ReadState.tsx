// ReadState — what a screen shows while its read has not answered, or when it failed (round-9 mockup §4 states, UI build plan row 26).
// Loading: the circling loader, after 300 ms and never longer than the read. Error: "Couldn't load …." with a Retry that asks again; the box's own sentence is
// the tooltip, so the reason is never thrown away. Empty is not here: each screen says what it is empty of, in its own words.

import { Button } from "../Button";
import { DelayedLoader } from "./DelayedLoader";

export function ReadState({ loading, error, subject, onRetry }: { loading: boolean; error: string | null; /** What was being read: "this task's history". */ subject: string; onRetry: () => void }) {
  if (error != null) {
    return (
      <div className="wm-read-error" role="alert" title={error}>
        <span>Couldn’t load {subject}.</span>
        <Button tone="default" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  return <DelayedLoader pending={loading} />;
}
