// Gives a node from the one-command installer a normal website next to its
// onion address:  blurit website board.example.org
//
// Everything is checked before the node is touched. The ports are tested from
// outside through the node's own Tor, so no extra service learns about them.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { socks } from './net.js';
import { addressType } from './route.js';

const CADDY = '2.11.9';
const BUILDS = {
  x64: ['amd64', '5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb'],
  arm64: ['arm64', '5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165']
};
const UNIT = 'blurit-web';
// The command as people must type it, without showing their user name.
const CMD = process.env.BLURIT_DIR ? join(process.env.BLURIT_DIR, 'blurit').replace(homedir() + '/', '~/') : 'blurit';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function parseDomain(input) {
  const text = String(input ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  try {
    if (/[\s/:@?#\\]/.test(text)) throw Error();
    const { hostname } = new URL('https://' + text);
    if (addressType('https://' + hostname) !== 'https') throw Error();
    return hostname;
  } catch { throw Error('That is not a domain name. Write it like this: ' + CMD + ' website board.example.org'); }
}

// The log part matters. Without it Caddy writes a visitor's IP address to its
// log whenever an error happens.
export const caddyfile = (domain, port) => `{
	admin off
	log default {
		include tls
	}
	servers {
		protocols h1 h2
		timeouts {
			read_header 10s
			read_body 20s
			idle 2m
		}
	}
}
${domain} {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=2592000"
		-Server
		-Via
	}
	reverse_proxy 127.0.0.1:${port}
}
`;
// Answers with a secret word on both ports, to prove that visitors reach this
// very computer. Plain traffic on port 443 is only possible in this format.
export const testConfig = (token, ports = [80, 443]) => JSON.stringify({
  admin: { disabled: true, config: { persist: false } },
  logging: { logs: { default: { writer: { output: 'discard' } } } },
  apps: { http: { servers: { test: {
    listen: ports.map(port => ':' + port), automatic_https: { disable: true },
    routes: [{ handle: [{ handler: 'static_response', body: token }] }]
  } } } }
});

// The website saved in the data folder, so an update never forgets it.
export function savedWebsite(dir) {
  try {
    const url = readFileSync(join(dir, 'website'), 'utf8').trim();
    return addressType(url) === 'https' ? url : null;
  } catch { return null; }
}

function ask(socket, host) {
  return new Promise(resolve => {
    let text = '';
    const done = () => { socket.destroy(); resolve(text); };
    socket.setTimeout(15_000, done);
    socket.on('data', chunk => { text += chunk; if (text.length > 4096) done(); });
    socket.on('end', done).on('error', done).on('close', done);
    socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  });
}
// What a stranger gets on this port, or null when nobody answers. One exit can
// be broken or refuse a port, and each failure moves on to another one.
export async function outside(proxy, host, port, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try { return await ask(await socks(proxy, host, port, AbortSignal.timeout(30_000)), host); } catch { /* next */ }
  }
  return null;
}

const answers = port => new Promise(resolve => {
  const socket = connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
  socket.setTimeout(3000, () => { socket.destroy(); resolve(false); });
  socket.on('error', () => resolve(false));
});
const status = (client, options) => new Promise(resolve => client.get({ agent: false, timeout: 8000, ...options }, res => {
  res.resume();
  resolve(res.statusCode);
}).on('timeout', function () { this.destroy(); }).on('error', () => resolve(0)));
// Asks this computer, but checks the real certificate for the real name.
const secure = domain => status(https, { host: '127.0.0.1', port: 443, servername: domain, headers: { Host: domain } });
const door = (domain, port) => status(http, { host: '127.0.0.1', port, headers: { Host: domain } });
async function until(fn, seconds, each = () => {}) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    const passed = (Date.now() - start) / 1000;
    if (passed > seconds) return false;
    await each(passed);
    await wait(1000);
  }
}

const env = { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` };
const run = (cmd, args, options) => spawnSync(cmd, args, { env, encoding: 'utf8', ...options });
const service = (...args) => run('systemctl', ['--user', ...args]).status === 0;

async function getCaddy(home) {
  const [arch, sum] = BUILDS[process.arch] ?? [];
  if (!arch) throw Error('There is no web server for this kind of processor yet.');
  const folder = join(home, 'caddy-' + CADDY);
  const bin = join(folder, 'caddy');
  if (existsSync(bin)) return bin;
  console.log('Downloading the web server (Caddy)…');
  const response = await fetch(`https://github.com/caddyserver/caddy/releases/download/v${CADDY}/caddy_${CADDY}_linux_${arch}.tar.gz`,
    { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw Error('The web server could not be downloaded. Try again later.');
  const file = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(file).digest('hex') !== sum)
    throw Error('The downloaded web server does not match its known checksum. Nothing was installed.');
  const temp = folder + '.new';
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { mode: 0o700 });
  if (run('tar', ['xzf', '-', '-C', temp, 'caddy'], { input: file }).status !== 0) throw Error('The web server could not be unpacked.');
  rmSync(folder, { recursive: true, force: true });
  renameSync(temp, folder);
  return bin;
}

// Linux keeps ports 80 and 443 for administrators. This allows only this one
// program to use them, and it never runs as an administrator.
function allowPorts(bin) {
  const free = Number(readFileSync('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8'));
  if (process.getuid() === 0 || free <= 80) return;
  if ((run('getcap', [bin]).stdout ?? '').includes('cap_net_bind_service')) return;
  const args = ['setcap', 'cap_net_bind_service=+ep', bin];
  console.log('Linux needs your permission once, so the web server may use ports 80 and 443.\nIt may ask for your password.');
  if (run('sudo', args, { stdio: 'inherit' }).status !== 0)
    throw Error(`That did not work. Run this as an administrator, then try again:\n  sudo ${args.join(' ')}`);
}

const SHUT = domain => `Nobody outside can reach ${domain} on this server yet. Usually one of these is the reason:
  1. The ports are closed. Open TCP ports 80 and 443 in your hosting company's control panel
     (often called firewall, security group or security list).
  2. The domain points to a different computer.
  3. The domain was changed a short time ago. Wait up to an hour.${run('sh', ['-c', 'command -v ufw']).status === 0 ? `
If this server uses the ufw firewall, also run:  sudo ufw allow 80,443/tcp` : ''}${existsSync('/etc/iptables/rules.v4') ? `
This server has its own firewall rules too. They may need:
  sudo iptables -I INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT` : ''}`;

async function checkOutside({ bin, web, data, domain, webEnv }) {
  const torrc = readFileSync(join(data, 'tor', 'torrc'), 'utf8');
  const proxy = { host: '127.0.0.1', port: Number(/^SocksPort 127\.0\.0\.1:(\d+)/m.exec(torrc)?.[1]) };
  const token = 'blurit-' + randomBytes(12).toString('hex');
  const file = join(web, 'test.json');
  writeFileSync(file, testConfig(token), { mode: 0o600 });
  const child = spawn(bin, ['run', '--config', file], { env: webEnv, stdio: 'ignore' });
  let ended = false;
  child.once('exit', () => { ended = true; }).once('error', () => { ended = true; });
  const stop = () => child.kill();
  process.once('exit', stop);
  try {
    if (!await until(async () => ended || (await answers(80) && await answers(443)), 20) || ended)
      throw Error('Ports 80 and 443 could not be used. Another program may be using them.');
    const found = await Promise.all([80, 443].map(port => outside(proxy, domain, port)));
    if (found.every(text => text?.includes(token))) return;
    if (found.every(text => text === null)) throw Error(SHUT(domain));
    for (const [i, port] of [80, 443].entries()) {
      if (found[i] === null) throw Error(`Port ${port} is closed from outside, but the other one works. Open TCP port ${port} in your hosting company's firewall settings, then try again.`);
      if (!found[i].includes(token)) throw Error(`${domain} opens a different computer, not this server. Point its DNS record (type A) to this server's public IP address. A change can take up to an hour.`);
    }
  } finally {
    process.off('exit', stop);
    if (!ended) { const gone = new Promise(resolve => child.once('exit', resolve)); stop(); await gone; }
    rmSync(file, { force: true });
  }
}

async function show(saved, home) {
  if (!saved) return console.log('This node has no website yet. It works through Tor.\nTo add one, you need a domain name. Then run: ' + CMD + ' website board.example.org');
  const domain = new URL(saved).hostname;
  const open = await until(async () => await secure(domain) === 200, 20);
  console.log(`Website: ${saved}  ${open ? '✓ open' : '✗ not answering'}`);
  if (!open || !existsSync(join(home, 'caddy-' + CADDY))) console.log(`${open ? 'A newer web server is available' : 'To repair it'}. Run: ${CMD} website ${domain}`);
}

export async function website([input], data) {
  const home = process.env.BLURIT_DIR;
  const units = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user');
  if (process.platform !== 'linux' || !home || !existsSync(join(units, 'blurit.service')))
    throw Error('This command is for a Linux server where the Blurit installer runs your node in the background.\nOn other computers your node works through Tor and needs no website.');
  const saved = savedWebsite(data);
  if (input === undefined) return show(saved, home);

  const web = join(home, 'web');
  const config = join(web, 'Caddyfile');
  const unit = join(units, UNIT + '.service');
  const setting = join(data, 'website');
  if (input === 'off') {
    if (!saved && !existsSync(unit)) return console.log('This node has no website.');
    service('disable', '--now', UNIT);
    rmSync(unit, { force: true });
    rmSync(setting, { force: true });
    service('daemon-reload');
    if (!service('restart', 'blurit')) throw Error('The website is off, but the node did not restart. Run: ' + CMD + ' restart');
    return console.log('The website is off. Your node keeps working through Tor.');
  }

  const domain = parseDomain(input);
  const args = readFileSync(join(units, 'blurit.service'), 'utf8');
  const port = Number(/--port[= ](\d+)/.exec(args)?.[1] ?? 8800);
  if (!await answers(port)) throw Error('Your node is not running. Start it with: ' + CMD + ' start');

  console.log(`1/4 Looking up ${domain}…`);
  let ips = [];
  try { ips = await dns.resolve4(domain); } catch { /* explained below */ }
  if (!ips.length) throw Error(`${domain} does not point to any server yet.
Where you bought the domain, open its DNS settings and add a record:
  Type:  A
  Name:  @ for the main domain, or the part in front of it, such as board
  Value: this server's public IP address
Then wait a few minutes and run this command again.`);
  console.log(`    It points to ${ips.join(', ')}`);

  const before = existsSync(config) && existsSync(unit) ? readFileSync(config) : null;
  const active = service('is-active', UNIT);
  if (!active && (await answers(80) || await answers(443)))
    throw Error('Another web server already uses port 80 or 443 here. Stop it first, or add Blurit to it yourself:\nhttps://github.com/varadTheDeveloper/blurit/blob/main/swarm/README.md#open-your-node-to-normal-browsers');
  mkdirSync(web, { recursive: true, mode: 0o700 });
  const bin = await getCaddy(home);
  allowPorts(bin);
  const webEnv = { ...env, XDG_DATA_HOME: web, XDG_CONFIG_HOME: web };

  // From here on, any failure puts everything back as it was.
  let restart = false;
  try {
    console.log('2/4 Checking from outside that people can reach this server. This can take a minute…');
    if (active) service('stop', UNIT);
    await checkOutside({ bin, web, data, domain, webEnv });
    console.log('    ✓ Ports 80 and 443 are open');

    console.log('3/4 Getting the security certificate (HTTPS)…');
    writeFileSync(config, caddyfile(domain, port + 1), { mode: 0o600 });
    mkdirSync(units, { recursive: true });
    writeFileSync(unit, `[Unit]
Description=Website for the Blurit node

[Service]
Environment="XDG_DATA_HOME=${web}" "XDG_CONFIG_HOME=${web}"
ExecStart="${bin}" run --config "${config}" --adapter caddyfile
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`);
    service('daemon-reload');
    if (!service('enable', UNIT) || !service('restart', UNIT)) throw Error('The web server did not start.');
    // Caddy stops trying after some errors at the certificate service, although
    // a fresh start then works.
    let again = false;
    if (!await until(() => secure(domain), 240, passed => {
      if (passed > 100 && !again) { again = true; service('restart', UNIT); }
    })) throw Error(`The certificate service did not accept ${domain}. Wait an hour and try again.
If the domain also has a record of type AAAA, remove it or point it to this server.`);
    console.log('    ✓ Certificate received');

    console.log('4/4 Connecting the website to your node…');
    restart = true;
    writeFileSync(setting, `https://${domain}\n`, { mode: 0o600 });
    chmodSync(setting, 0o600);
    if (!service('restart', 'blurit') || !await until(async () => await door(domain, port + 1) === 200, 240))
      throw Error('The node did not open its website door. See: ' + CMD + ' log');
    if (!await until(async () => await secure(domain) === 200, 30)) throw Error('The website does not answer.');
  } catch (error) {
    if (before) { writeFileSync(config, before); service('restart', UNIT); } else {
      service('disable', '--now', UNIT);
      rmSync(unit, { force: true });
      service('daemon-reload');
    }
    if (restart) {
      if (saved) writeFileSync(setting, saved + '\n'); else rmSync(setting, { force: true });
      service('restart', 'blurit');
    }
    throw Error(`${error.message}\n\nNothing was changed. Your node still works through Tor${before ? ' and its earlier website' : ''}.`);
  }
  console.log(`
✓ Your board is open to everyone: https://${domain}
  The Tor address still works too, and updates keep this website.

Anyone can post here, and posts appear without review. Check reports often:
  ${CMD} flagged       see reported posts
  ${CMD} hide KEY      hide one on this server
  ${CMD} website off   close the website again`);
}
