import { spawn } from 'node:child_process';
import { randomBytes, sign } from 'node:crypto';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { generateKey, identity } from './protocol.js';
import { newGatewayKey, openGateway } from './gateway.js';
import { directoryPayload } from './directory.js';
import { createNetworkClient } from './network-client.js';

import {openFromCards, openCardPayload} from './open-network.js';
import {buildStatic} from './static-build.js';
import {createStaticServer} from './static-server.js';
const openMode=process.argv.includes('--open');
const web=process.argv.includes('--web');
let webserver;
const check = process.argv.includes('--check');
const temporary = process.argv.includes('--temporary');
const root = mkdtempSync(join(tmpdir(), 'blurit-mesh-'));
const trustFile = join(root, 'trust.json');
const directoryFile = join(root, 'directory.json');
const script = name => fileURLToPath(new URL(name, import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const local = port => `http://127.0.0.1:${port}`;
const save = (path, data) => writeFileSync(path, data, { mode: 0o600 });
const sites = [], children = new Set(), expected = new WeakSet();
const controller = new AbortController();
const { signal } = controller;
const wait = ms => sleep(ms, undefined, { signal });
let closing, rl, timer, trust, doc;
const baseEnv = {};
for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR'])
  if (process.env[key]) baseEnv[key] = process.env[key];

function cleanup() {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL');
  try { cleanup(); } catch (e) { console.error(e.message); }
});

async function stop(site) {
  const group = site.children.splice(0);
  for (const child of group) expected.add(child);
  await Promise.all(group.map(async child => {
    if (!children.has(child)) return;
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.kill('SIGTERM');
    try { await child.done; } finally { clearTimeout(force); }
  }));
}

function shutdown(error) {
  if (closing) return closing;
  if (error) { console.error(error); process.exitCode = 1; }
  closing = Promise.resolve().then(async () => {
    controller.abort();
    clearTimeout(timer);
    rl?.close();
    process.stdin.pause();
    webserver?.close();
    await Promise.all(sites.map(stop));
    await Promise.all([...children].map(child => child.done));
    cleanup();
  }).catch(e => { console.error(e); process.exitCode = 1; });
  return closing;
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(sig, () => void shutdown());
process.on('uncaughtException', error => void shutdown(error));
process.on('unhandledRejection', error => void shutdown(error));
if (temporary) timer = setTimeout(() => void shutdown(), 180_000);

function launch(site, name, cwd, env) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [script(name)], {
    cwd, stdio: 'inherit', windowsHide: true,
    env: { ...baseEnv, TRUST_FILE: trustFile, DIRECTORY_FILE: directoryFile,
      ENTRY_TOKEN: site.token, ...env }
  });
  children.add(child);
  site.children.push(child);
  child.done = new Promise(resolve => child.once('close', (code, sig) => {
    children.delete(child);
    resolve();
    if (!expected.has(child) && !closing)
      void shutdown(new Error(`${site.name} ${name} exited unexpectedly (${sig ?? code})`));
  }));
  child.on('error', error => { if (!closing) void shutdown(error); });
}

async function ready(url) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url, {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(1500)])
      });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {}
    await wait(250);
  }
  throw new Error(`Readiness timeout for ${url}`);
}

async function start(site) {
  if (site.children.length) return;
  const { port, dir, entryDir, node, admin } = site;
  launch(site, 'server.js', dir, {
    PORT: String(port), SQLITE_FILE: join(dir, 'relay.sqlite'), ADMIN_KEY: admin
  });
  await ready(`${node.url}/relay/v2/directory`);
  launch(site, 'entry-server.js', entryDir, {
    ENTRY_PORT: String(port + 3), ...(web ? {FRONTEND_ORIGINS:local(18888)+','+local(18889)} : {}), PUBLISHER_URL: node.url, PUBLIC_CONFIG: node.config
  });
  await ready(`${node.entry}/`);
  console.log(`${site.name} ready  ${node.url}  ${node.entry}`);
}

async function setup() {
  for (const [i, name] of [...'ABC'].entries()) {
    const dir = join(root, name), entryDir = join(root, `${name}-entry`);
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(entryDir, { mode: 0o700 });
    const pem = await generateKey(), keys = await newGatewayKey();
    const config = Buffer.from(await (await openGateway(keys)).publicKeyConfig).toString('base64');
    signal.throwIfAborted();
    save(join(dir, 'relay.pem'), pem);
    save(join(dir, 'gateway.private.json'), JSON.stringify(keys));
    const port = 19787 + i;
    const node = { origin: identity(pem).origin, url: local(port), entry: local(port + 3), config };
    sites.push({ name, dir, entryDir, port, node, admin: secret(), token: secret(), children: [] });
  }
  const roots = await Promise.all(Array.from({ length: 3 }, () => generateKey()));
  signal.throwIfAborted();
  const network = 'blurit-demo', issued = Date.now();
  trust = { network, keys: roots.map(pem => identity(pem).origin), minimum: 1 };
  doc = { v: 2, network, version: 1, issued, expires: issued + 86_400_000,
    nodes: sites.map(site => site.node), signatures: [] };
  const payload = directoryPayload(doc);
  doc.signatures = roots.map((pem, i) => ({
    key: trust.keys[i], sig: sign(null, payload, pem).toString('base64url')
  }));
  if (openMode) {
    const cards=sites.map(s=>{
      const card={v:3,network,...s.node};
      card.sig=sign(null,openCardPayload(card),readFileSync(join(s.dir,'relay.pem'))).toString('base64url');
      return card;
    });
    ({trust,directory:doc}=await openFromCards(cards));
  }
  save(trustFile, JSON.stringify(trust));
  save(directoryFile, JSON.stringify(doc));
  await Promise.all(sites.map(start));
  if(web) {
    const seed=join(root,'entries.json'),out=join(root,'site');
    save(seed,JSON.stringify(doc.nodes.map(n=>n.entry)));
    const profile=await buildStatic(out,{TRUST_FILE:trustFile,DIRECTORY_FILE:directoryFile,SEEDS_FILE:seed});
    const path=join(root,'profile.json');
    save(path,JSON.stringify(profile));
    webserver=await createStaticServer(out);
    await new Promise((resolve,reject)=>webserver.once('error',reject).listen(18889,'127.0.0.1',resolve));
    console.log('Independent website http://127.0.0.1:18889/');
    console.log('Local demo profile: '+path);
  }
}

async function failover() {
  const [a, b] = doc.nodes;
  let active = a.entry;
  const request = await createNetworkClient({ directory: doc, trust, preferred: a.entry, allowSwitch:()=>true,
    onChange: ({ entry }) => { active = entry; console.log(`Active entry ${entry}`); } });
  const read = () => request({ action: 'read', offset: 0 });
  assert.ok(Array.isArray((await read()).posts));
  assert.equal(active, a.entry);
  await wait(16_000);
  const text = `Blurit failover ${randomBytes(12).toString('hex')}`;
  assert.equal((await request({ action: 'post', text })).ok, true);
  assert.equal(active, a.entry);
  console.log('Posted through A. Waiting for federation.');
  await wait(17_000);
  await stop(sites[0]);
  console.log('A offline. Reading through the same client.');
  const result = await read();
  assert.equal(active, b.entry);
  assert.ok(result.posts.some(post => post.text === text), 'Replicated post missing on B');
  console.log('PASS: Client failed over to B and retrieved A’s post.');
}

async function interactive() {
  rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => void shutdown());
  console.log('Commands: down A | up A | down B | up B | down C | up C | exit');
  for await (const line of rl) {
    if (closing || /^(exit|quit)$/i.test(line.trim())) break;
    const match = /^(down|up)\s+([ABC])$/i.exec(line.trim());
    if (!match) { console.log('Use down A, up A, or exit. Sites are A, B, C.'); continue; }
    const site = sites.find(s => s.name === match[2].toUpperCase());
    if (match[1].toLowerCase() === 'up') await start(site);
    else { await stop(site); console.log(`${site.name} offline`); }
  }
}

try {
  await setup();
  if (check) await failover();
  else if(temporary) await wait(180000);
  else await interactive();
} catch (error) {
  if (!closing) await shutdown(error);
} finally {
  await shutdown();
}
