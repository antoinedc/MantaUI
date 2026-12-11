// The first-use page of a project chat (consolidated work, phase 3; mockup-r4 moment 1, `.first`): shown instead of the Welcome line while
// the project chat is empty. Copy only — no control. The words are the mockup's, verbatim.

export function FirstUse({ projectName }: { projectName: string }) {
  return (
    <div data-testid="topics-first-use" className="text-center">
      <h2 className="mx-0 mb-1 mt-0 text-title font-semibold text-text">Tell Manta what you need in {projectName}</h2>
      <p className="mx-auto mb-0 mt-0 max-w-[46ch] text-body text-text-faint">
        Ask a question, or describe a piece of work. Work, plans and brainstorms become topics you can follow above the box; quick questions stay chat.
      </p>
    </div>
  );
}
