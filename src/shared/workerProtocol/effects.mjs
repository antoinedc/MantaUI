// The effects every reducer emits the same way. `s` is the reducer's working copy of its state, `fx` its effect list.
export const log = (level, msg) => ({ log: { level, msg } });

export function setTimer(s, fx, name, ms) {
  if (!s.timers.includes(name)) s.timers.push(name);
  fx.push({ setTimer: { name, ms } });
}

export function clearTimer(s, fx, name) {
  if (!s.timers.includes(name)) return;
  s.timers = s.timers.filter((t) => t !== name);
  fx.push({ clearTimer: name });
}

/** One event through a machine: `on` has a handler per event kind. The input state is never touched. */
export function reduceWith(on, name, state, event) {
  const s = { ...state, timers: [...state.timers] };
  const fx = [];
  if (Object.hasOwn(on, event.kind)) on[event.kind](s, fx, event);
  else fx.push(log("warn", `${name}: unknown event kind ${event.kind}`));
  return { state: s, effects: fx };
}
