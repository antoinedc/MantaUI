// The facts check of the context text (spec §2.8, §5.2): a model's reply may only state a task number, date, time or number that is in the sources
// it was given. The check is mechanical and strict on the output side: it finds every such token in the reply and looks each one up in what the
// model saw. A token it can't find rejects the whole reply (the engine asks once more, then falls back to the agent's own words).
//
// Tokens, longest form first so a part is never checked twice:
//   #N                    a task number: the sources must contain `#N`
//   2026-12-17            an ISO date: the sources must contain it (a timestamp that starts with it counts)
//   17 Dec / Dec 17       a written date: the sources must hold the same month and day, in either form
//   14:02 / 14:02:09      a time: the sources must contain it ("9:25 PM", "21:25", "21 h 25" and "21h25" are one time)
//   anything else digits  a number: its digits must be a number (or part of one) in the sources
// The source side is lenient about form (every digit run in the sources counts as a number) because the reply is the thing being checked.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_NAMES = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const monthIndex = (name) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

const REF = /#(\d+)/g;
const ISO = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
const DAY_MONTH = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_NAMES}(?![a-z])`, "gi");
const MONTH_DAY = new RegExp(`(?<![a-z])${MONTH_NAMES}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)`, "gi");
// hours, then `:mm[:ss]` or `h mm`, then maybe AM / PM
const TIME = /(?<!\d|\d:)(\d{1,2})(?::(\d{2})(?::(\d{2}))?|\s?h\s?(\d{2}))(?!\d|:\d)(?:\s?([ap])\.?m(?![a-z])\.?)?/gi;
const NUMBER = /\d+(?:[.,]\d+)*/g;
const DIGITS = /\d+/g;

// a comma before one or two digits is a decimal point ("4,2 s"); any other groups thousands
const normNumber = (s) => s.replace(/,(\d{1,2})(?!\d)/g, ".$1").replace(/,/g, "").replace(/^0+(?=\d)/, "");
/** A TIME match on the 24-hour clock. */
function normTime([, h, m, s, hm, half]) {
  const hour = half ? (Number(h) % 12) + (half.toLowerCase() === "p" ? 12 : 0) : Number(h);
  return `${hour}:${m ?? hm}${s ? `:${s}` : ""}`;
}

/** What the sources state: the sets a reply is looked up in. */
export function factsOfSources(text) {
  const s = String(text ?? "");
  const refs = new Set(), isos = new Set(), times = new Set(), numbers = new Set(), monthDays = new Set();
  const halfDayTimes = new Set(); // "9:25 PM" as written without the PM: only a reply that says neither AM nor PM may match it
  for (const m of s.matchAll(REF)) refs.add(`#${normNumber(m[1])}`);
  for (const m of s.matchAll(ISO)) { isos.add(m[0]); monthDays.add(`${Number(m[2])}-${Number(m[3])}`); }
  for (const m of s.matchAll(DAY_MONTH)) monthDays.add(`${monthIndex(m[2])}-${Number(m[1])}`);
  for (const m of s.matchAll(MONTH_DAY)) monthDays.add(`${monthIndex(m[1])}-${Number(m[2])}`);
  for (const m of s.matchAll(TIME)) {
    times.add(normTime(m));
    if (m[3]) times.add(normTime([...m.slice(0, 3), undefined, undefined, m[5]]));
    if (m[5]) halfDayTimes.add(`${Number(m[1])}:${m[2] ?? m[4]}`);
  }
  for (const m of s.matchAll(NUMBER)) numbers.add(normNumber(m[0]));
  for (const m of s.matchAll(DIGITS)) numbers.add(normNumber(m[0]));
  return { refs, isos, times, halfDayTimes, numbers, monthDays };
}

/** Replace what `re` matched with a space (so the parts of a composite token aren't read again), handing each match to `visit`. */
function take(text, re, visit) {
  return text.replace(re, (...m) => { visit(m); return " "; });
}

/**
 * Every task number, date, time and number the text states, and which of them the sources don't.
 * @returns {string[]} the tokens that are not in the sources, as written in the reply (empty: the reply is supported)
 */
export function unsupportedFacts(replyText, sourceText) {
  const src = factsOfSources(sourceText);
  const bad = [];
  let rest = String(replyText ?? "");
  rest = take(rest, REF, (m) => { if (!src.refs.has(`#${normNumber(m[1])}`)) bad.push(m[0]); });
  rest = take(rest, ISO, (m) => { if (!src.isos.has(m[0])) bad.push(m[0]); });
  const monthDay = (month, day, written) => { if (!src.monthDays.has(`${month}-${Number(day)}`)) bad.push(written); };
  rest = take(rest, DAY_MONTH, (m) => monthDay(monthIndex(m[2]), m[1], m[0]));
  rest = take(rest, MONTH_DAY, (m) => monthDay(monthIndex(m[1]), m[2], m[0]));
  rest = take(rest, TIME, (m) => {
    const time = normTime(m);
    if (!src.times.has(time) && !(!m[5] && src.halfDayTimes.has(time))) bad.push(m[0]);
  });
  for (const m of rest.matchAll(NUMBER)) if (!src.numbers.has(normNumber(m[0]))) bad.push(m[0]);
  return bad;
}

/** What kind of fact a refused token is, for a log that must not hold the words. */
export function kindOfFact(token) {
  if (token.startsWith("#")) return "task";
  if (token.match(TIME)) return "time";
  return /[a-z]|\d{4}-\d{2}-\d{2}/i.test(token) ? "date" : "number";
}
