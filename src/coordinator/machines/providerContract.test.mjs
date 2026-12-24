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
  return {
    provider: createFreestyleProvider({ client: f.client, box: "box-1", log: (level, msg) => logs.push(`${level} ${msg}`) }),
    logs,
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
