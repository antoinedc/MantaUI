// Test support for pageChanges.mjs: one valid change, target and drawing. Not product code.
let seq = 0;
export const changeId = (k = ++seq) => `chg_${k.toString(16).padStart(16, "0")}`;
export const sampleTarget = (over = {}) => ({
  anchor: { tag: "button", path: "body>main>button", text: "Start a sandbox", quote: { exact: "Start a sandbox", prefix: "", suffix: "" }, ox: 0.5, oy: 0.5 },
  name: "Button “Start a sandbox”", board: "A · Count first", shape: "button.primary", screen: { state: "full" }, view: { w: 1280, h: 800 }, ...over,
});
export const sampleDraw = (pts = [[0, 0, 0.5], [10, 10, 0.5]]) => ({ kind: "pen", pts, dx: 0, dy: 0, about: "arrow from Count to Meter" });
export const sampleChange = (over = {}) => ({
  id: changeId(), n: 0, on: "art_00000000-0000-0000-0000-000000000001", version: 1, target: sampleTarget(), text: "make it calmer", voices: [], edits: null, draw: null, ...over,
});
