import { createHash, randomUUID, sign as edSign } from 'node:crypto';
import { readFile, open, rename, unlink, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { generateKey, identity } from './protocol.js';
import { directoryPayload, validateDraft, verifyDirectory, discover } from './directory.js';
import { resolveSeeds } from './dns-seeds.js';

const [command, ...args] = process.argv.slice(2);
const DAY = 86_400_000;
const fail = message => { throw new OperatorError(message); };
class OperatorError extends Error {}

async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function create(path, data) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

const encode = value => JSON.stringify(value, null, 2) + '\n';
const save = (path, value) => create(path, encode(value));
const payload = doc => Buffer.from(directoryPayload(doc));
const digest = doc => createHash('sha256').update(payload(doc)).digest('hex');

function show(doc) {
  const { network, version, issued, expires, nodes, signatures } = doc;
  console.log(encode({
    sha256: digest(doc), network, version,
    issued: new Date(issued).toISOString(),
    expires: new Date(expires).toISOString(),
    nodes, signers: signatures.map(vote => vote.key)
  }).trimEnd());
}

async function reserve(keyPath, doc, hash) {
  const journal = `${await realpath(keyPath)}.${doc.network}.${doc.version}.sha256`;
  try {
    await create(journal, hash + '\n');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (await readFile(journal, 'utf8') !== hash + '\n')
      fail('Conflicting or incomplete signing journal. Signing refused.');
  }
}

async function refresh(trust, input, path) {
  if (Array.isArray(input) && !input.length) fail('Explicit seeds required.');
  const cache = resolve(path);
  const lock = cache + '.lock';
  const temp = `${cache}.${randomUUID()}.tmp`;
  const handle = await open(lock, 'wx', 0o600);
  try {
    let current = null;
    try {
      current = await json(cache);
      if (!current) fail('Invalid cache.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const seeds = await resolveSeeds({ trust, current, seeds: input });
    const found = await discover({ trust, current, seeds });
    const next = await verifyDirectory(found, trust);
    if (current && (next.version < current.version ||
        (next.version === current.version && digest(next) !== digest(current))))
      fail('Cache rollback or version conflict.');
    await save(temp, next);
    await rename(temp, cache);
    show(next);
  } finally {
    await unlink(temp).catch(() => {});
    await handle.close();
    await unlink(lock);
  }
}

async function main() {
  const counts = new Map([
    ['keygen', 1], ['draft', 4], ['inspect', 2], ['sign', 4],
    ['verify', 2], ['discover', 3]
  ]);
  if (command === 'combine' ? args.length < 5 : counts.get(command) !== args.length)
    fail('Invalid arguments. Commands: keygen, draft, inspect, sign, combine, verify, discover.');
  const [a, b, c, d] = args;
  if (command === 'keygen') {
    const pem = await generateKey();
    const { origin } = await identity(pem);
    await create(a, pem);
    console.log(origin);
    return;
  }
  const trust = await json(a);
  const input = await json(b);
  if (command === 'discover') return refresh(trust, input, c);
  if (command === 'draft') {
    if (!/^[1-9]\d*$/.test(c) || !Number.isSafeInteger(Number(c)))
      fail('Invalid version.');
    const issued = Date.now();
    const doc = validateDraft({
      v: 2, network: trust.network, version: Number(c),
      issued, expires: issued + 6 * DAY, nodes: input, signatures: []
    }, trust);
    return save(d, doc);
  }
  if (command === 'verify') return show(await verifyDirectory(input, trust));
  const doc = validateDraft(input, trust);
  if (command === 'inspect') return show(doc);
  if (doc.signatures.length) fail('Expected an unsigned draft.');
  if (command === 'sign') {
    const hash = digest(doc);
    if (process.env.APPROVE_SHA256 !== hash)
      fail('APPROVE_SHA256 must exactly match the inspected digest.');
    const pem = await readFile(c, 'utf8');
    const { origin: key } = await identity(pem);
    if (!trust.keys.includes(key)) fail('Signing key is not pinned.');
    await reserve(c, doc, hash);
    validateDraft(doc, trust);
    const sig = edSign(null, payload(doc), pem).toString('base64url');
    return save(d, { key, sig });
  }
  const signatures = await Promise.all(args.slice(3).map(json));
  const signed = await verifyDirectory({ ...doc, signatures }, trust);
  await save(c, signed);
  show(signed);
}

main().catch(error => {
  const messages = {
    EEXIST: 'Output already exists or cache is locked.',
    ENOENT: 'Required file or directory missing.',
    EACCES: 'Permission denied.',
    EPERM: 'Operation denied.'
  };
  console.error(error instanceof OperatorError ? error.message :
    Object.hasOwn(messages, error.code) ? messages[error.code] :
    'Operation failed. Check inputs, trust, signatures and network availability.');
  process.exitCode = 1;
});
