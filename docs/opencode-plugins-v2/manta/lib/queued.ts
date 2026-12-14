// What a model is told when the box was full and its launch was queued instead of refused (the box starts it by itself).
export function queuedText(position: unknown, jobId: unknown): string {
  return (
    `Queued: all background slots are busy. It is number ${Number(position) || 1} in line and starts by itself when a slot frees; ` +
    "its result comes back to this chat like any task. Do not schedule a retry and do not hand it off again. " +
    `To cancel it, stop it like a running task. (job ${jobId})`
  );
}
