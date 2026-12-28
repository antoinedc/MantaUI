// `?wmrecovery=folder|refused|restart|sent`: the failed-tasks mockup's four cases on the demo's Envie page (`docs/screens/failed-tasks/mockup.html`): the Recovering row under Now, and for the three
// cases that ask, the one question. Not asked for: no such rows, and no other demo state moves. Answer and Dismiss work on this module's own copy.

import type { NeedsYouItemWait } from "../../shared/types.js";
import type { NowRow, Recovery } from "../../shared/workTypes.js";
import { nowMs } from "../clock.js";

export const WM_RECOVERY = (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("wmrecovery")) || "";

type Case = { step: Recovery["step"]; text: string; title: string; question?: string; tasks?: Array<[number, string]>; count?: number; options?: Array<[string, string, string]> };
const CASES: Record<string, Case> = {
  folder: {
    step: "look", text: "Manta is looking into it", title: "Token savings: 7-day check after #1937",
    question: "7 routines can’t start: the project's folder was deleted. Pause them?", count: 7,
    tasks: [[145, "Token savings: 7-day check"], [146, "Unattended work: check after release"], [148, "Shell-output cap trial"]],
    options: [["pause", "Pause the 7 routines", "Nothing starts until you turn them on again in Routines."]],
  },
  refused: {
    step: "retry", text: "Trying once more", title: "Security audit against the published advisories",
    question: "Claude's safeguards blocked this security audit twice. Run it on another provider's model?", count: 1,
    tasks: [[58, "Security audit against the published advisories"]],
    options: [["model:openai/gpt", "Use GPT-6.3 Astra", "It starts again on OpenAI's model."], ["drop", "Drop it", "#58 closes without a result."]],
  },
  restart: { step: "resume", text: "Picking up where it stopped", title: "Menu reader R2: read a dish when something is printed before it on the line" },
  sent: {
    step: "check", text: "Checking what already went out", title: "Buildium consulting outreach: daily send",
    question: "The daily outreach was cut off while sending. 6 of 10 went out; the other 4 may have too. Send those 4?", count: 1,
    tasks: [[230, "Buildium consulting outreach: daily send"]],
    options: [["leave", "Don't send them", "Nothing is repeated."], ["send-rest", "Send the 4", "Up to 4 may get the same message twice."]],
  },
};

const current = () => CASES[WM_RECOVERY] ?? null;
let settled = false;

export const recoveryNowRows = (): NowRow[] => {
  const c = current();
  if (!c) return [];
  return [{ itemId: "itm_425", number: 425, title: c.title, runs: 1, agent: "dev", agentName: "Dev", model: null, startedAt: nowMs() - 32 * 60_000, line: null, step: null, jobId: "job_425", sessionId: "ses_demo_425", recovery: { state: "recovering", step: c.step, text: c.text } }];
};

export const recoveryWaits = (): NeedsYouItemWait[] => {
  const c = current();
  if (!c?.question || !c.options || settled) return [];
  return [{
    itemId: null, number: null, project: "envie", title: c.question, reason: "failure", text: "", since: nowMs() - 6 * 60 * 60_000, waitId: "fq_demo", holdSeq: 1, question: c.question,
    options: c.options.map((o) => o[1]), optionValues: c.options.map((o) => o[0]), recommended: c.options[0][1], next: { kind: "apply" },
    failure: { cause: WM_RECOVERY, tasks: (c.tasks ?? []).map(([number, title]) => ({ itemId: `itm_${number}`, number, title, project: "envie" })), taskCount: c.count ?? 1, projects: ["envie"], effects: c.options.map((o) => o[2]) },
  }];
};

export const settleRecovery = async () => {
  settled = true;
  return { ok: true as const, route: "apply" as const };
};
