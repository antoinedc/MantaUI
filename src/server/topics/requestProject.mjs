// requestProject.mjs — the project a request counts as when it is used as evidence for where a topic belongs.
// A request's label is the project its message MENTIONS; the work it handed off ran in the project the work is FOR. When the request has handed-off jobs
// the jobs' project outweighs the label (a message about "a routine session in ethernal" that Dev fixed in mantaui is mantaui's), and the label is only
// the answer for a request with no usable job: not started, or its job's record already gone. One rule, used wherever the planner reads a request's project.

/**
 * @param {{ project?: string|null, childSessions?: string[] }} request
 * @param {{ projectOfChild: (sessionId: string) => string|null|undefined, usable: (slug: string|null|undefined) => boolean }} d
 *   `projectOfChild`: the project of the job that ran in that child session (null when there is no record); `usable`: a project work can be placed in
 *   (not a pseudo project, not a workspace root)
 * @returns {string[]} one entry per job that ran in a project, else the request's own label, else nothing
 */
export function requestProjects(request, { projectOfChild, usable }) {
  const fromJobs = [];
  for (const sid of request?.childSessions ?? []) {
    const p = projectOfChild(sid);
    if (usable(p)) fromJobs.push(p);
  }
  if (fromJobs.length) return fromJobs;
  return usable(request?.project) ? [request.project] : [];
}
