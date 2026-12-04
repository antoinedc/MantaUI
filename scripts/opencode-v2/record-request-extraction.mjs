#!/usr/bin/env node
// Explicit local-only qualification. Bundle on a disposable VM; run the small
// network driver on the signed-in box. CI never executes --record or gets auth.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateTextStrict, listRoutableModels } from "../../src/server/opencode.mjs";
import { checkedPacket, extractionInstruction, EXTRACTION_VERSION, packetHash, parseExtraction } from "../../src/server/requests/extraction.mjs";
import { semanticCases } from "../../src/server/requests/fixtures/semantic.cases.mjs";
import { assertSemanticResult } from "../../src/server/requests/fixtures/semantic.assertions.mjs";

const args = process.argv.slice(2);
if (!args.includes("--record")) throw new Error("Explicit --record is required; run only on the signed-in box, never CI/Freestyle");
const option = (name) => { const i = args.indexOf(`--${name}`); if (i < 0 || !args[i + 1]) throw new Error(`Missing --${name}`); return args[i + 1]; };
const modelID = option("model"), out = resolve(option("out"));
const sha = (text) => createHash("sha256").update(text).digest("hex");
const models = await listRoutableModels();
if (!models.some((m) => m.providerID === "openai" && m.id === modelID)) throw new Error("The requested existing OpenAI model isn't connected");
const model = { providerID: "openai", modelID };
const recording = { v: 1, schemaVersion: EXTRACTION_VERSION, contractSha256: sha(readFileSync("src/server/requests/extraction.mjs")), model, recordedAt: new Date().toISOString(), syntheticOnly: true, passes: [[], []] };
let failures = 0;
async function ask(kind, input) {
  const packet = checkedPacket(kind, input), instruction = extractionInstruction(kind, packet);
  const raw = await generateTextStrict({ instruction, model, signal: AbortSignal.timeout(20_000) });
  return { packet, raw, packetHash: packetHash(packet), promptSha256: sha(instruction) };
}
for (let pass = 0; pass < 2; pass++) {
  // Two independent helper sessions at most. Each call goes through existing
  // provider/seat signing and the production tool-less hidden-session path.
  let next = 0;
  await Promise.all([0, 1].map(async () => {
    while (next < semanticCases.length) {
      const example = semanticCases[next++];
      let row = { id: example.id, kind: example.kind };
      try {
        const reply = await ask(example.kind, example.input);
        row = { ...row, raw: reply.raw, packetHash: reply.packetHash, promptSha256: reply.promptSha256 };
        const value = parseExtraction(example.kind, reply.raw, reply.packet);
        assertSemanticResult(example, value);
        if (example.kind === "intent" && value.intents.some((i) => i.notify)) {
          const consent = await ask("consent", { v: 1, packet: reply.packet, intents: value.intents, priorPolicies: [] });
          row.consent = { raw: consent.raw, packetHash: consent.packetHash, promptSha256: consent.promptSha256 };
          const assessment = parseExtraction("consent", consent.raw, consent.packet);
          if (assessment.decisions.some((d) => !d.confirmed)) throw new Error("Explicit worked-example consent wasn't independently confirmed");
        }
        row.qualified = true;
      } catch (e) {
        row.qualified = false;
        // Only synthetic validation diagnostics; never store HTTP error bodies,
        // auth, session ids or provider credentials in CI recordings.
        row.failure = e?.name === "AssertionError" ? e.message.split("\n")[0] : e?.code ?? (Number.isInteger(e?.status) ? `HTTP_${e.status}` : "qualification_failed");
        failures++;
      }
      recording.passes[pass].push(row);
      console.log(`pass=${pass + 1} ${example.id} ${row.qualified ? "qualified" : `FAILED ${row.failure}`}`);
      writeFileSync(out, `${JSON.stringify(recording, null, 2)}\n`, { mode: 0o600 });
    }
  }));
  recording.passes[pass].sort((a, b) => a.id.localeCompare(b.id));
}
writeFileSync(out, `${JSON.stringify(recording, null, 2)}\n`, { mode: 0o600 });
console.log(`cases=${semanticCases.length} independent_passes=2 failures=${failures}`);
if (failures) process.exitCode = 1;
