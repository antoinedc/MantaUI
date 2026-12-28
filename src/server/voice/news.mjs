// News during a call (spec 2026-12-27-voice-mode-v1.md §7): a notification about to go out is said instead, once, at the next quiet moment.
// `offer` resolves true only when all of it was said and played; on anything else the notification goes out. News is only said: it never
// starts a request and never enters what the chooser is told.
import { SAY_MAX, withoutPrivate } from "./lookup.mjs";

export const NEWS_MS = 30_000; // from the offer, translation included

/** A title the box made up when it had none (`madeUp`), or had no project to name: nothing to say. */
const isDefaultTitle = (title, name, madeUp) => madeUp || (!name && title === "Manta needs you");

const carries = (text, name) => new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(text);

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * What may be said of `text` (it goes to the voice service's and the translator's maker): no secrets, addresses or numbers. Cleaned before
 * the markdown is stripped, so a secret is recognised as written, and after, so stripping can't join up a number.
 * `removed`: something was taken out, so the notification is still wanted.
 */
async function cleaned(redactor, text) {
  const raw = oneLine(text);
  const first = await withoutPrivate(redactor, raw);
  const bare = (s) => oneLine(s.replace(/[*_`#]+/g, ""));
  const second = first === null ? null : await withoutPrivate(redactor, bare(first));
  if (second === null) throw new Error("secrets can't be checked");
  return { text: second, removed: second !== bare(raw) };
}

/** The one sentence of a notification: "<Project>: <text>", the name not twice, the text alone when the project isn't known. */
async function sentenceOf(payload, { project, madeUpTitle, redactor, translate, t }) {
  const name = payload.project ? payload.projectName : (await project())?.name ?? null;
  const title = oneLine(payload.title).replaceAll(" · ", ", ");
  const content = [isDefaultTitle(title, name, madeUpTitle) ? "" : title, oneLine(payload.body)].filter(Boolean).join(": ");
  const safe = await cleaned(await redactor(), content);
  if (!safe.text) throw new Error("nothing to say");
  const said = translate ? await translate(safe.text, name ? [name] : []) : safe.text;
  const whole = oneLine(name && !carries(said, name) ? t.aboutProject(name, said) : said);
  if (whole.length <= SAY_MAX) return { text: whole, shortened: safe.removed };
  return { text: whole.slice(0, SAY_MAX + 1).replace(/\s+\S*$/, "").slice(0, SAY_MAX), shortened: true };
}

/**
 * The news of one call.
 * @param {object} deps
 * @param {() => boolean} deps.quiet  nobody speaking, nothing chosen, running, queued or playing
 * @param {(text: string, done: (heard: boolean) => void) => () => void} deps.read  says it now; returns how to take it back
 * @param {object} deps.t  text.mjs
 * @param {((text: string, names: string[]) => Promise<string>) | null} deps.translate
 * @param {() => Promise<{ redact(text: string): Promise<object> }>} deps.redactor
 */
export function createNews({ quiet, read, t, translate, redactor, clock, log }) {
  const waiting = []; // in the order offered

  function wake() {
    const item = waiting[0];
    if (!item?.text || item.stop || !quiet()) return;
    try {
      item.stop = read(item.text, (heard) => item.finish(heard));
    } catch (e) {
      log({ event: "news_failed", error: String(e?.name ?? "error") });
      item.finish(false);
    }
  }

  return {
    wake,
    /** @param {object} payload  push.mjs's  @param {{ signal: AbortSignal, project: () => Promise<{name: string}|null>, madeUpTitle?: boolean }} from */
    offer(payload, { signal, project, madeUpTitle }) {
      return new Promise((resolve) => {
        const item = { text: null, shortened: false, stop: null, finish: null };
        let done = false;
        item.finish = (heard) => {
          if (done) return;
          done = true;
          clock.clearTimeout(timer);
          waiting.splice(waiting.indexOf(item), 1);
          // taken back from the desk: it is not said after this
          if (!heard) item.stop?.();
          if (item.text) log({ event: "news", result: heard ? "heard" : "not_heard", said: item.text });
          resolve(heard && !item.shortened);
          wake();
        };
        const timer = clock.setTimeout(() => item.finish(false), NEWS_MS);
        waiting.push(item);
        signal.addEventListener("abort", () => item.finish(false), { once: true });
        sentenceOf(payload, { project, madeUpTitle, redactor, translate, t }).then(
          ({ text, shortened }) => {
            Object.assign(item, { text, shortened });
            wake();
          },
          (e) => {
            log({ event: "news_failed", error: String(e?.name ?? "error") });
            item.finish(false);
          },
        );
      });
    },
    /** He said stop, or the call ended: nothing more of what waits is said. */
    giveUp() {
      for (const item of [...waiting].reverse()) item.finish(false);
    },
  };
}
