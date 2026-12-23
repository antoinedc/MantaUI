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
