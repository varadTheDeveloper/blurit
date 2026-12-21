import { BUCKET, TTL, clean, createPost, createRemoval, networkName, parseReceipt, pause, personal, verifyRecord } from '../core.js';
import { chooseRoute, createSender, operators, verifyDescriptor } from '../route.js';
import { MAX_HOPS } from '../cell.js';

const $ = id => document.getElementById(id);
const input = $('message');
const PAGE = 20;
const settings = JSON.parse(document.querySelector('meta[name=blurit]').content || 'null');
const base = settings?.entry ?? '';
const loopback = new URL(base || location.href).hostname === '127.0.0.1';
const records = new Map();
const receipts = new Map();
const reported = new Map();   // key -> waiting, sent or failed
const outgoing = new Map();
const cards = new Map();
let config;
let nodes = [];
let entry = null;
let cursor = { epoch: '', after: 0 };
let shown = [];
let offset = 0;
let loaded = false;
let working = false;
let synced = 0;
let drift = 0;
let warned = '';
let replying = '';
let notice = '';              // news for an author who is reading further down

async function get(path) {
  const response = await fetch(base + path, {
    credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
    signal: AbortSignal.timeout(45_000)
  });
  if (!response.ok) throw Error('Request failed');
  return response.json();
}

// Every visitor downloads the whole board. What you read or look for stays here.
async function pull() {
  for (let page = 0; page < 100; page++) {
    const doc = await get(`/v5/log?after=${cursor.after}&epoch=${cursor.epoch}`);
    if (!Array.isArray(doc.items) || !Number.isSafeInteger(doc.next)) throw Error('Invalid feed');
    let n = 0;
    for (const record of doc.items) {
      try {
        const item = verifyRecord(record, { net: config.net, now: Date.now(), bits: 0 });
        const old = records.get(item.key);
        if (!old || (item.gone && !old.gone) || (item.gone === old.gone && item.digest < old.digest))
          records.set(item.key, item);
        if (outgoing.has(item.key)) settle(item);
      } catch { /* This node sent something invalid. Skip it. */ }
      if (++n % 25 === 0) await pause();
    }
    const moved = doc.epoch !== cursor.epoch || doc.next > cursor.after;
    cursor = { epoch: doc.epoch, after: doc.next };
    if (!doc.more || !moved) break;
  }
  synced = Date.now();
}

async function loadNodes() {
  const doc = await get('/v5/nodes');
  const now = Date.now();
  const list = new Map();
  for (const d of doc.nodes.slice(0, 256)) {
    try {
      verifyDescriptor(d, { net: config.net, now, local: loopback });
      list.set(d.id, d);
    } catch { /* skip */ }
  }
  // Only a node on this computer may act as a first hop without an address.
  if (config.local && loopback && !list.has(doc.entry.id)) list.set(doc.entry.id, doc.entry);
  if (!list.has(doc.entry?.id)) throw Error('Invalid entry node');
  entry = doc.entry.id;
  nodes = [...list.values()];
  describe();
}

const own = () => Boolean(config.local && loopback);

function describe() {
  const others = own() ? nodes.filter(n => n.id !== entry) : nodes;
  const count = operators(others);
  const hops = Math.min(count, 3);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  // On your own computer only other people's nodes protect you, so say that the
  // numbers leave yours out.
  $('network-line').textContent = !own() ? `${plural(others.length, 'node')} · ${plural(count, 'separate operator')}`
    : others.length ? `your node + ${plural(others.length, 'other')} · ${plural(count, 'other operator')}` : 'your node · no others found yet';
  $('route').textContent = (own() ? 'You are using your own node. ' : '') + (
    count === 0 ? 'No other nodes found yet. Posts stay on this computer.'
      : hops === 1 ? 'One operator runs every stop, so it could connect your IP address to a post. Using several of its servers only helps if a single one is hacked. Open this page in Tor Browser to hide your address.'
        : hops === 2 ? 'Two operators share each route. One sees your address and the other sees your text. They could connect them by working together.'
          : 'Each post crosses at least three operators. Connecting you to a post would take cooperation between the first and the last, plus a guess based on timing.'
  ) + (overTor(others) ? ' The nodes talk to each other through Tor.' : '') + ' Operators are counted by domain and by what they declare, so one person with many domains can look like several.';
}

const overTor = list => list.length > 0 && list.every(n => new URL(n.url).hostname.endsWith('.onion'));
const sender = createSender({
  route: item => {
    const route = chooseRoute(nodes, {
      entry, length: own() ? MAX_HOPS : 3, anchors: settings?.anchors ?? config.anchors ?? [],
      last: item?.payload?.report ? entry : undefined
    });
    if (item) item.way = way(route);
    return route;
  },
  send: async cell => {
    const response = await fetch(base + '/v5/cell', {
      method: 'POST', body: cell, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      redirect: 'error', headers: { 'Content-Type': 'application/octet-stream' },
      signal: AbortSignal.timeout(45_000)
    });
    if (!response.ok) throw Error('Not accepted');
  },
  onSent: item => mark(item, 'sent'),
  onError: item => mark(item, 'failed')
});

// The way this very post takes, for its author. Your own node is not a stop
// that belongs to someone else, so it is not counted.
function way(route) {
  const stops = route.length - (own() ? 1 : 0);
  return stops ? `through ${stops} node${stops === 1 ? '' : 's'}${overTor(route.slice(1)) ? ', from node to node over Tor' : ''}` : 'now';
}

function mark(item, state) {
  if (item.report) { reported.set(item.report, state); return render(); }
  const out = item.key && outgoing.get(item.key);
  if (out) { out.state = state; out.at = Date.now(); out.way = item.way; }
  progress();
}

function dispatch(payload, key, label, tries = 1) {
  const before = cards.get(key);
  const gone = Object.hasOwn(payload, 'gone');
  // A resend continues the same card, so the clock never jumps back to zero.
  const out = before && before.gone === gone ? before : { gone, label, began: Date.now() };
  Object.assign(out, { payload, key, tries, state: 'waiting', at: Date.now() });
  outgoing.set(key, out);
  if (before !== out) { before?.box?.remove(); cards.set(key, out); }
  sender.push(payload, { key });
  progress();
}

function settle(item) {
  const out = outgoing.get(item.key);
  if (out.gone !== item.gone) return;
  outgoing.delete(item.key);
  out.state = 'done';
  out.ended = Date.now();
  if (item.gone) {
    receipts.delete(item.key);
    showReceipt('', false);
  }
  progress();
  refresh();
  // Someone reading further down cannot see the card, so tell them there.
  const seen = out.box.getBoundingClientRect();
  if (!out.gone && (seen.bottom < 0 || seen.top > innerHeight)) banner(notice = `✓ your ${out.noun} is live`);
}

// A dishonest or closed stop can drop a packet. Try other routes before asking the author.
// Each route starts at the same node, so retrying shows no one new your address.
const overdue = out => out.state === 'failed' || (out.state === 'sent' && Date.now() - out.at > 4 * 60_000);
function resend() {
  for (const [key, out] of outgoing)
    if (overdue(out) && out.tries < 4) dispatch(out.payload, key, out.label, out.tries + 1);
}

// What the author sees while waiting. The page cannot know how far a post has
// travelled, because nobody may know that. So this shows the true stage and the
// true time, and never a made-up percentage.
function wording(out) {
  if (out.state === 'lost') return ['we could not confirm it.', out.gone
    ? 'it may still get deleted. you can safely try again.' : 'it may still appear. trying again never posts it twice.'];
  if (out.state === 'done') return out.gone
    ? ['✓ deleted. you can close this page.', 'the other copies of the board follow within moments.']
    : [`✓ everyone can see your ${out.noun} now.`, out.re ? 'it is in its conversation below.' : 'it is in the list below.'];
  if (out.state === 'locking') return [ONLY, 'locking it. your computer is solving a small puzzle that keeps spam away.'];
  if (out.state === 'waiting') return [out.gone ? 'waiting to leave…' : ONLY,
    out.gone ? 'it leaves at a random moment, to help hide you. keep this page open.'
      : 'it leaves at a random moment, to help hide that you posted. keep this page open.'];
  return [out.gone ? 'deleting it everywhere…' : ONLY, out.tries > 1
    ? 'this is slower than usual, so we sent it again another way. keep this page open.'
    : `it is travelling ${out.way}. usually 1 to 2 minutes. you can keep reading. we will tell you here.`];
}
const ONLY = '⏳ only you can see this yet.';
const clock = ms => { const n = Math.max(0, Math.floor(ms / 1000)); return n < 60 ? `${n}s` : `${Math.floor(n / 60)}m ${n % 60}s`; };
const part = (tag, name, text = '') => { const e = document.createElement(tag); e.className = name; e.textContent = text; return e; };

function dismiss(out) {
  out.box?.remove();
  cards.delete(out.key);
}

async function keepReceipt(out) {
  showReceipt(out.key, false);
  try {
    await navigator.clipboard.writeText($('receipt').value);
    out.saved = true;
    out.shown = '';
    progress();
  } catch { showReceipt(out.key); $('receipt').focus(); $('receipt').select(); }
}

function card(out) {
  out.box = part('div', 'send');
  const track = part('div', 'send-track');
  const rail = part('span', 'send-rail');
  rail.append(part('span', 'send-block'));
  track.setAttribute('aria-hidden', 'true');
  track.append(part('span', '', 'you'), rail, part('span', '', out.gone ? 'all copies' : 'board'));
  const line = part('div', 'send-line');
  out.main = part('b', '');
  out.main.setAttribute('role', 'status');
  out.time = part('span', 'send-time');
  line.append(out.main, out.time);
  out.note = part('div', 'send-note');
  out.more = part('div', 'send-more');
  const text = part('div', out.gone ? 'send-text' : 'send-text item-text', out.gone ? 'deleting ' + out.label : out.text);
  text.dir = 'auto';
  if (out.gone) out.box.append(text, track, line, out.note, out.more);
  else out.box.append(line, text, track, out.note, out.more);
  // Progress appears where the author clicked, not somewhere they cannot see.
  $(out.gone ? 'deleting' : 'sending').prepend(out.box);
}

function progress() {
  for (const out of cards.values()) {
    if (!out.box) card(out);
    if (out.state !== 'done' && out.state !== 'lost' && overdue(out) && out.tries >= 4) out.state = 'lost';
    out.time.textContent = out.state === 'done' ? `took ${clock(out.ended - out.began)}` : clock(Date.now() - out.began);
    const shown = `${out.state} ${out.tries} ${Boolean(out.saved)}`;
    if (out.shown === shown) continue;      // leave the moving block alone
    out.shown = shown;
    out.box.dataset.state = out.state;
    [out.main.textContent, out.note.textContent] = wording(out);
    out.more.replaceChildren();
    if (!out.gone && out.state !== 'locking') {
      out.more.append(out.saved ? 'receipt copied. paste it somewhere private.'
        : 'want to delete this later, after closing the page? ', ...(out.saved ? [] : [button('save the receipt', () => keepReceipt(out))]));
    }
    if (out.state === 'lost') out.more.append(' ', button('try again', () => dispatch(out.payload, out.key, out.label)));
    if (out.state === 'done') out.more.append(' ', button('ok', () => dismiss(out)));
  }
}
setInterval(progress, 1000);

function visible() {
  const now = Date.now();
  for (const [key, item] of records) if (item.at + TTL <= now) records.delete(key);
  const posts = [...records.values()].filter(i => !i.gone);
  const parent = item => {
    const p = records.get(item.record.re);
    return p && !p.gone && !p.record.re ? p : null;
  };
  // One level of replies. A reply whose parent is gone stands alone.
  const threads = new Map();
  for (const item of posts) if (!parent(item)) threads.set(item.key, { item, replies: [], last: item.at });
  for (const item of posts) {
    const thread = threads.get(parent(item)?.key);
    if (!thread) continue;
    thread.replies.push(item);
    thread.last = Math.max(thread.last, item.at);
  }
  for (const t of threads.values()) t.replies.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
  // Times are rounded to ten minutes, so many threads share one. Put your own
  // first among those. Only this page knows which they are.
  for (const t of threads.values()) t.own = [t.item, ...t.replies].some(i => receipts.has(i.key)) ? 1 : 0;
  return [...threads.values()].sort((a, b) => b.last - a.last || b.own - a.own || (a.item.key < b.item.key ? -1 : 1));
}
const keysOf = threads => new Set(threads.flatMap(t => [t.item.key, ...t.replies.map(r => r.key)]));

function answer(key) {
  replying = key;
  $('replying').hidden = !key;
  if (!key) return;
  const { text } = records.get(key).record;
  $('replying').firstElementChild.textContent = `replying to “${text.slice(0, 40)}${text.length > 40 ? '…' : ''}”`;
  input.focus();
}
$('unreply').onclick = () => answer('');

function age(at) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 2 * BUCKET / 60_000) return 'recently';
  if (minutes < 60) return `${Math.floor(minutes / 10) * 10}m ago`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
}

function button(text, onclick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.onclick = onclick;
  return b;
}

function draw(item, root) {
  const article = document.createElement('div');
  article.className = 'item-body';
  const body = document.createElement('div');
  body.className = 'item-text';
  body.dir = 'auto';
  body.textContent = item.record.text;
  const row = document.createElement('div');
  row.className = 'item-meta';
  // The answer appears where the reader clicked. Once the report has left, the
  // page is no longer needed.
  const state = reported.get(item.key);
  const report = state === 'waiting' || state === 'sent' ? part('span', 'reported', state === 'sent'
    ? '✓ report sent to this server’s owner. thank you.' : 'sending your report… keep this page open.')
    : button(state ? 'report was not sent. try again' : 'report', () => {
      reported.set(item.key, 'waiting');
      sender.push({ v: 5, report: item.key }, { report: item.key });
      render();
    });
  if (state) report.setAttribute('role', 'status');
  row.append(age(item.at), ' · ');
  if (item.record.re && item === root) row.append('reply to a post that is gone · ');
  if (!item.record.re) row.append(button('reply', () => { answer(item.key); scrollTo(0, 0); }), ' · ');
  if (receipts.has(item.key)) {
    row.append(button('delete my post', () => { showReceipt(item.key); $('receipt').focus(); }), ' · ');
  }
  row.append(report);
  article.append(body, row);
  return article;
}

function render() {
  const feed = $('feed');
  feed.replaceChildren();
  for (const { item, replies } of shown.slice(offset, offset + PAGE)) {
    const li = document.createElement('li');
    li.className = 'item';
    const article = draw(item, item);
    if (replies.length) {
      const list = document.createElement('ol');
      list.className = 'replies';
      for (const reply of replies) {
        const entry = document.createElement('li');
        entry.append(draw(reply, item));
        list.append(entry);
      }
      article.append(list);
    }
    li.append(article);
    feed.append(li);
  }
  if (loaded && !shown.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'no posts yet. be first.';
    feed.append(empty);
  }
  $('paging').hidden = shown.length <= PAGE;
  $('page').textContent = `page ${offset / PAGE + 1} of ${Math.max(1, Math.ceil(shown.length / PAGE))}`;
  $('prev').disabled = offset === 0;
  $('next').disabled = offset + PAGE >= shown.length;
}

function refresh() {
  shown = visible();
  if (offset >= shown.length) offset = 0;
  if (replying && !keysOf(shown).has(replying)) answer('');
  if (!notice) $('refreshBanner').classList.remove('visible');
  render();
}

function update() {
  const next = visible();
  const old = keysOf(shown);
  const now = keysOf(next);
  const added = [...now].filter(key => !old.has(key)).length;
  // Removals and expiry apply at once. New posts wait, so text does not jump.
  if (!shown.length || [...old].some(key => !now.has(key))) return refresh();
  if (added) {
    banner(notice || `▲ ${added} new — click to show`);
  }
}

function banner(text) {
  $('refreshBanner').textContent = text;
  $('refreshBanner').classList.add('visible');
}

function sync() {
  $('count').textContent = `${500 - input.value.length} left`;
  $('publish').disabled = working || !nodes.length || !input.value.trim();
}

$('composer').onsubmit = async event => {
  event.preventDefault();
  if (working) return;
  working = true;
  $('status').classList.remove('bad');
  sync();
  const status = $('status');
  let draft;
  try {
    const text = clean(input.value);
    // A wrong clock would mark every post from this device with the same odd time.
    if (Math.abs(drift) > 5 * 60_000) throw Error('Your device clock does not match this node. Correct it, then reload.');
    const details = personal(text);
    if (details.length && warned !== text) {
      warned = text;
      throw Error(`this seems to contain ${details.join(' and ')}, which could identify you. edit it, or press post again.`);
    }
    status.textContent = '';
    const label = `“${text.slice(0, 40)}${text.length > 40 ? '…' : ''}”`;
    const re = replying;
    draft = { key: Symbol('draft'), gone: false, label, text, re, noun: re ? 'reply' : 'post', tries: 1, state: 'locking', began: Date.now(), at: Date.now() };
    cards.set(draft.key, draft);
    progress();
    const { record, receipt } = await createPost({ net: config.net, text, re, bits: config.bits });
    receipts.set(record.key, receipt);
    cards.delete(draft.key);
    cards.set(record.key, draft);
    dispatch(record, record.key, label);
    input.value = '';
    answer('');
    showReceipt(record.key, false);
  } catch (error) {
    if (draft && cards.get(draft.key) === draft && draft.state === 'locking') dismiss(draft);
    status.textContent = error.message;
    status.classList.add('bad');
  }
  working = false;
  sync();
};

// On a normal website the server sees the visitor's address. Say so before
// anyone writes, and offer the same board through Tor.
function invite() {
  const onion = /^http:\/\/[a-z2-7]{56}\.onion$/.test(config.onion ?? '') ? config.onion : '';
  $('plain').hidden = !onion || new URL(base || location.href).protocol !== 'https:';
  $('copyTor').onclick = async () => {
    try {
      await navigator.clipboard.writeText(onion);
      $('copyTor').textContent = '✓ copied. paste it in Tor Browser.';
    } catch { $('copyTor').textContent = onion; }
  };
}

function showReceipt(key = '', expand = true) {
  const saved = $('saved');
  saved.replaceChildren(new Option('Paste a receipt', ''));
  for (const k of [...receipts.keys()].reverse()) saved.add(new Option(`Post ${k.slice(0, 10)}…`, k));
  saved.value = key;
  $('receipt').value = key ? JSON.stringify(receipts.get(key)) : '';
  if (expand) $('author').open = true;
  $('receipt-status').textContent = key ? 'Keep this private. Anyone with it can delete this post.' : '';
}
$('saved').onchange = event => showReceipt(event.target.value);
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('receipt').value);
    $('receipt-status').textContent = 'Copied.';
  } catch {
    $('receipt').select();
    $('receipt-status').textContent = 'Selected. Use your device’s Copy command.';
  }
};
$('forget').onclick = () => { receipts.clear(); showReceipt(); refresh(); };
$('delete').onclick = () => {
  try {
    const { key } = parseReceipt($('receipt').value, config.net);
    if (!confirm('Delete this post? It can take a few minutes. Copies that other people saved will stay.')) return;
    dispatch(createRemoval(receipts.get(key) ?? JSON.parse($('receipt').value), config.net), key, cards.get(key)?.label ?? (records.get(key)?.record.text ? `“${records.get(key).record.text.slice(0, 40)}”` : 'your post'));
    $('receipt-status').textContent = '';
    cards.get(key).box.scrollIntoView({ block: 'center' });
  } catch (error) { $('receipt-status').textContent = error.message; }
};

input.oninput = sync;
input.onkeydown = event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !$('publish').disabled) {
    event.preventDefault();
    $('composer').requestSubmit();
  }
};
$('prev').onclick = () => { offset = Math.max(0, offset - PAGE); render(); scrollTo(0, 0); };
$('next').onclick = () => { offset += PAGE; render(); scrollTo(0, 0); };
$('refreshBanner').onclick = () => { notice = ''; offset = 0; refresh(); scrollTo(0, 0); };
$('toTop').onclick = () => scrollTo({ top: 0, behavior: 'smooth' });
addEventListener('scroll', () => $('toTop').classList.toggle('visible', scrollY > 500));
addEventListener('beforeunload', event => {
  if ([...cards.values()].some(o => o.state === 'waiting' || o.state === 'locking') || [...reported.values()].includes('waiting')) event.preventDefault();
});
for (const b of document.querySelectorAll('[data-info]')) {
  b.setAttribute('aria-expanded', 'false');
  b.onclick = () => {
    const panel = $(b.dataset.info);
    panel.hidden = !panel.hidden;
    b.setAttribute('aria-expanded', String(!panel.hidden));
  };
}

async function loop(fn, ms) {
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, ms * (0.75 + Math.random() / 2)));
    try { await fn(); } catch {
      if (Date.now() - synced > 180_000) $('status').textContent = 'cannot reach this node. trying again…';
    }
  }
}

async function boot() {
  $('status').textContent = 'loading…';
  for (;;) {
    try {
      config = await get('/v5/config');
      networkName(config.net);
      drift = Date.now() - config.time;
      if (settings && config.net !== settings.net) throw Error('Wrong network');
      if (!Number.isFinite(drift) || !Number.isInteger(config.bits) || config.bits < 0 || config.bits > 14) throw Error('Invalid settings');
      invite();
      await loadNodes();
      await pull();
      break;
    } catch {
      $('status').textContent = 'cannot reach this node. trying again…';
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
  loaded = true;
  $('status').textContent = '';
  refresh();
  sync();
  sender.start();
  void loop(async () => { await pull(); update(); resend(); progress(); }, 10_000);
  void loop(loadNodes, 2 * 60_000);
}
void boot();
