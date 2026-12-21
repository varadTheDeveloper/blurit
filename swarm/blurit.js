#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { stop as stopBuilder } from 'esbuild';
import { createNode, listen } from './node.js';
import { createRequest } from './net.js';
import { openStore } from './store.js';
import { findTor, startTor } from './tor.js';
import { digest, fingerprints, loadPage, portable } from './page.js';
import { TTL, decode, networkName, publicKey } from './core.js';
import { flaggedText, statusText, typed } from './say.js';
import { savedWebsite, website } from './website.js';

const HELP = `Blurit node

  node blurit.js                       run a node on this computer
  node blurit.js --url https://HOST    run a public node behind an HTTPS proxy
  node blurit.js --web https://HOST    also open the board to normal browsers
  node blurit.js status                show what the running node is doing
  node blurit.js flagged               list reported posts on the running node
  node blurit.js hide KEY              hide a post on the running node
  node blurit.js website DOMAIN        add a website to an installed Linux server (or: off)
  node blurit.js fingerprint           print the hash of each page file
  node blurit.js audit ADDRESS         check that a node serves this exact page
  node blurit.js page ADDRESS FILE     save the page as one local file

Options
  --network NAME    network name (default: blurit)
  --seed ADDRESS    a node to start from (repeatable, replaces the built-in list)
  --no-default-seeds    start a separate network instead of joining the main one
  --open            open the page in your browser
  --port N          local port (default: 8800)
  --web ADDRESS     extra website address. Its HTTPS proxy uses the next port (8801)
  --bind ADDRESS    listening address (default: 127.0.0.1)
  --data DIR        keys and settings (default: data)
  --family NAME     same name on every node you own, so routes avoid pairing them
  --json            show status and flagged as JSON, for scripts
  --anchor ID       node ID that page visitors should route through (repeatable)
  --keep            store posts on disk instead of only in memory
  --tor             require Tor and send every outgoing connection through it
  --no-tor          do not start Tor
  --no-onion        use Tor without an onion address
`;

async function main() {
  // Some post keys start with a dash, which would look like an option.
  const argv = process.argv.slice(2);
  const at = argv.indexOf('hide') + 1;
  if (at && /^-[\w-]{42}$/.test(argv[at] ?? '')) argv.push('--', ...argv.splice(at, 1));
  const { values: o, positionals } = parseArgs({
    args: argv, allowPositionals: true, allowNegative: true,
    options: {
      url: { type: 'string' }, web: { type: 'string' }, network: { type: 'string', default: 'blurit' },
      seed: { type: 'string', multiple: true, default: [] }, port: { type: 'string', default: '8800' },
      bind: { type: 'string', default: '127.0.0.1' },
      data: { type: 'string', default: 'data' }, family: { type: 'string' },
      anchor: { type: 'string', multiple: true, default: [] }, keep: { type: 'boolean', default: false },
      'default-seeds': { type: 'boolean', default: true }, open: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }, tor: { type: 'boolean' }, onion: { type: 'boolean', default: true },
      local: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' }
    }
  });
  const [command = 'run', ...args] = positionals;
  if (o.help) return console.log(HELP);
  networkName(o.network);
  o.anchor.forEach(a => decode(a, 32));
  const dir = resolve(o.data);
  const port = Number(o.port);
  if (!Number.isInteger(port) || port < 1 || port > 65534) throw Error('Invalid port');

  // A website and an onion address get separate doors, because only the HTTPS
  // proxy may be believed about who a visitor is.
  if (o.url && o.web) throw Error('Use --url or --web, not both');
  const second = port + 1;

  if (command === 'fingerprint') return console.log(fingerprints(await loadPage()));
  if (command === 'page') {
    const [address, file] = args;
    if (!file) throw Error('Usage: page ADDRESS FILE');
    const html = portable(await loadPage(), { entry: new URL(address).origin, net: o.network, anchors: o.anchor });
    writeFileSync(file, html, { flag: 'wx' });
    return console.log(`Saved ${file}\nSHA-256 ${digest(html)}`);
  }
  if (['status', 'flagged', 'hide'].includes(command)) {
    const stopped = () => { throw Error('Your node is not running. Start it first, then run this again.'); };
    let control, token;
    try { ({ port: control, token } = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8'))); } catch { stopped(); }
    const response = await fetch(`http://127.0.0.1:${control}/${command}${args[0] ? '/' + args[0] : ''}`,
      { method: command === 'hide' ? 'POST' : 'GET', headers: { Authorization: token } }).catch(stopped);
    if (!response.ok) throw Error(command === 'hide' ? 'No such post here. Copy the whole key, or it may be hidden already.' : 'The running node refused this request');
    const body = await response.text();
    if (command === 'hide') return console.log('Hidden on this node. Other nodes still show it.');
    return console.log(o.json ? body : (command === 'status' ? statusText : list => flaggedText(list, typed()))(JSON.parse(body)));
  }
  if (command === 'website') return website(args, dir);
  if (!['run', 'audit'].includes(command)) throw Error('Unknown command. Use --help.');

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (command === 'run' && !o.url && !o.local) o.web ??= savedWebsite(dir) ?? undefined;
  let tor = null;
  let closing = false;
  if (o.tor !== false) {
    const bin = findTor();
    if (!bin && o.tor) throw Error('Tor is not installed. Install it or set TOR_BIN.');
    if (bin) {
      console.log('Connecting to Tor…');
      tor = await startTor({
        bin, dir: join(dir, 'tor'), target: command === 'run' && o.onion ? (o.url ? second : port) : null,
        onExit: () => {
          if (closing) return;
          console.error('Tor stopped. Stopping this node.');
          process.exit(1);
        }
      });
    }
  }
  const request = createRequest({ proxy: tor?.proxy ?? null, allOverTor: o.tor === true, local: o.local });

  if (command === 'audit') {
    if (!args[0]) throw Error('Usage: audit ADDRESS');
    const files = await loadPage();
    let same = true;
    for (const [path, file] of files) {
      const body = await request(new URL(args[0]).origin, path, { limit: 4 * 1024 * 1024 });
      const ok = digest(body) === digest(file.body);
      same &&= ok;
      console.log(ok ? 'same     ' : 'DIFFERENT', path);
    }
    console.log(same ? 'This node served the expected page.'
      : 'Do not trust this page. It differs from your copy of the code.');
    closing = true;
    process.exit(same ? 0 : 1);
  }

  const keyFile = join(dir, 'node.key');
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  chmodSync(keyFile, 0o600);
  const hex = readFileSync(keyFile, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(hex)) throw Error('Invalid node.key');
  const secret = new Uint8Array(Buffer.from(hex, 'hex'));
  const save = (file, data) => {
    writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  };
  // Only the keys of hidden posts are kept, never their text, and only until
  // those posts expire everywhere.
  const hiddenFile = join(dir, 'hidden.json');
  let hidden = [];
  if (existsSync(hiddenFile)) {
    try {
      hidden = JSON.parse(readFileSync(hiddenFile, 'utf8')).filter(h => /^[\w-]{43}$/.test(h?.key) &&
        Number.isSafeInteger(h.work) && Number.isSafeInteger(h.at) && h.at > Date.now() - TTL);
    } catch { console.error('hidden.json is damaged. Posts hidden earlier may show again.'); }
    save(hiddenFile, hidden);
  }
  const store = openStore({ file: o.keep ? join(dir, 'board.db') : ':memory:', hidden });
  const url = o.url ?? tor?.onion ?? null;
  // Addresses of other public nodes, so a restart never depends on one seed.
  const knownFile = join(dir, 'nodes.json');
  let known = [];
  try {
    known = JSON.parse(readFileSync(knownFile, 'utf8'))
      .filter(n => typeof n?.url === 'string' && Number.isSafeInteger(n.since)).slice(0, 200);
  } catch { /* first start, or a damaged file that will be replaced */ }
  const remember = list => save(knownFile, list);
  // Starting addresses only. Any remembered node works after the first day.
  const seeds = o.seed.length || !o['default-seeds'] || o.network !== 'blurit' || o.local ? o.seed
    : JSON.parse(readFileSync(new URL('seeds.json', import.meta.url), 'utf8'));
  const assets = await loadPage();
  await stopBuilder();   // the page is built once, so its builder need not stay in memory
  const node = createNode({
    known, remember,
    net: o.network, secret, store, request, url, family: o.family, seeds,
    onion: tor?.onion ?? null, assets, web: o.web ?? null, local: o.local,
    config: { anchors: o.anchor }, log: message => console.error(message)
  });
  const open = (handler, number, host) => listen(handler, number, host).catch(error => {
    tor?.stop();
    throw error.code === 'EADDRINUSE' ? Error(`Port ${number} is in use. Is your node already running? Otherwise add --port ${port + 10}.`) : error;
  });
  const servers = [await open(o.url ? node.proxied : node.handler, port, o.bind)];
  if (o.web) servers.push(await open(node.proxied, second, o.bind));
  if (o.url && tor?.onion) servers.push(await open(node.handler, second, '127.0.0.1'));

  // Moderation stays off the public listener and needs a token from this disk.
  const token = randomBytes(32).toString('hex');
  const hash = value => createHash('sha256').update(value).digest();
  const control = createServer((req, res) => {
    const send = (status, value) => res.writeHead(status).end(value);
    if (!timingSafeEqual(hash(req.headers.authorization ?? ''), hash(token))) return send(401, '');
    if (req.method === 'GET' && req.url === '/status') return send(200, JSON.stringify({
      posts: store.readable(), records: store.size(), nodes: node.nodes().length, offered: node.usable().length,
      peers: node.peers().length, ...node.stats
    }));
    if (req.method === 'GET' && req.url === '/flagged') return send(200, JSON.stringify(
      store.flagged().map(({ key, at, text }) => ({ key, at: new Date(at).toISOString(), text })), null, 2));
    if (req.method === 'POST' && /^\/hide\/[A-Za-z0-9_-]{43}$/.test(req.url)) {
      if (!store.hide(req.url.slice(6))) return send(404, '');
      save(hiddenFile, store.hidden());
      return send(200, 'Hidden on this node.');
    }
    return send(404, '');
  });
  await new Promise(ready => control.listen(0, '127.0.0.1', ready));
  const controlFile = join(dir, 'control.json');
  writeFileSync(controlFile, JSON.stringify({ port: control.address().port, token }), { mode: 0o600 });
  chmodSync(controlFile, 0o600);

  console.log(`Node ID   ${publicKey(secret)}\nOpen      http://127.0.0.1:${port}/`);
  if (o.open) {
    const page = `http://127.0.0.1:${port}/`;
    const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [page]]
      : process.platform === 'darwin' ? ['open', [page]] : ['xdg-open', [page]];
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
  if (url) console.log(`Public    ${url}`);
  if (o.web) console.log(`Website   ${o.web} (proxy it to port ${second})`);
  if (tor?.onion && tor.onion !== url) console.log(`Onion     ${tor.onion}`);
  if (!tor) console.log('Tor is off. Other nodes can see this computer\'s IP address.');
  const stop = async () => {
    if (closing) process.exit(0);      // pressed twice
    closing = true;
    await node.leave().catch(() => {});
    node.stop();
    tor?.stop();
    for (const server of servers) server.close();
    control.close();
    for (const server of servers) server.closeAllConnections();
    store.close();
    process.exit(0);
  };
  // SIGHUP is a closed window. Windows then allows a few seconds.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
  await node.start();
  const others = node.nodes().length;
  console.log(`Connected to ${others} other node${others === 1 ? '' : 's'}.`);
  // Someone who just installed this does not know what the window is for.
  if (o.open) console.log('\nYour node is running. Keep this window open, or minimize it.\nClosing it turns your node off.');
}

main().catch(error => { console.error(error.message); process.exit(1); });
