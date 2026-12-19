// A larger network with hostile nodes, on this computer. Hostile nodes drop
// every packet, invent posts, hide real ones and list only each other.
// Delays are shortened. Run: node stress.js [nodes] [hostile percent]
import http from 'node:http';
import { createPost, randomBytes } from './core.js';
import { seal } from './cell.js';
import { chooseRoute, withDelays } from './route.js';
import { createNode } from './node.js';
import { createRequest } from './net.js';
import { openStore } from './store.js';

const size = Number(process.argv[2] ?? 60);
const share = Number(process.argv[3] ?? 30) / 100;
const POSTS = 40;
const net = 'stress';
const bits = 1;
const times = { cover: 8000, slack: 8000, hop: 50, release: 300, sync: 700, discover: 15_000, refresh: 600_000, sweep: 60_000 };
const limits = { onionRate: 5000, onionBurst: 5000 };
const start = Date.now();
const say = text => console.log(`${((Date.now() - start) / 1000).toFixed(1).padStart(6)}s  ${text}`);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, what, limit = 120_000) {
  const end = Date.now() + limit;
  while (!fn()) { if (Date.now() > end) throw new Error('Timed out: ' + what); await wait(50); }
}

const all = [];
let dropped = 0;
async function launch(hostile, extra) {
  const entry = { hostile, saved: [] };
  const forged = { ...(await createPost({ net, bits, text: 'forged' })).record, text: 'fake' };
  const server = http.createServer((req, res) => {
    if (hostile && req.method === 'POST' && req.url === '/v5/cell') {
      dropped++;
      req.resume();
      return res.writeHead(204).end();
    }
    if (hostile && req.url.startsWith('/v5/log')) return res.end(JSON.stringify({
      v: 5, epoch: 'a'.repeat(24), next: 1, more: false, floor: 1, items: [forged] }));
    if (hostile && req.method === 'GET' && req.url === '/v5/nodes') return res.end(JSON.stringify({
      v: 5, entry: entry.node.descriptor(), nodes: all.filter(n => n.hostile).map(n => n.node.descriptor()) }));
    return entry.node.handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  entry.url = 'http://127.0.0.1:' + server.address().port;
  entry.store = openStore({ bits });
  entry.node = createNode({
    net, bits, secret: randomBytes(32), store: entry.store, url: entry.url, local: true, times, limits,
    request: createRequest({ local: true }), remember: list => { entry.saved = list; }, ...extra
  });
  entry.texts = () => entry.store.log(0, Date.now(), 5000).items.map(r => r.text);
  entry.stop = () => { entry.stopped = true; entry.node.stop(); server.closeAllConnections(); server.close(); };
  return entry;
}

const bad = Math.round(size * share);
const seeds = [];
for (let i = 0; i < size; i++) {
  // The second of three seeds is hostile.
  const hostile = i === 1 ? bad > 0 : i > 2 && i < 2 + bad;
  // Three honest nodes send test packets quickly, to compress hours into minutes.
  const trained = !hostile && all.filter(n => n.trained).length < 3;
  const entry = await launch(hostile, { seeds: [...seeds], ...(trained ? { times: { ...times, cover: 250 } } : {}) });
  entry.trained = trained;
  if (i < 3) seeds.push(entry.url);
  all.push(entry);
}
const honest = all.filter(n => !n.hostile);
say(`${size} nodes started, ${size - honest.length} hostile, including one of the 3 seeds`);
await Promise.all(all.map(n => n.node.start()));
const ids = new Set(honest.map(n => n.node.id));
const knows = n => n.node.nodes().filter(d => ids.has(d.id)).length;
await until(() => honest.every(n => knows(n) >= (honest.length - 1) * 0.9), 'honest nodes find each other');
say(`every honest node knows at least 90% of the other honest nodes`);

const trained = honest.filter(n => n.trained);
const hostileIds = new Set(all.filter(n => n.hostile).map(n => n.node.id));
const exposed = n => n.node.usable().filter(d => hostileIds.has(d.id)).length;
const spared = n => n.node.usable().filter(d => ids.has(d.id)).length;
const report = () => trained.map(n => `${exposed(n)} hostile and ${spared(n)} honest`).join(', ');
say(`three trained nodes offer visitors: ${report()}`);
await until(() => trained.every(n => exposed(n) <= 1), 'hostile nodes are recognised', 400_000);
say(`after testing their peers they offer: ${report()}`);

const posts = [];
const untrained = honest.filter(n => !n.trained);
for (let i = 0; i < 2 * POSTS; i++) {
  const group = i < POSTS ? untrained : trained;
  posts.push({ ...(await createPost({ net, bits, text: 'post ' + i })), group, entry: group[i % group.length] });
}
const arrived = post => honest.some(n => !n.stopped && n.texts().includes(post.record.text));
for (let attempt = 1; attempt <= 4; attempt++) {
  const left = posts.filter(p => !arrived(p));
  for (const { record, entry } of left) {
    const { nodes } = await (await fetch(entry.url + '/v5/nodes')).json();
    const route = chooseRoute(nodes, { entry: entry.node.id });
    await fetch(entry.url + '/v5/cell', { method: 'POST', body: seal(withDelays(route, times.hop), record) });
  }
  // A dropped packet leaves no trace, so this deadline is what defines a loss.
  await wait(4000);
  const count = group => posts.filter(p => p.group === group && arrived(p)).length;
  say(`after ${attempt} ${attempt === 1 ? 'try' : 'tries'}: ${count(untrained)} of ${POSTS} through untrained nodes, ${count(trained)} of ${POSTS} through trained nodes`);
}
const live = posts.filter(arrived).map(p => p.record.text);
const complete = n => { const have = new Set(n.texts()); return live.every(t => have.has(t)); };
await until(() => honest.every(complete), 'every honest node has every post');
say(`all ${honest.length} honest nodes hold every published post`);
if (honest.some(n => n.texts().includes('fake'))) throw new Error('A forged post was accepted');
say(`no forged post was accepted. hostile nodes dropped ${dropped} packets`);

const doomed = [all[0], all[2], ...honest.slice(2, 2 + Math.round(honest.length * 0.4))];
for (const n of new Set(doomed)) n.stop();
const left = honest.filter(n => !n.stopped);
if (!left.every(complete)) throw new Error('A surviving node lost posts');
say(`switched off ${honest.length - left.length} honest nodes, including both honest seeds. the other ${left.length} still have everything`);
const old = left[0];
old.stop();
const again = await launch(false, { seeds, known: old.saved });
await again.node.start();
await until(() => complete(again), 'a restarted empty node recovers');
say('a restarted, empty node whose honest seeds are gone recovered every post');
for (const n of [...all, again]) if (!n.stopped) n.stop();
const ok = live.length >= 2 * POSTS * 0.9;
say(ok ? 'PASS' : `FAIL: only ${live.length} of ${2 * POSTS} posts were published`);
process.exit(ok ? 0 : 1);
