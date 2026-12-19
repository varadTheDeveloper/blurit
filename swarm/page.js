// Builds the page. app.js holds no settings, so every node running a given
// version serves identical bytes and anyone can compare them.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = name => fileURLToPath(new URL('web/' + name, import.meta.url));
const text = name => readFileSync(path(name), 'utf8').replaceAll('\r\n', '\n');
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function loadPage() {
  const result = await build({
    entryPoints: [path('app.js')], bundle: true, write: false, minify: true,
    platform: 'browser', format: 'iife', target: 'es2022', legalComments: 'none', charset: 'ascii'
  });
  return new Map([
    ['/', { type: 'text/html; charset=utf-8', body: Buffer.from(text('index.html')) }],
    ['/app.js', { type: 'text/javascript; charset=utf-8', body: Buffer.from(result.outputFiles[0].contents) }],
    ['/style.css', { type: 'text/css; charset=utf-8', body: Buffer.from(text('style.css')) }]
  ]);
}
export const fingerprints = files => Object.fromEntries([...files].map(([p, f]) => [p, digest(f.body)]));

// One self-contained file. Saved locally, its code can no longer be changed by
// whichever node it talks to.
export function portable(files, { entry, net, anchors }) {
  const js = files.get('/app.js').body.toString('utf8');
  const css = files.get('/style.css').body.toString('utf8');
  if (/<\/script/i.test(js)) throw new Error('Cannot inline script');
  const hash = value => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
  const policy = `default-src 'none'; script-src ${hash(js)}; style-src ${hash(css)}; connect-src ${entry}; base-uri 'none'; form-action 'none'`;
  const settings = JSON.stringify({ entry, net, anchors }).replaceAll('"', '&quot;');
  return files.get('/').body.toString('utf8')
    .replace('<meta name="blurit" content="">', () =>
      `<meta http-equiv="Content-Security-Policy" content="${policy}">\n<meta name="blurit" content="${settings}">`)
    .replace('<link rel="stylesheet" href="/style.css">', () => `<style>${css}</style>`)
    .replace('<script defer src="/app.js"></script>\n', '')
    .replace('</body>', () => `<script>${js}</script>\n</body>`);
}
