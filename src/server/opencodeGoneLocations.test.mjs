// A session whose folder is gone (a deleted worktree) answers every pending-items read with a 404 LocationNotFoundError, for ever
// (~36 failing reads a minute on the live box). The first answer is remembered; the session is not asked again until its folder exists.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listPermissions, listQuestions, listQuestionForms, listRunningShells, _setOcTransport, _resetSessionDirectoryCache, _resetGoneLocations, moveSession } from "./opencode.mjs";
import { json, makeWithV2 } from "./fixtures/opencodeV2Router.mjs";

const withV2 = makeWithV2({ setTransport: _setOcTransport, resetSessionDirectoryCache: _resetSessionDirectoryCache });
const only = (calls, method, path) => calls.filter((c) => c.method === method && c.path === path);

beforeEach(() => _resetGoneLocations());

const notFound = (directory) => () => json({ _tag: "LocationNotFoundError", location: { directory }, message: `Location not found: ${directory}` }, 404);
const gone = () => join(mkdtempSync(join(tmpdir(), "gone-loc-")), "deleted-worktree"); // a folder that does not exist

test("a session whose folder is gone is asked once, then answered 'nothing pending' with no request", async () => {
  const dir = gone();
  const calls = await withV2({ "GET /api/session/ses_gone/permission": notFound(dir), "GET /api/session/ses_gone/form": notFound(dir) }, async () => {
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(await listPermissions("ses_gone"), []);
      assert.deepEqual(await listQuestions("ses_gone"), []);
      assert.deepEqual(await listQuestionForms("ses_gone"), []);
    }
  });
  assert.equal(only(calls, "GET", "/api/session/ses_gone/permission").length, 1, "fifteen reads, one request");
  // (the session is remembered as gone, not the one route: the question reads that followed never went out)
  assert.equal(only(calls, "GET", "/api/session/ses_gone/form").length, 0);
});

test("a question read finds a gone folder just the same", async () => {
  const dir = gone();
  const calls = await withV2({ "GET /api/session/ses_q/form": notFound(dir) }, async () => {
    for (let i = 0; i < 4; i++) assert.deepEqual(await listQuestions("ses_q"), []);
    assert.deepEqual(await listQuestionForms("ses_q"), []);
  });
  assert.equal(only(calls, "GET", "/api/session/ses_q/form").length, 1);
});

test("a strict reader still gets the failure (the reconcile must never read a refusal as 'nothing pending'), without a request", async () => {
  const dir = gone();
  const calls = await withV2({ "GET /api/session/ses_gone/permission": notFound(dir) }, async () => {
    await assert.rejects(listPermissions("ses_gone", { strict: true }), /listPermissions 404.*LocationNotFoundError/);
    await assert.rejects(listPermissions("ses_gone", { strict: true }), /listPermissions 404.*LocationNotFoundError/);
    await assert.rejects(listPermissions("ses_gone", { strict: true }), /listPermissions 404.*LocationNotFoundError/);
  });
  assert.equal(only(calls, "GET", "/api/session/ses_gone/permission").length, 1);
});

test("when the folder exists again (a resumed job's worktree) the session is read for real again", async () => {
  const dir = gone();
  let phase = "gone";
  const calls = await withV2(
    { "GET /api/session/ses_back/permission": () => (phase === "gone" ? notFound(dir)() : json({ data: [] })) },
    async () => {
      assert.deepEqual(await listPermissions("ses_back"), []);
      assert.deepEqual(await listPermissions("ses_back"), []); // answered from memory
      mkdirSync(dir, { recursive: true });
      phase = "back";
      assert.deepEqual(await listPermissions("ses_back"), []); // a real read: the folder is there
      assert.deepEqual(await listPermissions("ses_back"), []);
    },
  );
  assert.equal(only(calls, "GET", "/api/session/ses_back/permission").length, 3, "1 (gone) + 2 (folder back: not remembered any more)");
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

test("a session moved to a new folder is read for real again, though its old folder is still gone", async () => {
  const dir = gone();
  const calls = await withV2(
    { "GET /api/session/ses_moved/permission": () => notFound(dir)(), "POST /api/session/ses_moved/move": null },
    async () => {
      assert.deepEqual(await listPermissions("ses_moved"), []);
      assert.deepEqual(await listPermissions("ses_moved"), []); // answered from memory: the old folder is gone
      await moveSession("ses_moved", tmpdir());
      await listPermissions("ses_moved"); // a real read: the session lives somewhere else now
    },
  );
  assert.equal(only(calls, "GET", "/api/session/ses_moved/permission").length, 2, "1 (gone) + 1 (after the move)");
});

test("a refused move changes nothing: the session is still remembered as gone", async () => {
  const dir = gone();
  const calls = await withV2(
    { "GET /api/session/ses_nomove/permission": () => notFound(dir)(), "POST /api/session/ses_nomove/move": () => new Response("refused", { status: 400 }) },
    async () => {
      await listPermissions("ses_nomove");
      await assert.rejects(moveSession("ses_nomove", tmpdir()), (e) => e.status === 400);
      await listPermissions("ses_nomove");
    },
  );
  assert.equal(only(calls, "GET", "/api/session/ses_nomove/permission").length, 1);
});

test("other failures are not remembered: a 404 that is not LocationNotFound, a 500, a different session", async () => {
  const dir = gone();
  const calls = await withV2(
    {
      "GET /api/session/ses_plain/permission": () => new Response("no such thing", { status: 404 }),
      "GET /api/session/ses_500/permission": () => new Response("boom", { status: 500 }),
      "GET /api/session/ses_gone/permission": notFound(dir),
      "GET /api/session/ses_ok/permission": () => json({ data: [] }),
    },
    async () => {
      for (let i = 0; i < 3; i++) {
        await listPermissions("ses_plain");
        await listPermissions("ses_500");
        await listPermissions("ses_gone");
        await listPermissions("ses_ok");
      }
    },
  );
  assert.equal(only(calls, "GET", "/api/session/ses_plain/permission").length, 3);
  assert.equal(only(calls, "GET", "/api/session/ses_500/permission").length, 3);
  assert.equal(only(calls, "GET", "/api/session/ses_ok/permission").length, 3, "a healthy session is read every time");
  assert.equal(only(calls, "GET", "/api/session/ses_gone/permission").length, 1);
});

// What the pending-asks index reads: "this session no longer exists" (a 404 whose body names it: SessionNotFoundError or LocationNotFoundError) is told apart from "unknown" (a bare 404, 5xx, network)
test("a strict read of one session's list says `sessionGone` for a 404 that names the session or its folder gone (also from memory) and not for a bare 404, a 5xx, a network error or a box-wide read", async () => {
  const dir = gone();
  const sessionGone = async (read) => {
    try {
      await read();
    } catch (e) {
      return e.sessionGone === true;
    }
    assert.fail("the strict read should have rejected");
  };
  await withV2(
    {
      "GET /api/session/ses_nf/permission": () => json({ _tag: "SessionNotFoundError", sessionID: "ses_nf" }, 404),
      // opencode answers a route it doesn't know with a bare 404 (empty body): that must never read as "session gone"
      "GET /api/session/ses_nf/form": () => new Response("", { status: 404 }),
      "GET /api/session/ses_text/permission": () => new Response("no such thing", { status: 404 }),
      "GET /api/session/ses_other/permission": () => json({ _tag: "SomethingElseError" }, 404),
      "GET /api/session/ses_gone/permission": notFound(dir),
      "GET /api/session/ses_500/permission": () => new Response("boom", { status: 500 }),
      "GET /api/session/ses_net/permission": () => {
        throw new TypeError("fetch failed");
      },
      "GET /api/permission": () => json({ _tag: "SessionNotFoundError" }, 404),
    },
    async () => {
      assert.equal(await sessionGone(() => listPermissions("ses_nf", { strict: true })), true, "404 session not found");
      assert.equal(await sessionGone(() => listQuestions("ses_nf", { strict: true })), false, "a bare 404 (an unknown route) is not 'gone'");
      assert.equal(await sessionGone(() => listPermissions("ses_text", { strict: true })), false, "a 404 with a plain-text body is not 'gone'");
      assert.equal(await sessionGone(() => listPermissions("ses_other", { strict: true })), false, "a 404 with another error tag is not 'gone'");
      assert.equal(await sessionGone(() => listPermissions("ses_gone", { strict: true })), true, "gone folder, first read");
      assert.equal(await sessionGone(() => listPermissions("ses_gone", { strict: true })), true, "gone folder, answered from memory");
      assert.equal(await sessionGone(() => listPermissions("ses_500", { strict: true })), false, "5xx");
      assert.equal(await sessionGone(() => listPermissions("ses_net", { strict: true })), false, "network error");
      assert.equal(await sessionGone(() => listPermissions(undefined, { strict: true })), false, "a box-wide read has no session to be gone");
    },
  );
});

test("the running-commands read of a folder that is gone answers 'none'; any other failure is still a failure", async () => {
  const dir = gone();
  let answer = notFound(dir);
  await withV2({ "GET /api/shell": () => answer() }, async () => {
    assert.deepEqual(await listRunningShells({ directory: dir }), []);
    answer = () => json({ _tag: "SessionNotFoundError", message: "no" }, 404);
    await assert.rejects(listRunningShells({ directory: dir }), /listRunningShells 404/);
    answer = () => json({ message: "boom" }, 500);
    await assert.rejects(listRunningShells({ directory: dir }), /listRunningShells 500/);
  });
});
