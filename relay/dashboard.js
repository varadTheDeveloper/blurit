import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateBook } from './peer-book.js';

const host = '127.0.0.1';

const css = `
*{box-sizing:border-box}
body{margin:0;background:#f6f6ef;color:#111;font:13px/1.55 Verdana,Geneva,sans-serif;overflow-wrap:anywhere}
header{background:#ff6600;padding:6px 10px;display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
header strong{font-size:15px}
header span{font-size:12px}
main{max-width:800px;margin:auto;padding:12px 10px 48px}
h1,h2,h3,p{margin:0 0 8px}
h1{font-size:17px}
h2{font-size:15px;margin-top:20px}
h3{font-size:13px}
section,article{min-width:0}
.panel{border:1px solid #ccc;padding:12px;margin:12px 0}
article{padding:12px 0;border-bottom:1px solid #d8d8d0}
.row{display:flex;align-items:baseline;justify-content:space-between;gap:6px;flex-wrap:wrap}
dl{display:grid;grid-template-columns:145px minmax(0,1fr);gap:4px 10px;margin:8px 0}
dt,.muted,footer{color:#595953;font-size:12px}
dd{margin:0;min-width:0}
code{font:12px/1.6 monospace;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.command{display:block;background:#fff;border:1px solid #ddd;padding:5px 8px;margin:5px 0;user-select:all}
.mode{background:#ffe2cc;border:1px solid #e8b792;padding:1px 7px;font-weight:bold;font-size:11px}
.warn{color:#a42600;font-weight:bold}
.good{color:#17651b}
summary{cursor:pointer;width:fit-content;font-size:12px}
details{margin-top:8px}
footer{margin-top:20px;border-top:1px solid #ccc;padding-top:10px}
@media(max-width:500px){
dl{grid-template-columns:minmax(0,1fr);gap:0}
dd{margin-bottom:7px}
.panel{padding:9px}
header{align-items:flex-start}
}
@media(prefers-color-scheme:dark){
body{background:#111;color:#eee}
header{color:#111}
.panel,article,footer,.command{border-color:#444}
.command{background:#1b1b1b}
dt,.muted,footer{color:#bbb}
.mode{background:#432512;color:#ffd2b2;border-color:#93542c}
.warn{color:#ffac96}
.good{color:#aadc97}
}
`;

const styleHash = createHash('sha256').update(css).digest('base64');

const headers = {
  'Content-Security-Policy': [
    "default-src 'none'",
    `style-src 'sha256-${styleHash}'`,
    "script-src 'none'",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'"
  ].join('; '),
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  'Pragma': 'no-cache',
  'Expires': '0',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-DNS-Prefetch-Control': 'off',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

function escape(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

function timestamp(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
    : 'unavailable';
}

function invitationInfo(invite, now) {
  const expired = invite.expires <= now;
  const warning = expired || invite.status === 'revoked';
  return `<dt>Status</dt><dd class="${warning ? 'warn' : 'good'}">${escape(invite.status)}${expired ? ' · expired' : ''}</dd>
<dt>Expires</dt><dd>${timestamp(invite.expires)}</dd>
<dt>Public sharing</dt><dd>${invite.share === true ? 'opted in' : 'off'}</dd>
<dt>Revision</dt><dd>${escape(invite.revision)}</dd>`;
}

function commands({ invite, mode }, now) {
  const origin = invite.card.origin;
  if (typeof origin !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,255}$/.test(origin)) {
    return '<p class="muted">Command unavailable for this key format.</p>';
  }

  const actions = [];
  if (mode === 'block') {
    actions.push('unblock');
  } else if (mode !== 'revoked' && invite.status === 'active') {
    if (mode === 'follow') actions.push('unfollow');
    else if (invite.expires > now) actions.push('follow');
    if (mode !== 'mute') actions.push('mute');
    if (mode !== 'ignore') actions.push('ignore');
    actions.push('block');
  } else {
    actions.push('block');
  }

  return `<details><summary>CLI commands</summary>
${actions.map(action => `<code class="command">node blurit.js ${action} DIR ${escape(origin)}</code>`).join('\n')}
</details>`;
}

function peerRow(peer, now) {
  const { invite, mode, checked, ok } = peer;
  const health = checked === 0
    ? 'unknown'
    : `<span class="${ok ? 'good' : 'warn'}">${ok ? 'ok' : 'failed'}</span> · ${timestamp(checked)}`;

  return `<article>
<div class="row"><h3>${escape(invite.card.url)}</h3><span class="mode">${escape(mode)}</span></div>
<dl>
<dt>Origin</dt><dd><code>${escape(invite.card.origin)}</code></dd>
${invitationInfo(invite, now)}
<dt>Last check</dt><dd>${health}</dd>
</dl>
${commands(peer, now)}
</article>`;
}

function render(book, now) {
  const { self, peers } = book;
  const fingerprint = createHash('sha256').update(self.sig, 'utf8').digest('hex');
  const candidates = peers.filter(peer => peer.mode === 'candidate');
  const others = peers.filter(peer => peer.mode !== 'candidate');
  const following = peers.filter(peer =>
    peer.mode === 'follow' &&
    peer.invite.status === 'active' &&
    peer.invite.expires > now
  ).length;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>blurit · peer dashboard</title>
<style>${css}</style>
</head>
<body>
<header><strong>blurit</strong><span>operator dashboard · read-only</span></header>
<main>
<h1>Peer network</h1>
<p class="muted">Local snapshot · ${timestamp(now)}</p>
<section class="panel">
<h2>Own invitation</h2>
<dl>
<dt>Network</dt><dd><code>${escape(book.network)}</code></dd>
<dt>Transport</dt><dd>${book.local ? 'local loopback' : 'public HTTPS'}</dd>
<dt>Board</dt><dd>${escape(self.card.url)}</dd>
<dt>Origin</dt><dd><code>${escape(self.card.origin)}</code></dd>
<dt>Invitation fingerprint</dt><dd><code>SHA-256 ${fingerprint}</code></dd>
${invitationInfo(self, now)}
</dl>
</section>
<section>
<h2>Operator commands</h2>
<p>Replace <code>DIR</code> with your board directory in your terminal. Reload this page after making changes.</p>
<code class="command">node blurit.js poll DIR</code>
<p class="muted">Polling checks followed peers. This dashboard never contacts peers or changes your book.</p>
</section>
<section>
<h2>Candidates (${candidates.length})</h2>
<p class="muted">Review each origin before following. Discovery alone grants no trust.</p>
${candidates.map(peer => peerRow(peer, now)).join('\n') || '<p class="muted">No candidates.</p>'}
</section>
<section>
<h2>Other peers (${others.length})</h2>
<p class="muted">${following} actively followed · ${peers.length} total peers</p>
${others.map(peer => peerRow(peer, now)).join('\n') || '<p class="muted">No other peers.</p>'}
</section>
<footer>Health reflects the last recorded check. Unblocking returns a peer to candidate mode. Keep this dashboard address private.</footer>
</main>
</body>
</html>`;
}

async function main() {
  if (process.argv.length !== 3 || !process.argv[2]) {
    console.error('Usage: node dashboard.js DIR');
    process.exitCode = 1;
    return;
  }

  const filename = join(resolve(process.argv[2]), 'peers.json');

  async function load(now) {
    return validateBook(JSON.parse(await readFile(filename, 'utf8')), now);
  }

  await load(Date.now());

  const capability = `/${randomBytes(32).toString('base64url')}`;
  let authority;

  const server = createServer(async (req, res) => {
    function send(status, body, type = 'text/plain') {
      res.writeHead(status, {
        ...headers,
        'Content-Type': `${type}; charset=utf-8`,
        'Content-Length': Buffer.byteLength(body)
      });
      res.end(body);
    }

    if (
      req.headersDistinct.host?.length !== 1 ||
      req.headers.host !== authority ||
      req.url !== capability ||
      req.method !== 'GET' ||
      (req.headers['sec-fetch-site'] &&
        !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))
    ) {
      send(404, 'Not found.');
      return;
    }

    try {
      const now = Date.now();
      const book = await load(now);
      send(200, render(book, now), 'text/html');
    } catch {
      send(503, 'Peer book unavailable or invalid.');
    }
  });

  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 2000;
  server.maxConnections = 32;

  server.on('error', () => {
    console.error('Unable to serve the local dashboard.');
    process.exitCode = 1;
  });

  server.listen(0, host, () => {
    authority = `${host}:${server.address().port}`;
    console.log(`http://${authority}${capability}`);
  });
}

main().catch(() => {
  console.error('Unable to read or validate peers.json.');
  process.exitCode = 1;
});
