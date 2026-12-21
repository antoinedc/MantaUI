// @vitest-environment jsdom
//
// What the lightened composers' voice hook adds to `useVoice` (HTML artifacts step 4): a page's note popover is told of each STORED voice note as it arrives (its id and duration go with the note),
// and can turn the keyboard shortcuts off (one take on a screen, not two).

import { afterEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import type { VoiceNoteRecord } from "../../shared/types";
import { mount, type Harness } from "../testHarness";
import { useLiteVoice } from "./useLiteVoice";

const seen = vi.hoisted(() => ({ args: null as null | Record<string, unknown> }));
vi.mock("./useVoice", () => ({ useVoice: (args: Record<string, unknown>) => ((seen.args = args), {}) }));

const note = (id: string): VoiceNoteRecord => ({ id, sessionId: "s", transcript: "hi", mime: "audio/webm", durationMs: 7000, peaks: new Uint8Array(), createdAt: 0, expiresAt: null, audioAvailable: true });

describe("useLiteVoice", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const Probe = ({ onNote, keybinds }: { onNote?: (n: VoiceNoteRecord) => void; keybinds?: boolean }) => {
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const submitRef = useRef<() => void>(() => {});
    useLiteVoice({ input: "", setInput: () => {}, inputRef, submitRef, setError: () => {}, setNotice: () => {}, setTranscribing: () => {}, sessionId: "s", onNote, keybinds });
    return null;
  };
  const setVoiceNotes = seen_setVoiceNotes;
  function seen_setVoiceNotes(update: Parameters<VoiceSetter>[0]) {
    (seen.args!.setVoiceNotes as VoiceSetter)(update);
  }
  type VoiceSetter = (update: VoiceNoteRecord[] | ((prev: VoiceNoteRecord[]) => VoiceNoteRecord[])) => void;

  it("tells onNote of each stored voice note as it is added (the way useVoice adds one), whether it adds with an updater or a list", async () => {
    const onNote = vi.fn();
    h = mount(<Probe onNote={onNote} />);
    await h.flush();
    setVoiceNotes((prev) => [...prev, note("a".repeat(32))]);
    expect(onNote).toHaveBeenCalledExactlyOnceWith(note("a".repeat(32)));
    setVoiceNotes([note("b".repeat(32)), note("c".repeat(32))]);
    expect(onNote.mock.calls.map((c) => c[0].id)).toEqual(["a".repeat(32), "b".repeat(32), "c".repeat(32)]);
  });

  it("with no onNote (the composers' own use) a stored note is not kept anywhere and nothing breaks", async () => {
    h = mount(<Probe />);
    await h.flush();
    expect(() => setVoiceNotes((prev) => [...prev, note("a".repeat(32))])).not.toThrow();
  });

  it("passes keybinds on to useVoice (a second recorder on a screen turns the shortcuts off), and leaves it unset otherwise", async () => {
    h = mount(<Probe keybinds={false} />);
    await h.flush();
    expect(seen.args!.keybinds).toBe(false);
    h.unmount();
    h = mount(<Probe />);
    await h.flush();
    expect(seen.args!.keybinds).toBeUndefined();
  });
});
