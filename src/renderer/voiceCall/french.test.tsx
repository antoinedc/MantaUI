// @vitest-environment jsdom
// The window's words in a French call (the box says `language: "fr"`), and English without that field.
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, type Harness } from "../testHarness";

vi.mock("../platform", async (load) => ({ ...(await load<object>()), IS_MAC: true }));
import { refreshVoiceStatus } from "./availability";
import { endCall, setCallDeps, startCall } from "./call";
import { fakeCall } from "./fakeCall";
import { VoiceBar } from "./VoiceBar";

const box = async (answer: object | Error) => {
  (window as unknown as { api: object }).api = { voiceStatus: () => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)) };
  await refreshVoiceStatus();
};

let h: Harness | null = null;
afterEach(async () => {
  act(() => endCall());
  h?.unmount();
  h = null;
  setCallDeps(null);
  await box({ available: true });
});

const words = () => [...h!.container.querySelectorAll("button")].map((b) => b.textContent);

async function bar() {
  const f = fakeCall();
  h = mount(<VoiceBar />);
  await act(async () => {
    await startCall();
    f.answer();
  });
  return f;
}

describe("voice mode's words", () => {
  it("are French, and marked as French, when the box says so", async () => {
    await box({ available: true, language: "fr" });
    await bar();
    const section = h!.container.querySelector("section")!;
    expect([section.getAttribute("lang"), section.getAttribute("aria-label")]).toEqual(["fr", "Appel vocal"]);
    expect(words()).toEqual(["Couper le micro", "Écrire", "Raccrocher"]);
    expect(section.textContent).toContain("J’écoute");
  });

  it("stay English, with no language mark, for a box that says none", async () => {
    await box({ available: true });
    await bar();
    expect(h!.container.querySelector("section")!.hasAttribute("lang")).toBe(false);
    expect(words()).toEqual(["Mute", "Type", "End"]);
  });

  it("say a refused microphone and a dropped connection in French, also after the box can't be asked", async () => {
    await box({ available: true, language: "fr" });
    const denied = fakeCall({ audio: () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })) });
    await startCall();
    expect(denied.toasts[0][0]).toMatch(/^Manta n’a pas le droit d’utiliser le micro/);
    const f = fakeCall();
    await startCall();
    f.answer();
    await box(new Error("offline"));
    f.socket().onclose!();
    expect(f.toasts[0][0]).toBe("La connexion avec ton serveur est coupée. L’appel est terminé.");
  });
});
