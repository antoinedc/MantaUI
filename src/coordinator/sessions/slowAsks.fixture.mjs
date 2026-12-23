// Preloaded into a machine's daemon by workers.e2e.mjs: while the file MANTA_E2E_SLOW_ASKS names exists, its read of the open questions is slow,
// so the live event of a question is far ahead of the stored one.
import { existsSync } from "node:fs";

const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if ((init?.method ?? "GET") === "GET" && /\/api\/session\/[^/]+\/form$/.test(String(url)) && existsSync(process.env.MANTA_E2E_SLOW_ASKS)) await new Promise((r) => setTimeout(r, 1500));
  return real(url, init);
};
