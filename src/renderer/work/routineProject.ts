// Which project a routine run belongs to, as the pages that open it need it (its transcript is in that project's Sessions, the chat its report went to is that project's conversation). The box's
// run record carries the project's NAME (a denormalised label), so the slug is found in the box's list of projects. Throws the sentence that says why not.

/** The slug of the project called `name`. */
export async function projectSlugOf(name: string | null | undefined): Promise<string> {
  if (!name) throw new Error("This schedule isn’t in a project.");
  const home = await window.api.workHome();
  const found = home.projects.find((p) => p.name === name) ?? home.projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`The box doesn’t list a project called ${name}.`);
  return found.slug;
}
