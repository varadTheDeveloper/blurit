// Node descriptors, route choice and the sending schedule. Browser-safe.
import { check, decode, encode, exact, networkName, randomBytes, sign, verified } from './core.js';
import { mixKey, seal, MAX_DELAY } from './cell.js';

export const LIFETIME = 2 * 3600_000;
const SKEW = 10 * 60_000;
const ONION = /^http:\/\/[a-z2-7]{56}\.onion$/;
const HTTPS = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;
const SPECIAL = /(?:^|\.)(?:localhost|local|internal|invalid|test|example|onion|arpa|home|lan|alt)$/;
const LOCAL = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;

export function addressType(url, local = false) {
  check(typeof url === 'string' && url.length <= 261, 'Invalid node address');
  if (ONION.test(url)) return 'onion';
  if (local && LOCAL.test(url)) return 'local';
  const host = HTTPS.exec(url)?.[1];
  check(host && host.length <= 253 && !SPECIAL.test(host) && new URL(url).origin === url,
    'Invalid node address');
  return 'https';
}

// Addresses that probably share an owner. Grouping too much only costs choice.
export function site(url) {
  const { hostname, host, protocol } = new URL(url);
  if (protocol === 'http:') return host;
  return hostname.split('.').slice(-2).join('.');
}

const fields = d => [d.net, d.id, d.url, d.family, d.issued, d.expires, d.mix];

export function createDescriptor(secret, d) {
  const doc = { v: 5, ...d };
  return { ...doc, sig: sign(secret, 'blurit/5/node', ...fields(doc)) };
}

export function verifyDescriptor(d, { net, now, local = false }) {
  exact(d, ['v', 'net', 'id', 'url', 'family', 'issued', 'expires', 'mix', 'sig']);
  check(d.v === 5 && d.net === net, 'Wrong network');
  decode(d.id, 32);
  addressType(d.url, local);
  networkName(d.family);
  mixKey(d.mix);
  check(Number.isSafeInteger(d.issued) && Number.isSafeInteger(d.expires), 'Invalid dates');
  check(d.issued <= now + SKEW && d.expires > now && d.expires - d.issued <= LIFETIME,
    'Expired descriptor');
  check(verified(d.id, d.sig, 'blurit/5/node', ...fields(d)), 'Invalid descriptor signature');
  return d;
}

export const related = (a, b) => a.id === b.id || a.family === b.family || site(a.url) === site(b.url);

// Uniform in [0, 1) from the system generator.
export function random() {
  const b = randomBytes(6);
  let n = 0;
  for (const x of b) n = n * 256 + x;
  return n / 2 ** 48;
}
export const pickOne = (list, rnd = random) => list[Math.floor(rnd() * list.length)];
export const exponential = (mean, rnd = random) => -mean * Math.log(1 - rnd());

export function operators(nodes) {
  const groups = [];
  for (const node of nodes) {
    const hits = groups.filter(g => g.some(n => related(n, node)));
    const merged = [node, ...hits.flat()];
    for (const g of hits) groups.splice(groups.indexOf(g), 1);
    groups.push(merged);
  }
  return groups.length;
}

// Different operators first. Only when there are too few does a route also use
// more nodes of the same operator. That never hides anything from that operator,
// and the page says so, but one hacked server then sees only its own part. Such
// nodes always stand next to each other: one owner at both ends with a stranger
// between them would be worse than a short route.
export function chooseRoute(nodes, { entry, length = 3, anchors = [], last, rnd = random }) {
  const start = nodes.find(n => n.id === entry);
  check(start, 'Entry node is unavailable');
  const route = [start];
  const open = () => nodes.filter(n => !route.some(r => related(r, n)));
  const trusted = open().filter(n => anchors.includes(n.id));
  // An entry that lies about the network can fill the list with its own nodes.
  // One pinned node from elsewhere is enough to break that.
  const target = last ? length - 1 : length;
  if (trusted.length && target > 1) route.push(pickOne(trusted, rnd));
  while (route.length < target && open().length) route.push(pickOne(open(), rnd));
  const middle = route.slice(1);
  for (let i = middle.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [middle[i], middle[j]] = [middle[j], middle[i]];
  }
  const result = [start, ...middle];
  const spare = nodes.filter(n => !result.some(r => r.id === n.id));
  while (result.length < target && spare.length) {
    const [node] = spare.splice(Math.floor(rnd() * spare.length), 1);
    const kin = result.flatMap((r, i) => related(r, node) ? [i] : []);
    // Skip a node that would tie two separate operators together.
    if (kin.length && kin.at(-1) - kin[0] === kin.length - 1 &&
        operators(kin.map(i => result[i])) === 1) result.splice(kin.at(-1) + 1, 0, node);
  }
  if (last && (result.length > 1 || last !== entry)) {
    const end = nodes.find(n => n.id === last);
    check(end, 'Destination is unavailable');
    result.push(end);
  }
  return result;
}

export const withDelays = (route, mean, rnd = random) => route.map(n => ({
  id: n.id, pub: n.mix, delay: Math.min(exponential(mean, rnd), MAX_DELAY)
}));

// Sends cells on a random clock that never reacts to the user. A real message
// takes the place of the next dummy, so posting does not change the traffic.
export function createSender({ route, send, mean = 10_000, hopMean = 15_000, rnd = random, cover = () => null,
  onSent = () => {}, onError = () => {} }) {
  const queue = [];
  let timer;
  let running = false;

  async function fire() {
    const item = queue.shift() ?? null;
    try {
      const hops = withDelays(route(item), hopMean, rnd);
      await send(seal(hops, item ? item.payload : cover(hops)));
      if (item) { item.done = true; onSent(item); }
    } catch (error) {
      if (item) {
        if (++item.tries < 5) queue.unshift(item);
        else onError(item, error);
      }
    }
  }
  function schedule() {
    if (!running) return;
    timer = setTimeout(() => { void fire(); schedule(); }, Math.min(exponential(mean, rnd), mean * 6));
    timer.unref?.();
  }
  return {
    start() { if (!running) { running = true; schedule(); } },
    stop() { running = false; clearTimeout(timer); },
    push(payload, extra = {}) {
      const item = { payload, tries: 0, ...extra };
      queue.push(item);
      return item;
    },
    get waiting() { return queue.length; }
  };
}
export { encode };
