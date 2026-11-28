// Settings → Sessions: why "Suggest agents for repeated work" isn't doing anything. The box pauses suggestions when one of its two saved
// files (the counted requests and offers, or the kinds you chose never to be asked about again) is damaged, rather than guessing: reading a
// damaged "don't ask again" list as empty would bring dismissed offers back. This note is that reason, in the box's own words (never a path).
// Nothing is drawn when everything reads fine, or on a box without the channel (an older box).

import { useEffect, useState } from "react";

export function SuggestionsProblem() {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    window.api
      .agentsSuggestionsStatus()
      .then((s) => {
        if (live) setMessage(s && s.ok === false && typeof s.message === "string" ? s.message : null);
      })
      .catch(() => {
        /* an older box has no such channel, and a box that is down says so elsewhere: nothing to add here */
      });
    return () => {
      live = false;
    };
  }, []);
  if (!message) return null;
  return (
    <div role="alert" data-testid="suggestions-problem" className="mb-3 max-w-[68ch] rounded-md border border-danger/40 bg-danger-bg px-3 py-2 text-meta text-danger">
      {message}
    </div>
  );
}
