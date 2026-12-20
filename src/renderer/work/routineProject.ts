// Which project a routine run belongs to, as the pages that open it need it (its transcript is in that project's Sessions, the chat its report went to is that project's conversation). The box records the
// project's slug on a run that is a task of its chat (`projectSlug`); a run without one (a headless run, one an older box started) carries only the project's NAME (a denormalised label), so the slug is found
// in the box's list of projects. Throws the sentence that says why not.

type RunProject = { projectSlug?: string | null; projectName?: string | null };

/** Is there a project to open it in? (A slug, or a name to look for.) */
export const hasProject = (run: RunProject, routine: { projectName: string | null }): boolean => Boolean(run.projectSlug || run.projectName || routine.projectName);

/** The slug of the project of this run: the box's own, else the one called by the run's or the routine's name. */
export async function projectSlugOf(run: RunProject, routine: { projectName: string | null }): Promise<string> {
  if (run.projectSlug) return run.projectSlug;
  const name = run.projectName ?? routine.projectName;
  if (!name) throw new Error("This schedule isn’t in a project.");
  const home = await window.api.workHome();
  const found = home.projects.find((p) => p.name === name) ?? home.projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`The box doesn’t list a project called ${name}.`);
  return found.slug;
}
