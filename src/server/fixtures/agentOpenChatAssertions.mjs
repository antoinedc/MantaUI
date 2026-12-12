// Shared by agents.test.mjs and agentsChat.test.mjs: a specialist that has no conversation is refused by `openChat`,
// and nothing (session, tmux session or window) is created by the refusal. `f` is either file's fixture (`engine` + `calls`).
import assert from "node:assert/strict";

export async function assertOpenChatRefusedCreatingNothing(f, slug = "dev", name = "Dev") {
  await assert.rejects(f.engine.openChat({ slug }), new RegExp(`${name} has no conversation to open; ask Manta in a project chat`));
  assert.equal(f.calls.createSession.length + f.calls.newSession.length + f.calls.newWindow.length, 0);
}
