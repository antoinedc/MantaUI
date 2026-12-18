// A fake tmux transport (for `_setRun` / `collectPanes(runFn)`) that behaves like the real tmux on a `a ; b ; c` chain:
// one call = one process = one spawn. It runs the commands in order, joins their stdout, and stops at the first one that
// throws (the real tmux exits 1 there and the rest never run), so a test sees the same abort a real batch has.
// `display-message -p TEXT` prints TEXT and a newline (the separator the callers put between two outputs).
//
// `handler(cmd, args)` answers ONE command (no `;`), the way a plain per-command fake does. `spawns` records the args of
// every transport call, so a test can count forks.
export function chainFake(handler) {
  const spawns = [];
  const transport = async (cmd, args) => {
    spawns.push(args);
    const commands = [[]];
    for (const a of args) {
      if (a === ";") commands.push([]);
      else commands[commands.length - 1].push(a);
    }
    let stdout = "";
    for (const c of commands) {
      if (c[0] === "display-message" && c.includes("-p")) {
        stdout += `${c[c.indexOf("-p") + 1]}\n`;
        continue;
      }
      const r = await handler(cmd, c);
      stdout += r?.stdout ?? "";
    }
    return { stdout, stderr: "" };
  };
  transport.spawns = spawns;
  return transport;
}
