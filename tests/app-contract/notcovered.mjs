// notcovered.mjs — WHY a surface has no case. inventory.mjs asks this for every surface without one; "UNEXPLAINED" fails the suite,
// so a channel, route or event added to an app later needs either a case or a rule here.

const RULES = [];
export const notCoveredReason = (surface) => {
  for (const [test, why] of RULES) if (test(surface)) return why;
  return null;
};
