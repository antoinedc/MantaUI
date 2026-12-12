import { createDeliverables } from "./deliverables.mjs";
import { createDeliverableRoutes } from "./deliverableRoutes.mjs";

/** Integration worker owns verified invocation/binding, central receipt edges,
 * auth and routing. No shared server entry or central store dependency here. */
export function registerDeliverables({ store = createDeliverables(), verifyInvocation, onReceipt, ...routeDeps }) {
  if (typeof verifyInvocation !== "function" || typeof onReceipt !== "function") throw new Error("Verified delivery collector adapters are required");
  const routes = createDeliverableRoutes({ store, ...routeDeps });
  const captureHooks = {
    async prepare({ tool, input, sessionID, messageID, callID, filePath }) {
      // null means positively untracked. An unavailable binding must throw, not
      // return null: no filename, parent-session or newest-request inference.
      const verified = await verifyInvocation({ tool, input, sessionID, messageID, callID });
      if (verified === null) return null;
      if (!verified?.producer || verified.producer.sessionId !== sessionID || verified.producer.messageId !== messageID || verified.producer.callId !== callID) throw new Error("Delivery invocation couldn't be verified");
      const receipt = await store.capture({ tool, input, filePath, ...verified });
      return {
        path: store.snapshotPath(receipt.id),
        receiptId: receipt.id,
        notePublication: (registration) => store.notePublication(receipt.id, registration),
        async complete(registration) {
          const ready = await store.complete(receipt.id, registration);
          // Idempotent central edge write, keyed by receipt id. A split failure
          // stays recoverable and is reported, not sold as successful delivery.
          await onReceipt(ready);
          return { id: ready.id, state: "ready" };
        },
      };
    },
    async stopPublication(id, slug) {
      for (const receipt of store.stopPublication(id, slug)) await onReceipt(receipt);
      await store.sweep();
    },
  };
  return { ...routes, store, captureHooks, sweep: store.sweep, dispose() { routes.dispose(); store.close(); } };
}
