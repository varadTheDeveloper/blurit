import { readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createApp } from './app.js';
import { generateKey, identity, peerBaseUrl, pull, validOrigin } from './protocol.js';
import { openStore } from './storage.js';
import { gatewayRoute, newGatewayKey, openGateway } from './gateway.js';
import { mountExchange } from './exchange.js';
import { readBook } from './book-io.js';
import { loadMesh, meshRoutes } from './mesh.js';
import { createLinks } from './links.js';

const env = process.env;
const keyFile = env.RELAY_KEY || 'relay.pem';
const gatewayFile = env.GATEWAY_KEY || 'gateway.private.json';

function readPeers(self) {
  const peers = env.PEERS_FILE ? JSON.parse(readFileSync(env.PEERS_FILE, 'utf8')) : [];
  if (!Array.isArray(peers) || peers.length > 32) throw Error('Expected at most 32 peers');
  const origins = new Set([self]);
  for (const peer of peers) {
    if (!validOrigin(peer?.origin) || origins.has(peer.origin)) throw Error('Invalid or repeated peer');
    peerBaseUrl(peer.url);
    origins.add(peer.origin);
  }
  return peers;
}

async function start() {
  if (process.argv[2] === 'gateway-keygen') {
    const keys = await newGatewayKey();
    writeFileSync(gatewayFile, JSON.stringify(keys), { flag: 'wx', mode: 0o600 });
    console.log('Gateway public config:', Buffer.from(await (await openGateway(keys)).publicKeyConfig).toString('base64'));
    return;
  }
  if (process.argv[2] === 'keygen') {
    const pem = generateKey();
    writeFileSync(keyFile, pem, { flag: 'wx', mode: 0o600 });
    console.log('Public origin:', identity(pem).origin);
    return;
  }
  if (process.argv.length > 2) throw Error('Use node server.js [keygen]');
  const pem = readFileSync(keyFile, 'utf8');
  const signer = identity(pem);
  const mesh = await loadMesh();
  const auto = !!env.LINK_SEED || env.LINK_ACCEPT === '1';
  if (auto && (mesh?.doc.v !== 3 || mesh.book || env.ONION_ONLY))
    throw Error('Automatic links require a static open network');
  const token = env.ENTRY_TOKEN;
  if (!/^[a-f0-9]{64}$/.test(token ?? '') || token === env.ADMIN_KEY)
    throw Error('Invalid ENTRY_TOKEN. Use 32 random bytes in lowercase hex distinct from ADMIN_KEY.');
  const gateway = await openGateway(JSON.parse(readFileSync(gatewayFile, 'utf8')));
  if (mesh) {
    const self=mesh.doc.nodes.find(n=>n.origin===signer.origin);
    if (!self || self.config!==Buffer.from(await gateway.publicKeyConfig).toString('base64'))
      throw Error('Invalid directory membership or gateway key');
  }
  const peers = mesh ? mesh.doc.nodes.filter(n=>n.origin!==signer.origin) : readPeers(signer.origin);
  const adminKey = env.ADMIN_KEY;
  if (!/^[!-~]{32,256}$/.test(adminKey ?? '')) throw Error('Set a strong ADMIN_KEY (32–256 printable ASCII characters)');
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid port');
  const store = await openStore({
    origin: signer.origin,
    mesh:mesh && {...mesh.doc,fingerprint:mesh.fingerprint,auto},
    peers: peers.map(p => p.origin),
    sqlite: env.SQLITE_FILE,
    postgres: env.DATABASE_URL,
  });
  try {
    await store.sweep(Date.now());
    const federation=mesh && meshRoutes({doc:mesh.doc,store,origin:signer.origin,pem,managed:!!mesh.book,auto});
    const links=auto && createLinks({
      doc:mesh.doc, origin:signer.origin, seed:env.LINK_SEED, accept:env.LINK_ACCEPT==='1',
      blocked:(env.LINK_BLOCK || '').split(',').filter(Boolean),
      onChange:federation.setPeers
    });
    const privateGateway = gatewayRoute({gateway,token,store,signer,now:Date.now,directory:mesh?.doc,federation});
    const exchange=mesh?.book ? app=>mountExchange(app,()=>readBook(env.MANAGED_SITE)) : links ? app=>{
      links.mount(app);
      // The public reverse proxy does not forward this local diagnostics route.
      app.get('/relay/v3/status', (req, res) => {
        if (req.socket.remoteAddress !== '127.0.0.1') return res.sendStatus(403);
        res.json(links.status());
      });
    } : null;
    const app = createApp({ store, signer, adminKey, privateGateway, federation, exchange });
    const server = app.listen(port, '127.0.0.1');
    await once(server, 'listening');
    console.log('Listening on http://127.0.0.1:' + port, 'origin', signer.origin);
    let stopping = false;
    const timers = new Set();
    const active = new Set();
    // Each peer gets its own loop. An unavailable peer cannot block other peers.
    function schedule(label, job, interval) {
      async function tick() {
        if (stopping) return;
        const task = job().catch(() => console.warn(label, 'failed, will retry'));
        active.add(task);
        await task;
        active.delete(task);
        if (stopping) return;
        const timer = setTimeout(() => { timers.delete(timer); tick(); }, interval);
        timers.add(timer);
      }
      tick();
    }
    for (const peer of peers) schedule(peer.origin, () => federation ? federation.sync(peer) : pull(peer, store), 15000);
    if (links) {
      schedule('Link renewal',()=>links.tick(),10000);
      schedule('Direct feed sync',async()=>{
        const queue=links.peers();
        // Bound network I/O and snapshot memory on small machines.
        async function worker() {
          while(!stopping && queue.length) {
            const peer=queue.shift();
            try {
              const source = await federation.sync(peer);
              if (source === peer.origin) links.recordSync(peer);
            } catch { /* retry on the next poll */ }
          }
        }
        await Promise.all([worker(),worker(),worker()]);
      },15000);
    }
    schedule('Expiry cleanup', () => store.sweep(Date.now()), 60000);
    async function shutdown() {
      if (stopping) return;
      stopping = true;
      for (const t of timers) clearTimeout(t);
      await Promise.all([new Promise(resolve => server.close(resolve)), ...active]);
      await store.close();
    }
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => {
      shutdown().catch(() => { process.exitCode = 1; });
    });
  } catch (err) {
    await store.close();
    throw err;
  }
}

start().catch(err => {
  // PostgreSQL connection errors may contain private connection details.
  const message = err.code === 'EEXIST' ? 'Key file already exists. Refusing to overwrite it.'
    : err.code === 'ENOENT' ? 'Check RELAY_KEY and PEERS_FILE. Use npm run keygen for a new relay.'
    : err.code === 'EADDRINUSE' ? 'Port in use.'
    : /^(Set a strong|Invalid |Specify exactly|Database origin mismatch|Expected at most|Use node)/.test(err.message)
      ? err.message : 'Check database access, key format and peer configuration.';
  console.error('Startup failed.', message);
  process.exitCode = 1;
});
