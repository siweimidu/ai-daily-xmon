const bases = { A: "https://ai-xmon-0.352388732.workers.dev", B: "https://ai-xmon-b-0.aixmon-b352.workers.dev" };
async function j(u) { try { const r = await fetch(u); return await r.json(); } catch (e) { return { err: e.message }; } }
for (const [k, b] of Object.entries(bases)) {
  for (const q of ["/api/live?f=all&limit=200", "/api/live?official=1&limit=200"]) {
    const d = await j(b + q);
    if (d.err) { console.log(k, q, "ERR", d.err); continue; }
    const items = d.items || [];
    const ages = items.map((i) => d.now - i.created_at).sort((a, b) => a - b);
    console.log(`${k} ${q.includes('official') ? 'official' : 'all'} count=${d.count} newestMin=${ages[0] != null ? (ages[0] / 60).toFixed(1) : '-'} medianMin=${ages.length ? (ages[Math.floor(ages.length / 2)] / 60).toFixed(1) : '-'}`);
  }
}
const h = await (await fetch(bases.B + "/live?embed=1")).text();
const cards = (h.match(/<article class="card/g) || []).length;
const fresh = (h.match(/class="tm fresh"/g) || []).length;
console.log(`B /live cards=${cards} fresh(<=5min)=${fresh}`);
