import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { verifyDirectory } from './directory.js';

const MAX_SEEDS = 16;
const MAX_NAMES = 8;
const MAX_RECORDS = 32;
const MAX_CHUNKS = 8;
const MAX_LENGTH = 512;
const TIMEOUT = 2000;
const PREFIX = 'blurit-v2=';

function check(ok) {
  if (!ok) throw new Error('Invalid seed configuration.');
}

function list(values, max) {
  check(Array.isArray(values) && values.length <= max);
  check(Reflect.ownKeys(values).length === values.length + 1);
  for (let i = 0; i < values.length; i++) {
    const d = Object.getOwnPropertyDescriptor(values, i);
    check(d?.enumerable && Object.hasOwn(d, 'value') && typeof d.value === 'string');
  }
  return Array.from(values);
}

function hostname(name) {
  check(name.length <= 253 && name.includes('.') && !isIP(name));
  check(name.split('.').every(label =>
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)));
  check(/^[a-zA-Z]/.test(name.split('.').at(-1)));
  const lower = name.toLowerCase();
  check(!lower.endsWith('.onion') && !lower.endsWith('.localhost'));
  check(new URL(`https://${lower}`).hostname === lower);
  return lower;
}

function address(value) {
  const u = new URL(value);
  const local = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value);
  check(u.origin === value && (local ||
    (u.protocol === 'https:' && !/\.onion\.?$/.test(u.hostname))));
  return local;
}

export function parseSeeds(input) {
  let urls, dns;
  if (Array.isArray(input)) {
    urls = list(input, MAX_SEEDS);
    dns = [];
  } else {
    check(input !== null && typeof input === 'object');
    const proto = Object.getPrototypeOf(input);
    check(proto === Object.prototype || proto === null);
    check(Reflect.ownKeys(input).length === 2);
    for (const key of ['urls', 'dns']) {
      const d = Object.getOwnPropertyDescriptor(input, key);
      check(d?.enumerable && Object.hasOwn(d, 'value'));
    }
    urls = list(input.urls, MAX_SEEDS);
    dns = list(input.dns, MAX_NAMES).map(hostname);
  }
  check(urls.length + dns.length > 0);
  check(new Set(urls).size === urls.length);
  check(new Set(dns).size === dns.length);
  let local;
  for (const url of urls) {
    const test = address(url);
    local ??= test;
    check(test === local);
  }
  return { urls, dns };
}

function records(answer, allowed) {
  if (!Array.isArray(answer)) return [];
  const result = [];
  for (const chunks of answer.slice(0, MAX_RECORDS)) {
    if (!Array.isArray(chunks) || !chunks.length || chunks.length > MAX_CHUNKS)
      continue;
    let text = '';
    for (const chunk of chunks) {
      if (typeof chunk !== 'string' || chunk.length > 255 ||
          text.length + chunk.length > MAX_LENGTH || /[^\x21-\x7e]/.test(chunk)) {
        text = '';
        break;
      }
      text += chunk;
    }
    if (!text.startsWith(PREFIX)) continue;
    const url = text.slice(PREFIX.length);
    if (!allowed.has(url)) continue;
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' || u.origin !== url) continue;
      hostname(u.hostname);
      result.push(url);
    } catch {
      // Ignore malformed or unsupported TXT records independently.
    }
  }
  return result;
}

async function lookup(name, allowed, createResolver, timeout) {
  let resolver, timer;
  try {
    resolver = createResolver();
    const answer = await Promise.race([
      resolver.resolveTxt(`${name}.`),
      new Promise(resolve => {
        timer = setTimeout(resolve, timeout, []);
      })
    ]);
    return records(answer, allowed);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    try {
      resolver?.cancel();
    } catch {
      // Cancellation must not interfere with manual fallback.
    }
  }
}

export async function resolveSeeds({
  trust, current = null, seeds,
  createResolver = () => new Resolver({ timeout: TIMEOUT, tries: 1 }),
  timeout = TIMEOUT
}) {
  const { urls, dns } = parseSeeds(seeds);
  if (!dns.length) return urls;
  if (current === null) {
    if (!urls.length) throw new Error('Explicit seeds or a signed directory required.');
    return urls;
  }

  check(Number.isSafeInteger(current.issued) && current.issued <= Date.now());
  const prior = await verifyDirectory(current, trust, current.issued);
  if (urls.length === MAX_SEEDS || urls[0]?.startsWith('http:')) return urls;

  const allowed = new Set(prior.nodes.map(node => node.url)
    .filter(url => url.startsWith('https:')));
  if (!allowed.size) return urls;
  check(Number.isInteger(timeout) && timeout > 0 && timeout <= TIMEOUT);

  const answers = await Promise.all(
    dns.map(name => lookup(name, allowed, createResolver, timeout)));
  const result = new Set(urls);
  for (const answer of answers) {
    for (const url of answer) {
      if (result.size === MAX_SEEDS) return [...result];
      result.add(url);
    }
  }
  return [...result];
}
