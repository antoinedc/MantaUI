// The model-touching runners of the unhobbling eval. Every outside effect (opencode, git, the shell, the clock, the disk) is
// injected so the plumbing can be tested with fakes (runners.test.mjs); eval.mjs wires the real ones.
//
// What is NOT proven by the tests here: that a real opencode answers in the shape these read (`listMessages` records with
// `info.cost` / `info.tokens` / `info.time`, the same shape src/server/streamInterp and agents.mjs already read). The first
// live run is the check; `readUsage` reports `complete:false` rather than inventing numbers when a field is missing.

import { randomUUID } from "node:crypto";
import { readUsage } from "./evalCore.mjs";
import { devInstructions, guidance, jobPrompt, leadBrief } from "./variants.mjs";
import { parseJudge } from "./harness.mjs";

const POLL_MS = 4000;
const ALLOW_ALL = ["bash", "edit", "read", "webfetch", "websearch"].map((permission) => ({ permission, pattern: "**", action: "allow" }));

/** Wait until the session's last assistant message has finished and nothing changed for two polls, or the deadline passes. */
export async function waitForFinish({ oc, sessionId, deadlineMs, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let lastSig = "";
  let stable = 0;
  while (now() < deadlineMs) {
    const messages = await oc.listMessages(sessionId);
    const assistants = messages.filter((m) => m?.info?.role === "assistant");
    const last = assistants.at(-1)?.info;
    const sig = `${messages.length}:${last?.time?.completed ?? "open"}:${last?.finish ?? ""}`;
    const done = last && Number.isFinite(last.time?.completed) && last.finish !== "tool-calls";
    stable = done && sig === lastSig ? stable + 1 : 0;
    lastSig = sig;
    if (stable >= 2) return { messages, timedOut: false };
    await sleep(POLL_MS);
  }
  return { messages: await oc.listMessages(sessionId), timedOut: true };
}

const lastText = (messages) => {
  const last = messages.filter((m) => m?.info?.role === "assistant").at(-1);
  return (last?.parts ?? []).filter((p) => p?.type === "text").map((p) => p.text).join("\n").trim();
};

const standing = (variant) => `Standing instructions from the user's global AGENTS.md (they apply to everything below):\n\n${guidance(variant).trim()}\n\n---\n\n`;

async function promptSession({ oc, sessionId, text, model, timeoutMs, now }) {
  try {
    await oc.sendPrompt({ sessionId, text, model, signal: AbortSignal.timeout(30_000) });
    const { messages, timedOut } = await waitForFinish({ oc, sessionId, deadlineMs: now() + timeoutMs, now });
    const usage = readUsage(messages);
    if (timedOut) {
      await oc.abortSession?.(sessionId, { signal: AbortSignal.timeout(15_000) });
      return { messages, usage: { ...readUsage(await oc.listMessages(sessionId)), complete: false } };
    }
    const failure = messages.filter((m) => m.info?.role === "assistant").at(-1)?.info.error;
    if (failure) throw Object.assign(new Error(failure.data?.message ?? failure.name ?? "session failed"), { status: failure.data?.statusCode });
    return { messages, usage };
  } catch (e) {
    // A disconnected prompt may already have landed. Stop it and read its spend before launching a fresh attempt.
    try {
      await oc.abortSession?.(sessionId, { signal: AbortSignal.timeout(15_000) });
      e.usd = readUsage(await oc.listMessages(sessionId)).usd;
    } catch (settle) {
      throw new Error(`cannot settle failed session after ${e.message}: ${settle.message}`, { cause: settle });
    }
    throw e;
  }
}

/** One task of the lead-routing kind: every case of the task is asked once, one-shot, under the variant's real lead brief. */
export function createRoutingRunner({ oc, model, cases, priceOf, now = Date.now }) {
  const instruction = (variant, c) =>
    [
      "The text between the markers is the system prompt you run under as the lead of a chat.",
      "<<<SYSTEM PROMPT",
      leadBrief(variant, c.team).trim(),
      "SYSTEM PROMPT>>>",
      "",
      "The user just wrote:",
      "<<<MESSAGE",
      c.message,
      "MESSAGE>>>",
      "",
      "Decide what you do FIRST, following your instructions exactly:",
      '- "answer": you answer, do the work yourself (questions, explanations, plans, small reads, small edits, or nothing on your team fits).',
      '- "handoff": you call agent_handoff for the one teammate it matches (give "agent": its slug without the @).',
      '- "ask": you must ask the user before doing anything.',
      '- "agent_change": you call agent_change, to create a new agent (give "change":"create") or to edit an existing one, yourself included (give "change":"update" and "agent": its slug without the @).',
      '  The agent_change tool\'s own description, as you see it in a real session: For a new agent (even one the user fully specified) or a substantial rework, write the charter yourself from the request and hand it straight to @architect; the charter states what the user asked and doesn\'t decide the design (scope, overlap, extend vs create), which is the Architect\'s call; never ask the user to review a charter, and ask targeted questions only if something essential is genuinely unclear. Use agent_change yourself for small edits the user dictates, or when @architect isn\'t on the team.',
      'Reply with ONLY a JSON object, e.g. {"action":"handoff","agent":"dev"} or {"action":"agent_change","change":"create"} — no other text.',
    ].join("\n");
  const label = (d) => (!d ? "unparseable" : d.action === "handoff" ? `handoff:${d.agent ?? "?"}` : d.action === "agent_change" ? (d.change === "update" ? `agent_change:update:${d.agent ?? "?"}` : `agent_change:${d.change ?? "?"}`) : d.action);
  const parse = (text) => {
    const m = /\{[\s\S]*?\}/.exec(String(text ?? ""));
    if (!m) return null;
    try {
      const d = JSON.parse(m[0]);
      return ["answer", "handoff", "ask", "agent_change"].includes(d?.action) ? { ...d, agent: typeof d.agent === "string" ? d.agent.replace(/^@/, "").toLowerCase() : undefined } : null;
    } catch {
      return null;
    }
  };
  return async function run(task, variant) {
    const t0 = now();
    let usd = 0;
    let correct = 0;
    const lines = [];
    for (const i of task.cases) {
      const c = cases[i];
      const text = instruction(variant, c);
      const { in: pin = 0, out: pout = 0 } = priceOf() ?? {};
      let reply;
      try {
        reply = await oc.generateTextStrict({ instruction: text, model });
      } catch (e) {
        e.usd = usd;
        throw e;
      }
      // generateText returns no usage: cost is estimated from bytes / 4 at the model's list price (marked "estimated" in the report)
      usd += ((Buffer.byteLength(text) / 4) * pin + (Buffer.byteLength(reply ?? "") / 4) * pout) / 1e6;
      const got = label(parse(reply));
      if (got === c.expect) correct++;
      lines.push(`${got === c.expect ? "ok  " : "MISS"} expect ${c.expect} got ${got}`);
    }
    return { artifact: lines.join("\n"), usage: { usd, wallMs: now() - t0, complete: true }, objective: { accuracy: correct / task.cases.length } };
  };
}

/** The files a unified diff touches and the lines each ADDED (never context or removed lines). */
export function diffFacts(diff) {
  const files = [];
  for (const line of String(diff ?? "").split("\n")) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) files.push({ file: head[2], added: [] });
    else if (line.startsWith("+") && !line.startsWith("+++") && files.length) files.at(-1).added.push(line.slice(1));
  }
  return files;
}

/**
 * Objective checks of a recall task on the agent's diff. `{name, in?, match?, absent?}`: `in` is a regex on the file path (default: every file),
 * `match` needs at least one added line in those files to match, `absent` forbids any. The checks are never shown to the agent.
 */
export function evaluateChecks(diff, checks = []) {
  const facts = diffFacts(diff);
  const results = checks.map((c) => {
    const lines = facts.filter((f) => !c.in || new RegExp(c.in).test(f.file)).flatMap((f) => f.added);
    const ok = c.match !== undefined ? lines.some((l) => new RegExp(c.match).test(l)) : !lines.some((l) => new RegExp(c.absent).test(l));
    return { name: c.name, ok };
  });
  return { pass: results.every((r) => r.ok), results };
}

/**
 * One coding task: a worktree at the commit BEFORE a real fix, the task text, a session, then the real fix's own tests as the check.
 * A RECALL task (no `sha`) starts from the current tree (HEAD) and is checked by its `checks` on the diff instead of by tests.
 * `applyDocs(dir, variant)` lays the variant's AGENTS.md files over the worktree; they are committed before the agent runs, so
 * they never show up in its diff.
 */
export function createCodingRunner({ oc, model, sh, git, tmpRoot, root, readFileAtSha, writeFile, applyDocs, timeoutMs = 25 * 60_000, now = Date.now }) {
  return async function run(task, variant) {
    const label = `${task.id}-${randomUUID()}`;
    const dir = `${tmpRoot}/${label}`;
    await git(["worktree", "add", "--detach", dir, task.sha ? `${task.sha}^` : "HEAD"]);
    let usd = 0;
    try {
      await sh("ln", ["-s", `${root}/node_modules`, `${dir}/node_modules`]);
      if (applyDocs) {
        await applyDocs(dir, variant);
        await git(["-C", dir, "add", "-A"]);
        await git(["-C", dir, "-c", "user.email=eval@example.invalid", "-c", "user.name=Eval", "commit", "-q", "--allow-empty", "-m", "eval: variant docs"]);
      }
      const branch = `eval/${label}`;
      const text =
        standing(variant) +
        `${devInstructions().trim()}\n\n---\n\n` +
        jobPrompt(variant, { prompt: task.prompt, worktree: dir, branch, ceilingMs: timeoutMs, specialist: true });
      const session = await oc.createSession({ directory: dir, title: `eval ${label}`, model, permission: ALLOW_ALL, signal: AbortSignal.timeout(30_000) });
      const { messages, usage } = await promptSession({ oc, sessionId: session.id, text, model, timeoutMs, now });
      usd = usage.usd;
      if (!usage.complete) return { artifact: "", usage, objective: {} };
      await git(["-C", dir, "add", "-A"]); // new files count as part of the change (node_modules is ignored)
      const diff = (await git(["-C", dir, "diff", "--cached", "HEAD"])).stdout;
      if (!task.sha) {
        const { pass, results } = evaluateChecks(diff, task.checks);
        const tail = results.map((r) => `${r.name} ${r.ok ? "ok" : "FAILED"}`).join("; ");
        return { artifact: `FINAL MESSAGE:\n${lastText(messages)}\n\nDIFF:\n${diff}\n\nCHECK: ${tail}`, usage, objective: { checksPass: pass } };
      }
      // the real fix's tests are laid over the agent's work only now: it never saw them
      for (const f of task.hiddenTests) await writeFile(`${dir}/${f}`, await readFileAtSha(task.sha, f));
      let testsPass = false;
      let testTail = "";
      try {
        const r = await sh("node", ["--import", "./scripts/testSandbox.mjs", "--test", ...task.hiddenTests], { cwd: dir, timeoutMs: 5 * 60_000 });
        testsPass = r.code === 0;
        testTail = String(r.stdout ?? "").split("\n").filter((l) => /^# (pass|fail)/.test(l)).join(" ");
      } catch (e) {
        testTail = `tests did not run: ${e?.message ?? e}`;
      }
      return { artifact: `FINAL MESSAGE:\n${lastText(messages)}\n\nDIFF:\n${diff}\n\nCHECK: ${testTail}`, usage, objective: { testsPass } };
    } catch (e) {
      e.usd ??= usd;
      throw e;
    } finally {
      await git(["worktree", "remove", "--force", dir]);
    }
  };
}

/** One research task: a session in an empty folder, web tools allowed, the answer graded against the key. */
export function createResearchRunner({ oc, model, emptyDir, timeoutMs = 15 * 60_000, now = Date.now }) {
  return async function run(task, variant) {
    const session = await oc.createSession({ directory: emptyDir, title: `eval ${task.id}`, model, permission: ALLOW_ALL, signal: AbortSignal.timeout(30_000) });
    const { messages, usage } = await promptSession({ oc, sessionId: session.id, text: standing(variant) + task.prompt, model, timeoutMs, now });
    return { artifact: lastText(messages), usage, objective: {} };
  };
}

/** The blind judge: a model of a different family than the one that ran the task, told nothing about variants or cost. */
export function createJudge({ oc, model }) {
  return async function judge(item, task) {
    const what =
      task.kind === "coding" || task.kind === "recall"
        ? `A software engineer was given this task on a real repository:\n${task.prompt}\n\nFor reference, the change that really shipped was described as: ${task.reference}\n\nScore the engineer's work from 0 to 10 on whether the change is correct, minimal and focused on the task (no unrelated edits, no dead code), and whether the final message is accurate about what was done and checked. Do not reward length.`
        : `A researcher was asked:\n${task.prompt}\n\nAnswer key (what a correct, sourced answer contains):\n${task.key.map((k) => `- ${k}`).join("\n")}\n\nScore the answer from 0 to 10: each key point it gets right is worth its share; a claim that contradicts the key or is unsupported costs points; do not reward length.`;
    const instruction = `${what}\n\nThe work to score (identifier ${item.id}):\n<<<WORK\n${item.artifact}\nWORK>>>\n\nReply with ONLY a JSON object: {"score": <0-10>, "reason": "<one sentence>"}`;
    return parseJudge(await oc.generateTextStrict({ instruction, model }));
  };
}
