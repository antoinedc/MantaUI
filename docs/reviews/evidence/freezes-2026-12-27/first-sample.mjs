const {default:o}=await import("./profiles.mjs");
const cl=x=>{const s=x.first.join(" < ");if(/^(retryStrandedEnds|settleHandlerEnds)/.test(s))return "A tracker pass";if(/sourceMessageOfChild/.test(s))return "B launch look-up";if(/^(rows|jobsOfChild) .*< report /.test(s))return "C report look-up";return "other"};
const h=(new Date(o.at(-1).log)-new Date(o[0].log))/36e5,c={};for(const x of o){const e=c[cl(x)]??={n:0,b:0,S:0};e.n++;e.b+=x.blocked/1e3;e.S+=x.S/1e3}
console.log("hours",h.toFixed(1),"n",o.length);for(const[k,v]of Object.entries(c))console.log(k,v.n,(v.n/o.length*100).toFixed(0)+"%",(v.n/h).toFixed(1)+"/h frozen",(v.b/h).toFixed(1)+"s/h start",(v.S/h).toFixed(1)+"s/h");
