// Applied only on the review VM (never committed to the product): the demo `back` moment has one waiting topic and two open ones, so
// add the cases the picker has to cope with — every kind of waiting line (160 characters, stopped, never started, permission, tracker,
// a finding), a long title, and a dozen open topics (the list must scroll).
import fs from "node:fs";
const f = "src/renderer/api/demoTopics.ts";
let s = fs.readFileSync(f, "utf8");
const extra = `
    T("t_w2", { title: "Reel audio check: pick the voice-over for the launch reel", status: "waiting", updatedAt: ago(25 * MIN), anchorMessageId: "m_a6", waiting: { kind: "failed", workKey: "job_x", text: "\\"Reel audio check\\" needs your decision: Which of the two voice-over takes should the launch reel use, the warm one or the studio one that is slightly longer?" } }),
    T("t_w3", { title: "Newsletter signup form", status: "waiting", updatedAt: ago(50 * MIN), waiting: { kind: "failed", text: "\\"Wire the signup form\\" was stopped" } }),
    T("t_w4", { title: "Invoice export to accounting", status: "waiting", updatedAt: ago(70 * MIN), waiting: { kind: "failed", text: "\\"Invoice export\\" never started — nothing ran" } }),
    T("t_w5", { title: "Deploy the staging build", status: "waiting", updatedAt: ago(80 * MIN), waiting: { kind: "permission", text: "\\"Deploy staging\\" needs your OK" } }),
    T("t_w6", { title: "Tracker: renewal date for the Envie domain", status: "waiting", updatedAt: ago(90 * MIN), waiting: { kind: "tracker" } }),
    T("t_w7", { title: "Background finding about menu OCR accuracy", status: "waiting", updatedAt: ago(95 * MIN), waiting: { kind: "ask" } }),
    ...Array.from({ length: 14 }, (_, i) => T("t_o" + i, { title: "Reel " + (i + 1) + ": a long working title about cutting the restaurant launch video for social", status: "open", updatedAt: ago((5 + i) * HOUR) })),
`;
s = s.replace(`    menus,\n  ];\n}`, `${extra}    menus,\n  ];\n}`);
if (!s.includes("t_w2")) throw new Error("patch did not apply");
fs.writeFileSync(f, s);

