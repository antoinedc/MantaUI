// @vitest-environment jsdom
// Attaching a file sends the File itself (so a large one is never loaded whole), and ✕ stops an upload in flight.
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../chatShared";
import { type ComposerAttachments, useComposerAttachments } from "./useComposerAttachments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

describe("useComposerAttachments", () => {
  it("uploads the File and aborts it when its chip is removed", async () => {
    const sent: Array<{ buffer: unknown; signal?: AbortSignal }> = [];
    Object.assign(window, {
      api: {
        getPathForFile: () => "",
        uploadBuffer: (input: { buffer: unknown; signal?: AbortSignal }) => {
          sent.push(input);
          return new Promise<string>(() => {});
        },
      },
    });
    let hook!: ComposerAttachments;
    let chips: Attachment[] = [];
    function Probe() {
      const [attachments, setAttachments] = useState<Attachment[]>([]);
      chips = attachments;
      hook = useComposerAttachments({ uploadProjectName: "p", setAttachments });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    const file = new File(["x"], "big.zip", { type: "application/zip" });
    await act(async () => { void hook.addDroppedFiles([file]); });

    expect(sent[0].buffer).toBe(file);
    expect(sent[0].signal?.aborted).toBe(false);
    act(() => hook.removeAttachment(chips[0].id));
    expect(sent[0].signal?.aborted).toBe(true);
    expect(chips).toEqual([]);
    act(() => root.unmount());
  });
});
