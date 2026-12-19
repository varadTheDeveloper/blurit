// Signed releases. The signature covers every file, so a copy from any mirror
// or node can be checked without trusting GitHub or whoever passed it on.
//
//   node release.js keygen            create the release key (project owner, once)
//   node release.js sign VERSION      write RELEASE.json
//   node release.js verify [KEY]      check this folder against RELEASE.json
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode, exact, publicKey, randomBytes, sign, verified } from './core.js';
import { fingerprints, loadPage } from './page.js';

const root = dirname(fileURLToPath(import.meta.url));
const keyFile = process.env.BLURIT_RELEASE_KEY || join(homedir(), '.blurit', 'release.key');
const pinned = join(root, 'release.pub');
const SKIP = new Set(['node_modules', 'data', 'RELEASE.json']);

export function listFiles(dir = root, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).filter(f => prefix || !SKIP.has(f.name))
    .flatMap(f => f.isDirectory() ? listFiles(join(dir, f.name), prefix + f.name + '/') : [prefix + f.name]).sort();
}
export const hashes = (dir = root) => Object.fromEntries(listFiles(dir)
  .map(name => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));

const body = r => ['blurit/5/release', r.version, Object.entries(r.files), Object.entries(r.page)];
export const signRelease = (secret, version, files, page) => {
  const release = { v: 1, version, files, page };
  return { ...release, sig: sign(secret, ...body(release)) };
};
export function problems(release, key, files, page) {
  exact(release, ['v', 'version', 'files', 'page', 'sig']);
  if (!verified(key, release.sig, ...body(release))) return ['The signature is not valid for this key'];
  const found = [];
  for (const [label, want, have] of [['file', release.files, files], ['page', release.page, page]]) {
    for (const name of new Set([...Object.keys(want), ...Object.keys(have)])) {
      if (!Object.hasOwn(have, name)) found.push(`${label} missing: ${name}`);
      else if (!Object.hasOwn(want, name)) found.push(`${label} not part of the release: ${name}`);
      else if (want[name] !== have[name]) found.push(`${label} changed: ${name}`);
    }
  }
  return found;
}

async function main([command, value]) {
  if (command === 'keygen') {
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    const secret = randomBytes(32);
    writeFileSync(keyFile, encode(secret), { flag: 'wx', mode: 0o600 });
    writeFileSync(pinned, publicKey(secret) + '\n');
    return console.log(`Release key saved to ${keyFile}\nBack it up offline. Never share or commit it.\nPublic key: ${publicKey(secret)}`);
  }
  if (command === 'sign') {
    if (!/^\d+\.\d+\.\d+$/.test(value ?? '')) throw new Error('Usage: sign VERSION');
    const secret = new Uint8Array(Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64url'));
    if (publicKey(secret) !== readFileSync(pinned, 'utf8').trim()) throw new Error('This key does not match release.pub');
    const release = signRelease(secret, value, hashes(), fingerprints(await loadPage()));
    writeFileSync(join(root, 'RELEASE.json'), JSON.stringify(release, null, 1) + '\n');
    return console.log(`Signed version ${value}`);
  }
  if (command === 'verify') {
    if (!existsSync(join(root, 'RELEASE.json'))) throw new Error('RELEASE.json is missing');
    const key = value ?? readFileSync(pinned, 'utf8').trim();
    const release = JSON.parse(readFileSync(join(root, 'RELEASE.json'), 'utf8'));
    const found = problems(release, key, hashes(), fingerprints(await loadPage()));
    if (found.length) throw new Error('Do not run this copy.\n' + found.join('\n'));
    console.log(`Genuine Blurit ${release.version}, signed by ${key}`);
    if (!value) console.log('Compare that key with one you got from somewhere else. A fake copy could bring its own.');
    return;
  }
  throw new Error('Use keygen, sign VERSION or verify [KEY]');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1); });
