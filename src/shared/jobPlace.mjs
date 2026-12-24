// Where a task's record says it runs.

/** The task runs on a machine (`deps.remote`, or the local worker): this field alone decides. Only its result (`remoteResult`) ends it. */
export const onMachine = (job) => job?.place?.on === "machine";
/** On a machine that is another computer. A local worker's task (`place.local`) is the daemon's to settle, but runs in a folder and a session of this server. */
export const offBox = (job) => onMachine(job) && !job.place.local;
