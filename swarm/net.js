// Outgoing requests. A peer's address comes from strangers, so this refuses
// anything that could reach a private network, follows no redirects, bounds
// time and size, and pins the address it checked.
import dns from 'node:dns/promises';
import http from 'node:http';
import net, { BlockList } from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { addressType } from './route.js';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3]
]) blocked.addSubnet(address, prefix);
export const isPublic = ip => net.isIPv4(ip) && !blocked.check(ip);

function connect(port, host, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host, signal });
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
    socket.once('error', reject);
  });
}

async function read(socket, size) {
  for (;;) {
    const chunk = socket.read(size);
    if (chunk) { if (chunk.length === size) return chunk; throw new Error('SOCKS closed'); }
    if (socket.readableEnded || socket.destroyed) throw new Error('SOCKS closed');
    await new Promise((resolve, reject) => {
      const done = error => {
        socket.off('readable', ok); socket.off('end', ok); socket.off('error', done); socket.off('close', ok);
        if (error) reject(error); else resolve();
      };
      const ok = () => done();
      socket.on('readable', ok); socket.on('end', ok); socket.on('error', done); socket.on('close', ok);
    });
  }
}

// Tor gives each set of credentials its own circuit. One set per destination
// keeps destinations from being linked to each other. A new circuit for every
// request would cost a small server more work than all its other tasks.
const CIRCUIT = 3600_000;
const circuits = new Map();
function circuit(host) {
  const now = Date.now();
  let c = circuits.get(host);
  if (!c || c.until <= now) {
    for (const [name, old] of circuits) if (old.until <= now) circuits.delete(name);
    circuits.set(host, c = { user: randomBytes(8).toString('hex'), until: now + CIRCUIT });
  }
  return c.user;
}
export async function socks(proxy, host, port, signal) {
  const socket = await connect(proxy.port, proxy.host, signal);
  const used = circuit(host);
  try {
    socket.write(Uint8Array.of(5, 1, 2));
    if ((await read(socket, 2))[1] !== 2) throw new Error('SOCKS refused');
    const user = Buffer.from(used);
    socket.write(Buffer.concat([Uint8Array.of(1, 16), user, Uint8Array.of(16), user]));
    if ((await read(socket, 2))[1] !== 0) throw new Error('SOCKS refused');
    const name = Buffer.from(host);
    socket.write(Buffer.concat([Uint8Array.of(5, 1, 0, 3, name.length), name,
      Uint8Array.of(port >> 8, port & 255)]));
    const reply = await read(socket, 4);
    if (reply[1] !== 0) throw new Error('Unreachable through Tor');
    const size = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : (await read(socket, 1))[0];
    await read(socket, size + 2);
    return socket;
  } catch (error) {
    socket.destroy();
    // Next time use a new circuit and fresh directions to this address.
    if (circuits.get(host)?.user === used) circuits.delete(host);
    proxy.refresh?.(host);
    throw error;
  }
}

export function createRequest({ proxy = null, allOverTor = false, local = false } = {}) {
  return async function request(base, path, { body, headers = {}, limit = 65536, timeout } = {}) {
    const type = addressType(base, local);
    const overTor = type === 'onion' || (allOverTor && type !== 'local');
    if (overTor && !proxy) throw new Error('This address needs Tor');
    const signal = AbortSignal.timeout(timeout ?? (overTor ? 45_000 : 8000));
    const url = new URL(base);
    const port = Number(url.port) || (type === 'https' ? 443 : 80);
    let socket;
    if (overTor) socket = await socks(proxy, url.hostname, port, signal);
    else if (type === 'local') socket = await connect(port, '127.0.0.1', signal);
    else {
      const answers = await dns.lookup(url.hostname, { family: 4, all: true });
      signal.throwIfAborted();
      if (!answers.length || !answers.every(a => isPublic(a.address))) throw new Error('Unsafe address');
      socket = await connect(port, answers[0].address, signal);
    }
    if (type === 'https') {
      const raw = socket;
      socket = tls.connect({ socket: raw, servername: url.hostname, rejectUnauthorized: true });
      raw.once('error', error => socket.destroy(error));
      await new Promise((resolve, reject) => {
        const abort = () => socket.destroy(new Error('Timed out'));
        signal.addEventListener('abort', abort, { once: true });
        socket.once('secureConnect', () => { signal.removeEventListener('abort', abort); resolve(); });
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('Closed')));
      });
    }
    try {
      return await new Promise((resolve, reject) => {
        const req = http.request({
          createConnection: () => socket, host: url.host, path, method: body ? 'POST' : 'GET', signal,
          setHost: false, maxHeaderSize: 8192,
          headers: {
            Host: url.host, Connection: 'close', ...headers,
            ...(body ? { 'Content-Length': body.length } : {})
          }
        }, res => {
          if (res.statusCode < 200 || res.statusCode > 299 || res.headers['content-encoding'] ||
              Number(res.headers['content-length']) > limit) {
            res.destroy();
            return reject(new Error('Unexpected response ' + res.statusCode));
          }
          const chunks = [];
          let size = 0;
          res.on('data', chunk => {
            size += chunk.length;
            if (size > limit) { res.destroy(); reject(new Error('Response too large')); }
            else chunks.push(chunk);
          });
          res.on('error', reject);
          res.on('end', () => res.complete ? resolve(Buffer.concat(chunks)) : reject(new Error('Incomplete')));
        });
        req.on('error', reject);
        req.end(body);
      });
    } finally { socket.destroy(); }
  };
}
