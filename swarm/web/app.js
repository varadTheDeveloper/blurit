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
const reported = new Set();
const outgoing = new Map();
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
  $('network-line').textContent = `${plural(others.length, 'node')} · ${plural(count, 'separate operator')}`;
  $('route').textContent = (own() ? 'You are using your own node. ' : '') + (
    count === 0 ? 'No other nodes found yet. Posts stay on this computer.'
      : hops === 1 ? 'One operator runs every stop, so it could connect your IP address to a post. Using several of its servers only helps if a single one is hacked. Open this page in Tor Browser to hide your address.'
        : hops === 2 ? 'Two operators share each route. One sees your address and the other sees your text. They could connect them by working together.'
          : 'Each post crosses at least three operators. Connecting you to a post would take cooperation between the first and the last, plus a guess based on timing.'
  ) + ' Operators are counted by domain and by what they declare, so one person with many domains can look like several.';
}

const sender = createSender({
  route: item => chooseRoute(nodes, {
    entry, length: own() ? MAX_HOPS : 3, anchors: settings?.anchors ?? config.anchors ?? [],
    last: item?.payload?.report ? entry : undefined
  }),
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

function mark(item, state) {
  const out = item.key && outgoing.get(item.key);
  if (out) { out.state = state; out.at = Date.now(); }
  progress();
}

function dispatch(payload, key, label, tries = 1) {
  outgoing.set(key, { payload, label, tries, state: 'waiting', at: Date.now() });
  sender.push(payload, { key });
  progress();
}

function settle(item) {
  const out = outgoing.get(item.key);
  if (Object.hasOwn(out.payload, 'gone') !== item.gone) return;
  outgoing.delete(item.key);
  $('status').textContent = item.gone ? 'deleted from this node. others follow shortly.' : 'your post is live.';
  progress();
  refresh();
}

// A dishonest stop can drop a packet. Try other routes before asking the author.
// Each route starts at the same node, so retrying shows no one new your address.
const overdue = out => out.state === 'failed' || (out.state === 'sent' && Date.now() - out.at > 8 * 60_000);
function resend() {
  for (const [key, out] of outgoing)
    if (overdue(out) && out.tries < 4) dispatch(out.payload, key, out.label, out.tries + 1);
}

function progress() {
  const box = $('sending');
  box.replaceChildren();
  for (const [key, out] of outgoing) {
    const line = document.createElement('div');
    const late = overdue(out) && out.tries >= 4;
    line.textContent = late ? `${out.label}: not confirmed. `
      : out.state === 'waiting' ? `${out.label}: waiting for the next packet. keep this page open.`
        : `${out.label}: sent. it appears after a few minutes of random delay.`;
    if (late) {
      // The same post again, never a duplicate.
      line.append(button('send again', () => dispatch(out.payload, key, out.label)));
    }
    box.append(line);
  }
}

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
  return [...threads.values()].sort((a, b) => b.last - a.last || (a.item.key < b.item.key ? -1 : 1));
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
  const report = button(reported.has(item.key) ? 'reported' : 'report', () => {
    reported.add(item.key);
    sender.push({ v: 5, report: item.key });
    $('status').textContent = 'report queued for this node. thank you.';
    render();
  });
  report.disabled = reported.has(item.key);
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
  $('refreshBanner').classList.remove('visible');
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
    $('refreshBanner').textContent = `▲ ${added} new — click to show`;
    $('refreshBanner').classList.add('visible');
  }
}

function sync() {
  $('count').textContent = `${500 - input.value.length} left`;
  $('publish').disabled = working || !nodes.length || !input.value.trim();
}

$('composer').onsubmit = async event => {
  event.preventDefault();
  if (working) return;
  working = true;
  sync();
  const status = $('status');
  try {
    const text = clean(input.value);
    // A wrong clock would mark every post from this device with the same odd time.
    if (Math.abs(drift) > 5 * 60_000) throw Error('Your device clock does not match this node. Correct it, then reload.');
    const details = personal(text);
    if (details.length && warned !== text) {
      warned = text;
      throw Error(`this seems to contain ${details.join(' and ')}, which could identify you. edit it, or press post again.`);
    }
    status.textContent = 'preparing…';
    const { record, receipt } = await createPost({ net: config.net, text, re: replying, bits: config.bits });
    receipts.set(record.key, receipt);
    dispatch(record, record.key, `“${text.slice(0, 24)}${text.length > 24 ? '…' : ''}”`);
    input.value = '';
    answer('');
    showReceipt(record.key, false);
    status.textContent = 'queued. copy the receipt if you may want to delete it.';
  } catch (error) { status.textContent = error.message; }
  working = false;
  sync();
};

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
    if (!confirm('Delete this post? Nodes remove it when the request reaches them. Copies people saved will survive.')) return;
    dispatch(createRemoval(receipts.get(key) ?? JSON.parse($('receipt').value), config.net), key, 'deletion');
    $('receipt-status').textContent = 'Queued. Keep this page open until it is sent.';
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
$('refreshBanner').onclick = () => { offset = 0; refresh(); };
$('toTop').onclick = () => scrollTo({ top: 0, behavior: 'smooth' });
addEventListener('scroll', () => $('toTop').classList.toggle('visible', scrollY > 500));
addEventListener('beforeunload', event => {
  if ([...outgoing.values()].some(o => o.state === 'waiting')) event.preventDefault();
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
  void loop(async () => { await pull(); update(); resend(); progress(); }, 20_000);
  void loop(loadNodes, 5 * 60_000);
}
void boot();
