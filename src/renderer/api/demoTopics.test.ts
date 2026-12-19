import { describe, expect, it } from "vitest";
import { TOPICS_VARIANTS, createDemoTopicsApi, pickTopicsVariant, topicsTranscript } from "./demoTopics";
import { focusedMessageIds, extrasByMessage } from "../topics/focus";
import { isSupportedMembership, isSupportedThread, showAllTopicsButton } from "../topics/model";

describe("the topics demo box", () => {
  it("an unknown variant falls back to 'back'", () => {
    expect(pickTopicsVariant("nope")).toBe("back");
    expect(pickTopicsVariant(null)).toBe("back");
    for (const v of TOPICS_VARIANTS) expect(pickTopicsVariant(v)).toBe(v);
  });

  it("every membership id points at a message and a topic that exist, in every variant", async () => {
    for (const v of TOPICS_VARIANTS) {
      const api = createDemoTopicsApi(v);
      const th = await api.topicsThread();
      const m = await api.topicsMembership();
      if (!isSupportedThread(th) || !isSupportedMembership(m)) {
        expect(v).toBe("unsupported");
        continue;
      }
      const ids = new Set(topicsTranscript(v).map((x) => x.info.id));
      const topics = new Set(th.topics.map((t) => t.id));
      for (const [mid, tid] of [...Object.entries(m.messages), ...Object.entries(m.cards)]) {
        expect(ids.has(mid), `${v}: message ${mid}`).toBe(true);
        expect(topics.has(tid), `${v}: topic ${tid}`).toBe(true);
      }
      for (const t of th.topics) for (const w of t.work) if (w.resultMessageId) expect(ids.has(w.resultMessageId), `${v}: result ${w.resultMessageId}`).toBe(true);
      if (th.sinceYouWereHere?.firstMessageId) expect(ids.has(th.sinceYouWereHere.firstMessageId)).toBe(true);
    }
  });

  it("the moments match the mockup: new has no chips; two has two; back has a waiting, an in-progress, an open and a done topic and the All topics button", async () => {
    const t = async (v: (typeof TOPICS_VARIANTS)[number]) => {
      const th = await createDemoTopicsApi(v).topicsThread();
      if (!isSupportedThread(th)) throw new Error("unsupported");
      return th;
    };
    expect((await t("new")).topics).toEqual([]);
    expect((await t("two")).topics.map((x) => x.status)).toEqual(["inProgress", "open"]);
    const back = await t("back");
    expect(back.topics.map((x) => x.status).sort()).toEqual(["done", "inProgress", "inProgress", "open", "waiting"]);
    expect(showAllTopicsButton(back)).toBe(true);
    expect(showAllTopicsButton(await t("two"))).toBe(true); // two active topics: the panel is the only way to them now
    expect((await createDemoTopicsApi("unsupported").topicsThread())).toEqual({ supported: false });
  });

  it("a focus on a back-moment topic shows exactly its messages", async () => {
    const api = createDemoTopicsApi("back");
    const th = await api.topicsThread();
    const m = await api.topicsMembership();
    if (!isSupportedThread(th) || !isSupportedMembership(m)) throw new Error("unsupported");
    const quote = th.topics.find((x) => x.id === "t_quote")!;
    expect([...focusedMessageIds("t_quote", topicsTranscript("back"), m, quote)].sort()).toEqual(["m_a2", "m_r2", "m_u2"]);
    expect(extrasByMessage(th, m).get("m_a3")?.[0]).toMatchObject({ kind: "suggestion", topicId: "t_quote" });
  });

  it("a move changes the membership and Undo puts it back; a stale or unknown token is refused with the box's sentence", async () => {
    const api = createDemoTopicsApi("back");
    const moved = await api.topicsMove({ sessionId: "s", messageId: "m_u3", toTopicId: "t_quote" });
    if (!moved.ok) throw new Error("move refused");
    const after = await api.topicsMembership();
    expect(isSupportedMembership(after) && after.messages.m_u3).toBe("t_quote");
    expect(await api.topicsUndoMove({ undoToken: moved.undoToken })).toEqual({ ok: true });
    const undone = await api.topicsMembership();
    expect(isSupportedMembership(undone) && undone.messages.m_u3).toBeUndefined();
    expect(await api.topicsUndoMove({ undoToken: moved.undoToken })).toEqual({ ok: false, error: "This move can't be undone any more" });
    expect(await api.topicsMove({ sessionId: "s", messageId: "m_u3", toTopicId: "nope" })).toEqual({ ok: false, error: "That topic isn't in this chat any more" });
  });
});
