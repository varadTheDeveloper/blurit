// Starts a private Tor process for this node: a SOCKS port for outgoing calls
// and, if wanted, an onion address. That address needs no domain, no open port
// and no public IP, so a home computer can be a full member of the network.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

const freePort = () => new Promise((ok, fail) => {
  const s = createServer();
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
});
const quote = path => '"' + resolve(path).replaceAll('\\', '/') + '"';

export function findTor(bin = process.env.TOR_BIN || 'tor') {
  return spawnSync(bin, ['--version'], { windowsHide: true }).status === 0 ? bin : null;
}

export async function startTor({ bin, dir, target, timeout = 180_000, onExit = () => {} }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const service = join(dir, 'onion');
  const base = ['ClientOnly 1', `SocksPort 127.0.0.1:${port} IsolateSOCKSAuth`,
    `DataDirectory ${quote(join(dir, 'state'))}`, 'Log notice stdout', 'AvoidDiskWrites 1',
    // Tor stops by itself if this program is killed, so the next start works.
    `__OwningControllerProcess ${process.pid}`];
  if (target) base.push(`HiddenServiceDir ${quote(service)}`, `HiddenServicePort 80 127.0.0.1:${target}`);
  const file = join(dir, 'torrc');
  const write = lines => writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  const valid = () => spawnSync(bin, ['-f', file, '--verify-config'], { windowsHide: true }).status === 0;
  // Built-in flood defence for onion services. Older Tor builds lack it.
  write(target ? [...base, 'HiddenServicePoWDefensesEnabled 1'] : base);
  if (!valid()) { write(base); if (!valid()) throw new Error('Tor rejected its configuration'); }

  const child = spawn(bin, ['-f', file], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const stop = () => child.kill();
  process.once('exit', stop);
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => { stop(); fail(new Error('Tor did not connect in time')); }, timeout);
    let text = '';
    child.stdout.on('data', chunk => {
      text = (text + chunk).slice(-4000);
      if (text.includes('Bootstrapped 100%')) { clearTimeout(timer); ok(); }
    });
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', () => { clearTimeout(timer); fail(new Error('Tor stopped')); });
  });
  child.once('exit', onExit);
  const onion = target ? 'http://' + readFileSync(join(service, 'hostname'), 'utf8').trim() : null;
  return { proxy: { host: '127.0.0.1', port }, onion, stop };
}
