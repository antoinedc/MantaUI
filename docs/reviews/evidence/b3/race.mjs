const N = Number(process.argv[2]); const mode = process.argv[3];
let stop; const stopping = new Promise(r => stop = r);
async function* src(){ for (let i=0;i<N;i++) yield {type:"x", i}; }
const it = src()[Symbol.asyncIterator]();
global.gc(); const h0 = process.memoryUsage().heapUsed;
let n=0;
while (true) {
  const next = mode === "race" ? await Promise.race([it.next(), stopping]) : await it.next();
  if (next.done) break; n++;
}
global.gc(); const h1 = process.memoryUsage().heapUsed;
console.log(mode, N, "events, retained MB:", ((h1-h0)/1048576).toFixed(1), "bytes/event:", ((h1-h0)/N).toFixed(0));
stop;
