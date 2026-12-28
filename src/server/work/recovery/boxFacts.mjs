// What the recovery engine reads of this box (engine.mjs `facts`), over the box's own readers.
import { existsSync } from "node:fs";
import { adapterForProviderID } from "../../usage.mjs";
import { planLimitOfEnd } from "./ledger.mjs";

export function createRecoveryFacts({ accounts, limits, trackerHost, seats, readSession, routines, exists = existsSync }) {
  return {
    usableAccounts: async (providerID) => {
      const states = await accounts.seatStates(adapterForProviderID(providerID));
      return states?.seats.length ? states.seats.filter((s) => s.usable).length : null;
    },
    limitResetsAt: async (job) => planLimitOfEnd(limits, job)?.resetsAt ?? null,
    // false when the project has no folder left (`folderOf` throws then, and the question would never be asked); an unreadable registry throws
    projectFolderExists: (project) => trackerHost.hasFolder(project),
    folderExists: async (path) => exists(path),
    hasAccounts: async (providerID) => !!seats.accountsFor(adapterForProviderID(providerID)),
    sessionExists: async (sessionId) => {
      const read = await readSession(sessionId);
      if (read?.state !== "found" && read?.state !== "missing") throw new Error("couldn't check its session");
      return read.state === "found";
    },
    routineSchedule: (routineId) => routines.scheduleOf(routineId),
  };
}
