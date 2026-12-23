// testHelpers.mjs — shared setup for the alert-field and card-push tests.
// Not a test file (the runner globs *.test.mjs).

import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePush } from "./index.mjs";

export const BOX_ID = "abcdef0123456789abcdef0123456789";
export const BOX_BEARER = "0".repeat(28) + "900d";
export const BOXES = {
  [BOX_ID]: {
    gateway_token: BOX_BEARER,
    ip: "1.2.3.4",
    host: `${BOX_ID}.boxes.mantaui.com`,
    registeredAt: 1,
    updatedAt: 1,
    recordId: 1,
  },
};

export const deviceToken = (seed) => seed.padStart(64, "0");

// A throwaway APNs signing key, removed when the test ends.
export async function apnsConfigFor(t) {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const dir = await mkdtemp(join(tmpdir(), "manta-gw-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p8Path = join(dir, "key.p8");
  await writeFile(p8Path, privateKey.export({ type: "pkcs8", format: "pem" }));
  return { teamId: "FSQ3HS4Z24", keyId: "82P7483297", bundleId: "com.antoinedc.mantaui", p8Path };
}

// An APNs stand-in that records every request and answers each with `reply(req)`.
export function fakeApns(reply = () => ({ status: 200, body: null })) {
  const calls = [];
  const send = async (req) => {
    calls.push(req);
    return reply(req);
  };
  return { calls, send };
}

// POST /push for one device; returns the response and what reached Apple.
export async function push(t, payload) {
  const apns = fakeApns();
  const response = await handlePush({
    body: { box_id: BOX_ID, tokens: [deviceToken("a")], payload, __bearer: BOX_BEARER },
    store: BOXES,
    apnsConfig: await apnsConfigFor(t),
    apnsSender: apns.send,
  });
  return {
    response,
    calls: apns.calls,
    envelope: apns.calls[0] && JSON.parse(apns.calls[0].body),
  };
}
