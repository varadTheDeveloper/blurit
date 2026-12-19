import { spawn } from 'node:child_process';
import { readFile, open, unlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readBook, refreshBook, saveJSON } from './book-io.js';
import { followed } from './peer-book.js';
import { renewIfDue, renewalWindow } from './enrollment.js';
import { pollPeers } from './exchange.js';

const script = name => fileURLToPath(new URL(name, import.meta.url));
const secret = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function port(value) {
  if (!/^[1-9]\d{0,4}$/.test(String(value)) || Number(value) > 65535)
    throw Error('Invalid listening port.');
  return Number(value);
}

function activeCards(book) {
  const now = Date.now();
  if (book.self.status !== 'active' || book.self.expires <= now || book.self.issued > now)
    throw Error('Self invitation is inactive. Service stopped.');
  const cardKey = ({ v, network, origin, url, entry, config, sig }) =>
    JSON.stringify([v, network, origin, url, entry, config, sig]);
  return JSON.stringify([
    cardKey(book.self.card), book.self.revision,
    followed(book, now).map(invite => [cardKey(invite.card),invite.revision]).sort()
  ]);
}

async function acquire(path) {
  for (;;) {
    let handle;
    try {
      handle = await open(path, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw Error('Cannot create site lock.');
      let owner;
      try {
        owner = (await readFile(path, 'utf8')).trim();
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw Error('Cannot read site lock.');
      }
      if (!/^[1-9]\d{0,9}$/.test(owner))
        throw Error('Site is starting or its lock needs operator review.');
      try {
        process.kill(Number(owner), 0);
      } catch (err) {
        if (err.code === 'ESRCH')
          throw Error('Stale run.lock. Verify the site is stopped before removing it.');
      }
      throw Error('Site is already running.');
    }
    try {
      await handle.writeFile(String(process.pid));
      await handle.close();
      return;
    } catch {
      await handle.close().catch(() => {});
      await unlink(path).catch(() => {});
      throw Error('Cannot initialize site lock.');
    }
  }
}

// The IPC channel closes even if the supervisor is terminated abruptly.
const guard = 'data:text/javascript,' + encodeURIComponent(`
  process.once('disconnect', () => process.exit(1));
  process.channel?.unref();
`);

export async function runSite(dir) {
  dir = await realpath(dir).catch(() => { throw Error('Cannot open site directory.'); });
  const lock = join(dir, 'run.lock');
  const runtime = join(dir, 'runtime.json');
  await acquire(lock);

  const controller = new AbortController();
  const { signal } = controller;
  const children = new Set();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const base = { MANAGED_SITE: dir };
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR'])
    if (process.env[key]) base[key] = process.env[key];

  let failure, polling, active, stopping;
  let nextPoll = 0, nextRenewal = 0;

  function shutdown() {
    controller.abort();
    void stopPair();
  }

  function fail(message) {
    if (signal.aborted) return;
    failure = Error(message);
    shutdown();
  }

  function killAll() {
    for (const { child } of children) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }

  function stopPair() {
    if (stopping) return stopping;
    active = undefined;
    const group = [...children];
    for (const item of group) item.expected = true;
    stopping = Promise.all(group.map(async ({ child, done }) => {
      const force = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 3000);
      try {
        try { child.kill('SIGTERM'); } catch {}
        await done;
      } finally {
        clearTimeout(force);
      }
    })).finally(() => { stopping = undefined; });
    return stopping;
  }

  function launch(name, env, marker) {
    signal.throwIfAborted();
    const child = spawn(process.execPath, ['--import', guard, script(name)], {
      cwd: dir,
      env: { ...base, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore', 'ipc']
    });
    const item = { child, expected: false };
    children.add(item);
    item.done = new Promise(resolve => child.once('close', () => {
      children.delete(item);
      resolve();
      if (!item.expected) fail(`${name} exited unexpectedly. Check ports and site configuration.`);
    }));
    child.on('error', () => {
      if (!item.expected) fail(`Cannot run ${name}.`);
    });

    return new Promise((resolve, reject) => {
      let pending = '';
      const timer = setTimeout(() => {
        finish(Error(`${name} startup timed out.`));
      }, 30000);
      const abort = () => finish(Error('Startup stopped.'));
      function finish(error) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        child.stdout.off('data', onData);
        child.stdout.resume();
        if (error) reject(error);
        else resolve();
      }
      function onData(chunk) {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop().slice(-4096);
        if (lines.some(line => line === marker || line.startsWith(marker + ' ')))
          finish();
      }
      signal.addEventListener('abort', abort, { once: true });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', onData);
    });
  }

  async function verifiedBook() {
    try {
      return await readBook(dir);
    } catch {
      throw Error('Cannot verify peer book. Service stopped.');
    }
  }

  async function startPair(book, fingerprint) {
    const card = book.self.card;
    const publisherPort = port(book.local
      ? new URL(card.url).port : process.env.PORT || 8787);
    const entryPort = port(book.local
      ? new URL(card.entry).port : process.env.ENTRY_PORT || 8790);
    if (publisherPort === entryPort) throw Error('Publisher and entry require distinct ports.');

    let keys;
    try {
      keys = JSON.parse(await readFile(join(dir, 'secrets.private.json'), 'utf8'));
    } catch {
      throw Error('Cannot read private site credentials.');
    }
    if (!secret(keys?.token) || !secret(keys?.admin) || keys.token === keys.admin)
      throw Error('Invalid private site credentials.');

    const database = process.env.DATABASE_URL
      ? { DATABASE_URL: process.env.DATABASE_URL }
      : { SQLITE_FILE: join(dir, 'board.sqlite') };

    await launch('server.js', {
      ...database,
      PORT: String(publisherPort),
      RELAY_KEY: join(dir, 'relay.pem'),
      GATEWAY_KEY: join(dir, 'gateway.private.json'),
      ADMIN_KEY: keys.admin,
      ENTRY_TOKEN: keys.token
    }, `Listening on http://127.0.0.1:${publisherPort} origin ${card.origin}`);

    if (activeCards(await verifiedBook()) !== fingerprint) {
      await stopPair();
      return;
    }

    await launch('entry-server.js', {
      ENTRY_PORT: String(entryPort),
      MANAGED_PORT: String(publisherPort),
      ENTRY_TOKEN: keys.token,
      PUBLISHER_URL: card.url,
      PUBLIC_CONFIG: card.config,
      FRONTEND_ORIGINS: process.env.FRONTEND_ORIGINS || 'http://127.0.0.1:18888',
      LOCAL_PROXY: process.env.LOCAL_PROXY === '1' ? '1' : '0'
    }, `Entry listening on http://127.0.0.1:${entryPort}`);

    if (activeCards(await verifiedBook()) !== fingerprint) {
      await stopPair();
      return;
    }
    signal.throwIfAborted();
    await saveJSON(runtime, {
      pid: process.pid,
      following: followed(book).map(invite=>invite.card.origin),
      origin: card.origin,
      port: publisherPort,
      entryPort,
      url: card.url,
      entry: card.entry
    }).catch(() => { throw Error('Cannot write site runtime information.'); });
    signal.throwIfAborted();
    active = fingerprint;
    console.log(`Site ready. Publisher on 127.0.0.1:${publisherPort}, entry on 127.0.0.1:${entryPort}.`);
  }

  function poll() {
    if (polling || signal.aborted || Date.now() < nextPoll) return;
    nextPoll = Date.now() + 60000;
    polling = refreshBook(dir, async book => {
      signal.throwIfAborted();
      activeCards(book);
      const updated = await pollPeers(book);
      signal.throwIfAborted();
      return updated;
    }).catch(() => {
      if (!signal.aborted) console.warn('Peer discovery failed. Will retry.');
    }).finally(() => { polling = undefined; });
  }

  for (const sig of signals) process.on(sig, shutdown);
  if (process.env.BLURIT_TEST_RUN === '1') {
    process.stdin.once('data', chunk => { if (String(chunk).trim() === 'stop') shutdown(); });
  }
  process.on('exit', killAll);
  try {
    await unlink(runtime).catch(error => {
      if (error.code !== 'ENOENT') throw Error('Cannot clear site runtime information.');
    });
    while (!signal.aborted) {
      let book = await verifiedBook();
      if (book.self.expires-Date.now()<=renewalWindow && Date.now()>=nextRenewal) {
        nextRenewal=Date.now()+60000;
        try { book=await renewIfDue(dir); }
        catch { console.warn('Could not renew the invitation. Will retry.'); }
      }
      let fingerprint = activeCards(book);
      if (fingerprint !== active) {
        if (children.size) {
          await stopPair();
          await unlink(runtime).catch(() => {});
          signal.throwIfAborted();
          book = await verifiedBook();
          fingerprint = activeCards(book);
        }
        await startPair(book, fingerprint);
        if (!active) continue;
      }
      poll();
      await sleep(Math.min(1000, Math.max(1, book.self.expires - Date.now())), undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) {
      const safe = /^(Self invitation|Cannot verify peer book|Invalid listening port|Publisher and entry|Cannot read private site credentials|Invalid private site credentials|Cannot write site runtime|Cannot clear site runtime|(?:server|entry-server)\.js startup timed out)/;
      failure = Error(safe.test(error?.message) ? error.message : 'Site startup or supervision failed.');
    }
  } finally {
    controller.abort();
    await stopPair();
    await polling;
    await unlink(runtime).catch(() => {});
    await unlink(lock).catch(() => {
      failure ??= Error('Cannot remove site lock.');
    });
    for (const sig of signals) process.off(sig, shutdown);
    process.off('exit', killAll);
  }
  if (failure) throw failure;
}
