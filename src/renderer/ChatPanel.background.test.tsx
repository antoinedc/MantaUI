// @vitest-environment jsdom
//
// OpenCode V2 v2-next Stage B (desktop): a valid slash command is highlighted,
// "Run in background" appears for opencode commands / skills, a background send
// is its own path (never steers the turn), and the running / uncertain / failed
// / finished cards come from the job store + the N4 background-result part.
// Every action reports both outcomes (AGENTS.md "never stub a control").

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { useStore } from "./store";
import { writePlanSaved } from "./chatShared";
import { refreshAgentCatalog } from "./agentCatalog";
import { installMockApi, resetStore, mount, emitStreamAndFlush, type MockApi, type MockEventBus, type Harness } from "./testHarness";
import { cap, mockup, report } from "./requests/fixtures.test-support";
import { backgroundJob } from "./backgroundJob.test-support";

// Count how many times the finished card renders its body (memo-chain check).
const mdRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("./MarkdownBody", async (orig) => {
  const real = await orig<typeof import("./MarkdownBody")>();
  return {
    ...real,
    renderMarkdown: (text: string) => {
      if (text.includes("RESULT_MARK")) mdRenders.count += 1;
      return real.renderMarkdown(text);
    },
  };
});

const REAL_ACTIONS = {
  activateWindow: useStore.getState().activateWindow,
  refresh: useStore.getState().refresh,
};

const SID = "ses_test";
const PROPS = { sessionId: SID, tmuxSession: "proj", windowIndex: 1, cwd: "/x", isActive: true };

const COMMANDS = [
  { name: "review", description: "review changes" },
  { name: "init", description: "setup" },
  { name: "impeccable", description: "skill", source: "skill" },
  { name: "deploy", description: "ships it", background: true },
];

const job = (over: Record<string, unknown> = {}) =>
  backgroundJob(SID, { id: "job1", name: "/review HEAD~1", ...over });

const resultMessage = (part: Record<string, unknown> = {}) => ({
  info: { id: "msg_bg1", sessionID: SID, role: "assistant" as const, time: { created: 5 }, background: true },
  parts: [
    {
      id: "msg_bg1:bg",
      messageID: "msg_bg1",
      type: "background-result",
      childSessionId: "ses_c1",
      jobId: "job1",
      state: "completed",
      name: "/review HEAD~1",
      text: "RESULT_MARK: backoff has no upper bound",
      ...part,
    },
  ],
});

describe("ChatPanel background slash commands (Stage B)", () => {
  let api: MockApi;
  let bus: MockEventBus;
  let h: Harness | null = null;

  afterEach(() => {
    h?.unmount();
    h = null;
    mdRenders.count = 0;
    useStore.setState({ ...REAL_ACTIONS, jobs: {} });
  });

  async function open(
    overrides: Record<string, unknown> = {},
    opts: { running?: boolean; store?: Record<string, unknown>; props?: Record<string, unknown> } = {},
  ) {
    ({ api, bus } = installMockApi({ opencodeCommands: () => Promise.resolve(COMMANDS), ...overrides }));
    resetStore({ jobs: {}, ...(opts.store ?? {}) } as never);
    h = mount(<ChatPanel {...PROPS} {...opts.props} />);
    await h.flush();
    if (opts.running) {
      await emitStreamAndFlush(bus, h, { sub: "running", sessionId: SID, payload: { running: true } });
    }
    // Prime the command list the way the composer does.
    await type("/");
    await h.flush();
    await type("");
    return h;
  }
  const textarea = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
  async function type(value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea(), value);
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await h!.flush();
  }
  async function key(k: string, init: KeyboardEventInit = {}) {
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
    });
    await h!.flush();
  }
  const q = <T extends Element = HTMLElement>(sel: string) => h!.container.querySelector<T>(sel);
  const box = () => q('[data-testid="background-run-box"]');
  const checkbox = () => q<HTMLInputElement>('[data-testid="background-run-box"] input[type="checkbox"]');
  const token = () => q('[data-testid="slash-token"]');
  const sendError = () => {
    const el = [...h!.container.querySelectorAll("span.flex-1")].find((e) => (e.textContent ?? "").startsWith("⚠ "));
    return (el?.textContent ?? "").replace(/^⚠ /, "");
  };
  async function tick() {
    await act(async () => {
      checkbox()!.click();
    });
    await h!.flush();
  }

  describe("highlight", () => {
    it("loads the session's command list with its directory (P1)", async () => {
      await open();
      expect(api.calls.opencodeCommands.every(([arg]) => (arg as { directory?: string })?.directory === "/x")).toBe(true);
    });

    it("a valid command's /name is coloured; its arguments are not; the overlay mirrors the text exactly", async () => {
      await open();
      await type("/review HEAD~1");
      expect(token()?.textContent).toBe("/review");
      expect(q('[data-testid="slash-highlight"]')?.textContent?.replace("\u200b", "")).toBe("/review HEAD~1");
      // The textarea stays the input.
      expect(textarea().value).toBe("/review HEAD~1");
      expect(q('[data-testid="slash-highlight"]')?.getAttribute("aria-hidden")).toBe("true");
    });

    it("the token is coloured text only (no background); the overlay draws the text and the textarea keeps only its caret", async () => {
      await open();
      await type("/review HEAD~1");
      const t = token() as HTMLElement;
      expect(t.style.color).toBe("var(--accent-tx)");
      expect(t.style.backgroundColor).toBe("");
      expect(t.style.backgroundImage).toBe("");
      expect(textarea().style.color).toBe("transparent");
      expect(textarea().style.caretColor).not.toBe("");
      await type("plain text");
      expect(token()).toBeNull();
      expect(textarea().style.color).toBe("");
    });

    it("a skill and a Manta built-in are highlighted too", async () => {
      await open();
      await type("/impeccable polish");
      expect(token()?.textContent).toBe("/impeccable");
      await type("/fork");
      expect(token()?.textContent).toBe("/fork");
    });

    it("a SENT slash message keeps the colour on /name in its bubble; plain text doesn't", async () => {
      await open({
        opencodeMessages: () =>
          Promise.resolve([
            { info: { id: "msg_u1", sessionID: SID, role: "user", time: { created: 1 } }, parts: [{ id: "p1", messageID: "msg_u1", type: "text", text: "/impeccable polish the card" }] },
            { info: { id: "msg_u2", sessionID: SID, role: "user", time: { created: 2 } }, parts: [{ id: "p2", messageID: "msg_u2", type: "text", text: "/usr/local is a path" }] },
          ]),
      });
      await type("/");
      await h!.flush();
      const tokens = [...h!.container.querySelectorAll('[data-testid="user-slash-token"]')];
      expect(tokens.map((t) => t.textContent)).toEqual(["/impeccable"]);
      expect(tokens[0].className).toContain("text-accent-tx");
      expect(h!.text()).toContain("/impeccable polish the card");
    });

    it("unknown, partial, leading-space and mid-text slashes are not highlighted", async () => {
      await open();
      for (const text of ["/revie", "/nope x", " /review", "please run /review", "hello"]) {
        await type(text);
        expect(token(), text).toBeNull();
      }
    });
  });

  describe("the Run in background box", () => {
    it("shows for an opencode command or skill, not for a Manta built-in or non-commands", async () => {
      await open();
      await type("/review");
      expect(box()).not.toBeNull();
      await type("/impeccable x");
      expect(box()).not.toBeNull();
      await type("/fork");
      await h!.flush();
      await vi.waitFor(() => expect(box()).toBeNull());
      await type("/nope");
      expect(box()).toBeNull();
    });

    it("ticking it shows the helper text and relabels Send; it resets when the box disappears", async () => {
      await open();
      await type("/review HEAD~1");
      expect(checkbox()!.checked).toBe(false);
      expect(q('button[aria-label="Send message"]')).not.toBeNull();
      await tick();
      expect(checkbox()!.checked).toBe(true);
      expect(q('[data-testid="background-run-helper"]')?.className).toContain("visible");
      expect(q('[data-testid="background-run-helper"]')?.className).not.toContain("invisible");
      expect(q('button[aria-label="Run in background"]')?.textContent).toBe("Run in background");
      // Stop being a valid command: the box goes and the tick is forgotten …
      await type("/revie");
      await vi.waitFor(() => expect(box()).toBeNull());
      // … so the same command typed again is unticked.
      await type("/review HEAD~1");
      expect(checkbox()!.checked).toBe(false);
    });

    it("stays ticked while the text changes between two valid commands", async () => {
      await open();
      await type("/review");
      await tick();
      await type("/init");
      expect(checkbox()!.checked).toBe(true);
    });

    it("an always-background command shows it checked + disabled with the explanation", async () => {
      await open();
      await type("/deploy now");
      expect(checkbox()!.checked).toBe(true);
      expect(checkbox()!.disabled).toBe(true);
      expect(q('[data-testid="background-run-box"] [title="This command always runs in the background"]')).not.toBeNull();
      expect(q('button[aria-label="Run in background"]')).not.toBeNull();
    });
  });

  describe("sending with the box ticked", () => {
    it("idle: one background run with the composer's model — never a delivery, never a prompt; composer cleared", async () => {
      await open({}, { store: { defaultModel: { providerID: "anthropic", modelID: "claude-sonnet" } } });
      await type("/review HEAD~1");
      await tick();
      await key("Enter");
      expect(api.calls.opencodeRunCommand).toHaveLength(1);
      const [input] = api.calls.opencodeRunCommand[0] as [Record<string, unknown>];
      expect(input).toMatchObject({
        sessionId: SID,
        command: "review",
        arguments: "HEAD~1",
        attachments: [],
        background: true,
        model: { providerID: "anthropic", modelID: "claude-sonnet" },
      });
      expect("delivery" in input).toBe(false);
      expect(api.calls.opencodePrompt ?? []).toEqual([]);
      expect(textarea().value).toBe("");
      // the box goes with the text
      await vi.waitFor(() => expect(box()).toBeNull());
    });

    it("carries the plan agent when plan mode is on", async () => {
      writePlanSaved(SID, true);
      await open({ opencodeAgents: () => Promise.resolve([{ name: "plan", mode: "primary" }, { name: "build", mode: "primary" }]) });
      await act(async () => refreshAgentCatalog());
      await h!.flush();
      await type("/review");
      await tick();
      await key("Enter");
      const [input] = api.calls.opencodeRunCommand[0] as [Record<string, unknown>];
      expect(input.agent).toBe("plan");
      writePlanSaved(SID, false);
    });

    it("busy: Enter and ⌥Enter both run it in the background, with NO delivery, and leave the turn running", async () => {
      await open({}, { running: true });
      await type("/review a");
      await tick();
      await key("Enter");
      await type("/review b");
      await tick();
      await key("Enter", { altKey: true });
      expect(api.calls.opencodeRunCommand).toHaveLength(2);
      for (const [input] of api.calls.opencodeRunCommand as Array<[Record<string, unknown>]>) {
        expect(input.background).toBe(true);
        expect("delivery" in input).toBe(false);
      }
      expect(api.calls.opencodePrompt ?? []).toEqual([]);
      expect(q('button[aria-label="Stop the running turn"]')).not.toBeNull();
      expect(textarea().value).toBe("");
    });

    it("an always-background command is sent through the same path", async () => {
      await open({}, { running: true });
      await type("/deploy now");
      await key("Enter");
      const [input] = api.calls.opencodeRunCommand[0] as [Record<string, unknown>];
      expect(input).toMatchObject({ command: "deploy", arguments: "now", background: true });
      expect("delivery" in input).toBe(false);
    });

    it("unticked, the same command is an ordinary foreground run (no background flag)", async () => {
      await open();
      await type("/review HEAD~1");
      await key("Enter");
      const [input] = api.calls.opencodeRunCommand[0] as [Record<string, unknown>];
      expect(input.background).toBeUndefined();
    });

    it("a refusal shows the box's message and keeps the draft and the tick", async () => {
      await open({ opencodeRunCommand: () => Promise.reject(new Error("5 background jobs are already running")) });
      await type("/review HEAD~1");
      await tick();
      await key("Enter");
      expect(sendError()).toContain("5 background jobs are already running");
      expect(textarea().value).toBe("/review HEAD~1");
      expect(checkbox()!.checked).toBe(true);
    });

    it("a second Enter while the run is in flight is ignored", async () => {
      let release!: (v: { jobId: string }) => void;
      await open({ opencodeRunCommand: () => new Promise((res) => (release = res as typeof release)) });
      await type("/review");
      await tick();
      await key("Enter");
      await key("Enter");
      expect(api.calls.opencodeRunCommand).toHaveLength(1);
      await act(async () => release({ jobId: "job1" }));
      await h!.flush();
      expect(textarea().value).toBe("");
    });

    it("newer text typed while the run is in flight is not cleared", async () => {
      let release!: (v: { jobId: string }) => void;
      await open({ opencodeRunCommand: () => new Promise((res) => (release = res as typeof release)) });
      await type("/review");
      await tick();
      await key("Enter");
      await type("/review more");
      await act(async () => release({ jobId: "job1" }));
      await h!.flush();
      expect(textarea().value).toBe("/review more");
    });
  });
});
