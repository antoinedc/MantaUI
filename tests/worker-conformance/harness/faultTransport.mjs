// Both adapters inject the clock. A cut invalidates even already scheduled packets.
export function faultTransport({ seed, schedule, onCut }) {
  const counts = { drop: 0, duplicate: 0, delay: 0, reorder: 0, cut: 0 }
  const rules = [], generations = new Map(), held = new Map()
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  function fault(rule) {
    if (!Object.hasOwn(counts, rule.action)) throw Error(`unknown fault ${rule.action}`)
    rules.push({ count: 1, probability: 1, ...rule })
  }
  function cut(workerId) {
    generations.set(workerId, (generations.get(workerId) ?? 0) + 1)
    for (const dir of ['W2C', 'C2W']) held.delete(`${workerId}/${dir}`)
    onCut(workerId)
  }
  function send(workerId, dir, type, deliver) {
    const generation = generations.get(workerId)
    const key = `${workerId}/${dir}`
    const rule = rules.find(r => r.count > 0 && (!r.workerId || r.workerId === workerId) &&
      (!r.type || r.type === type) && (!r.dir || r.dir === dir) && random() < r.probability)
    if (rule) {
      rule.count--
      counts[rule.action]++
    }
    const enqueue = (ms = 0) => schedule(ms, () => {
      if (generation === generations.get(workerId)) return deliver()
    })
    if (rule?.action === 'cut') return cut(workerId)
    if (rule?.action === 'drop') return
    const previous = held.get(key)
    held.delete(key)
    if (rule?.action === 'reorder') held.set(key, enqueue)
    else {
      enqueue(rule?.action === 'delay' ? rule.ms ?? 1 + Math.floor(random() * 100) : 0)
      if (rule?.action === 'duplicate') enqueue()
    }
    previous?.()
  }
  return { fault, cut, send, counts, random }
}
