// Test helper: the answer a real tmux gives to the one-process listing `listProjects` sends
// (`list-sessions … ; display-message -p <sep> ; list-windows -a …`): the sessions' lines, the separator line, then the
// windows' lines. Returns null for any other invocation, so a fake transport can fall through to its own handling.
export function answerListing(args, { sessions = "", windows = "" } = {}) {
  if (args[0] !== "list-sessions" || !args.includes("list-windows")) return null;
  const sep = args[args.indexOf("display-message") + 2];
  return { stdout: `${sessions}${sep}\n${windows}`, stderr: "" };
}
