// How a queued background task is worded wherever it is listed (delegate_list, delegate:list rows, Fleet). One place, so they can't disagree.

/** 1 → "1st", 2 → "2nd", 3 → "3rd", 4 → "4th", 11 → "11th", 21 → "21st". */
export function ordinal(n) {
  const k = Math.abs(Math.trunc(Number(n)));
  const tens = k % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[k % 10] ?? "th");
  return `${k}${suffix}`;
}

/** The one line a queued task shows: its place in line, or what else it waits for. */
export function waitingWords({ position = null, waitReason = null } = {}) {
  if (waitReason === "budget") return "Waiting for the background budget";
  if (waitReason === "disk") return "Waiting for disk space";
  return Number.isInteger(position) && position > 0 ? `Waiting for a slot · ${ordinal(position)} in line` : "Waiting for a slot";
}
