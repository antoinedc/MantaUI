// An ask id two tasks hold, in every order: whose is it after the live event and after the re-read?
import { createPendingAsks } from "../../../../../src/server/pendingAsks.mjs";
const form = (sessionID) => ({ id: "x_1", sessionID, mode: "form", metadata: { kind: "question" }, fields: [] });
for (const order of [["ses_a", "ses_b"], ["ses_b", "ses_a"]]) {
  const row = (sid) => [{ id: "x_1", sessionID: sid }];
  const asks = createPendingAsks({ listQuestions: async (s) => (s ? row(s) : []), listPermissions: async (s) => (s ? row(s) : []), sessionIds: async () => order });
  for (const s of ["ses_a", "ses_b"]) {
    asks.observe({ type: "permission.asked", data: { id: "x_1", sessionID: s, action: "bash", resources: [] } });
    asks.observe({ type: "form.created", data: { form: form(s) } });
  }
  const live = [asks.holderOf("permission", "x_1"), asks.holderOf("question", "x_1")];
  await asks.reconcile();
  console.log("re-read order", order.join(","), "| live:", live.join(" "), "| after re-read:", asks.holderOf("permission", "x_1"), asks.holderOf("question", "x_1"));
}
