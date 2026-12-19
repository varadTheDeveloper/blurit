import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { createEntry } from './entry.js';
import { peerBaseUrl } from './protocol.js';
import { fileURLToPath } from 'node:url';
import { siteProfile } from './site-profile.js';
import { loadMesh } from './mesh.js';

const env = process.env;
const frontendOrigins = !env.FRONTEND_ORIGINS
  ? []
  : env.FRONTEND_ORIGINS.split(',');
const mesh = await loadMesh();
const gateway = new URL('/gateway', peerBaseUrl(env.PUBLISHER_URL)).href;
const token = env.ENTRY_TOKEN;
if (!/^[a-f0-9]{64}$/.test(token ?? '')) throw Error('Invalid ENTRY_TOKEN');
const config = env.PUBLIC_CONFIG;
const member = mesh?.doc.nodes.find(
  n => n.url === new URL(gateway).origin && n.config === config
);
if (mesh && !member) throw Error('Publisher or public key missing from directory');
const routes = mesh?.book ? await siteProfile(mesh.book) : mesh ? {
  directory: mesh.doc,
  trust: mesh.trust,
  preferred: member.entry,
  onion: env.ONION_ONLY === '1',
  readPeers: mesh.doc.v === 3 && env.LINK_READS === '1'
} : null;
if (typeof config !== 'string' || Buffer.from(config, 'base64').length !== 76 ||
    Buffer.from(config, 'base64').toString('base64') !== config) {
  throw Error('Invalid PUBLIC_CONFIG');
}
const bundled = await build({
  entryPoints: [fileURLToPath(new URL('ui.js', import.meta.url))],
  bundle: true,
  write: false,
  minify: true,
  platform: 'browser',
  define: {
    __PUBLIC_CONFIG__: JSON.stringify(config),
    __NETWORK__: JSON.stringify(routes)
  }
});
const assets = new Map([
  ['/', { type: 'text/html; charset=utf-8', body: readFileSync(new URL('index.html', import.meta.url)) }],
  ['/style.css', { type: 'text/css', body: readFileSync(new URL('style.css', import.meta.url)) }],
  ['/app.js', { type: 'text/javascript', body: bundled.outputFiles[0].contents }]
]);
const app = createEntry({
  assets,
  token,
  gateway: mesh?.book ? 'http://127.0.0.1:' + Number(env.MANAGED_PORT) + '/gateway'
    : env.LOCAL_GATEWAY === '1' && mesh?.doc.v === 3 ? 'http://127.0.0.1:8787/gateway' : gateway,
  size: 4224,
  localProxy: env.LOCAL_PROXY === '1',
  onionOnly: env.ONION_ONLY === '1',
  directory: routes?.directory,
  frontendOrigins
});
const port = Number(env.ENTRY_PORT || 8790);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid entry port');
app.listen(port, '127.0.0.1', () => console.log('Entry listening on http://127.0.0.1:' + port));
