// The provider contract on the Freestyle provider over the fake account.
import { createFakeFreestyle } from "./fakeFreestyle.mjs";
import { createFreestyleProvider } from "./freestyle.mjs";
import { providerContract } from "./providerContract.mjs";

providerContract("freestyle", () => {
  const f = createFakeFreestyle();
  const logs = [];
  // Freestyle refuses to pause a paused machine
  f.hooks.pauseVm = (id) => {
    if (f.vms.get(id).state === "paused") throw new Error("already paused");
  };
  const answer = (fields) => () => {
    f.hooks.createVm = () => {
      throw Object.assign(new Error("the account said no"), fields);
    };
  };
  return {
    answers: {
      refused: [answer({ status: 401, code: "UNAUTHORIZED" })],
      full: [answer({ status: 429, code: "LIMIT_EXCEEDED" })],
      // unknown codes included, also of a status that is known
      other: [answer({ status: 429, code: "RATE_LIMITED" }), answer({ status: 429 }), answer({ status: 403, code: "LIMIT_EXCEEDED" }), answer({ status: 500 }), answer({})],
    },
    provider: createFreestyleProvider({ client: f.client, box: "box-1", log: (level, msg) => logs.push(`${level} ${msg}`) }),
    logs,
    looksThrough: () => void (f.hooks.exec = (_id, command) => (/rescueSave\.mjs$/.test(command) ? '{"looked":true,"nothing":true}' : "")),
    files: { "setup.sh": Buffer.from("true") },
    stranger: async (name) => (await f.api.createVm({ slug: name, metadata: { owner: "manta", box: "box-2" } })).id,
    strangerImage: async () => {
      const image = { id: "sh-other", slug: "manta-snap-00000000-proj-x" };
      f.snapshots.set(image.id, image);
      return image;
    },
    timers(id) {
      const vm = f.vms.get(id);
      const now = Object.assign({}, vm.spec, ...vm.patches);
      return { stopsAfterMs: now.maxRunSeconds * 1000, goneAfterMs: (now.autoDeleteSeconds > 0 ? now.autoDeleteSeconds : now.ttlSeconds) * 1000 };
    },
  };
});
