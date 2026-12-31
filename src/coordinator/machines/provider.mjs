// Where task machines come from. Shared code (`machines.mjs`, `images.mjs`) knows a machine by its name, its id, a state and a
// size; everything else is the provider's. A provider is one object of plain functions, and nothing in it is optional.
// `providerContract.mjs` is the test every provider passes.
//
//   machineName(kind, ulid) → name            a new machine's name; `kind` is "task" or "build". It is saved before the machine is made.
//   imageName(projectId, key, id) → name      a new image's name, saved before it is built.
//   checkLogin(login)                         throws when `login` ({ token }) can't be used.
//   refusal(error) → "refused" | "full" | "busy" | null    why the account said no to a call that threw `error`: it doesn't take this
//       key; it is at its limit; "busy": it has no room just now (a user's own server), which pauses nothing and frees no machine; null is
//       anything else, and what isn't known.
//   sizes({ cpu, memoryGiB }) → { cpu, memoryGiB, storageGiB }     what a machine asked for that much really has.
//   room({ id, image }?) → { more, why, machine }    how many more may run now (from `image`, where that matters), and why when none;
//       `machine` is the one `id` names, or null.
//
//   buildImage({ name, image, size, limitMs, project: { id, repoDir, ref }, files, made }) → the image's id
//       on a machine of its own called `name`, from `files` (name → bytes) and the project's `ref`. `made(id)` is called with that
//       machine's id as soon as it is known; the caller removes it afterwards, also after a failure.
//   images() → [{ id, name, ours }]           every image there is.
//   dropImage({ id, slug })                   of one that isn't ours does nothing and is logged.
//
//   make({ name, image, size, limitMs, tag, login, made }) → { id, kind }
//       a running task machine from the image `image` that may run `limitMs`, `login` added outside it. `made(id)` is called as soon
//       as the id is known; a throw from it ends `make`. `kind` is the kind of worker the machine runs.
//   start(id, { url, code, workerId }, { timeoutMs })              the worker starts and joins with that enrol code.
//   rest(id, { forMs, ageMs, expiring, unsure })
//       the machine stops and keeps its disk for `forMs`. `expiring()` is called once it will go by itself; `unsure(error)` when
//       it may start again. Already resting is success.
//   wake(id, { limitMs, ageMs, tag, login, ready })                limits, then the login, then `ready()`, then the start.
//   canFetch() → boolean                     can what an ended task left be fetched from a paused machine?
//   fetchWork(id, { files, input, limitMs, forMs, ageMs, signal, receive, during })     only when `canFetch()`: the paused machine is started
//       for at most `limitMs`, booted afresh so that nothing of its task runs, with its worker off and no model login; `files` (name → bytes) are put on it and `rescueSave.mjs` of them is run as the
//       worker's user with `input`; `receive(report, stream)` gets what it said and the bundle, or null. → what `receive` gave. It is
//       not paused again here (`rest`, the caller's), and `forMs` stays the time after which it goes by itself. `during(name)` is told each step as it begins.
//   extend(id, { limitMs })                   the running machine may now run `limitMs`, counted from the start of this run.
//   login(id, login)                          the running machine's login is replaced.
//   remove(idOrName)                          of a missing one is fine; of one that isn't ours does nothing and is logged.
//   get(idOrName) → { id, name, state, cpu, memoryGiB, storageGiB } | null        `state` is "running" or "paused".
//   list() → those, only ours.
//
// What shared code may rely on, and no more:
//   - `make` never touches a machine it didn't make; after a cut the caller removes by name, then makes again.
//   - `remove` of a missing machine is fine, and of one that isn't ours does nothing and is logged; `get` of a missing one is null;
//     `list` gives only ours.
//   - a machine stops and disappears by itself when Manta is down.
//   - errors carry no login, enrol code or key.
export {};
