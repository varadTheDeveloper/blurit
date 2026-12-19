import express from 'express';
import { createHmac, randomBytes, randomInt } from 'node:crypto';

const MAX_PENDING = 128;
const MAX_CLIENTS = 16384;
const MAX_RESPONSE = 64 * 1024;
const TIMEOUT = 12000;
const ROUTES = new Set(['/', '/app.js', '/style.css']);
const DIRECTORY = '/relay/v2/directory';

function validOrigin(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    if (url.origin !== value || url.username || url.password ||
        url.hostname.includes('*') || url.hostname.endsWith('.') ||
        url.hostname === 'onion' || url.hostname.endsWith('.onion') ||
        url.port === '0') return false;
    if (url.protocol === 'http:') {
      return url.hostname === '127.0.0.1' && url.port !== '';
    }
    if (url.protocol !== 'https:') return false;
    if (url.hostname.startsWith('[')) return true;
    return url.hostname.length <= 253 && url.hostname.split('.').every(
      label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
    );
  } catch {
    return false;
  }
}

function sameOrigin(req, origin) {
  const host = req.headers.host;
  if (!host || !/^https?:$/.test(`${req.protocol}:`)) return false;
  try {
    const url = new URL(`${req.protocol}://${host}`);
    return url.host === host && url.origin === origin;
  } catch {
    return false;
  }
}

function shuffle(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
}

async function readBounded(stream, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > limit) throw new Error('Body too large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, length);
}

export function createEntry({
  gateway, token, assets, localProxy = false,
  cooldownMs = 15000, batchMs = 5000, size, onionOnly = false, directory,
  frontendOrigins = []
}) {
  if (onionOnly && localProxy) throw new Error('Onion entry must not trust forwarded addresses');
  if (!Array.isArray(frontendOrigins) ||
      !Array.from(frontendOrigins).every(validOrigin)) {
    throw new TypeError('Invalid FRONTEND_ORIGINS');
  }
  if (!Number.isSafeInteger(size) || size < 1 ||
      !Number.isSafeInteger(cooldownMs) || cooldownMs < 0 ||
      !Number.isSafeInteger(batchMs) || batchMs < 0 ||
      batchMs > 2147483647) {
    throw new TypeError('Invalid entry configuration');
  }

  const app = express();
  const secret = randomBytes(32);
  const clients = new Map();
  const entries = onionOnly ? [] : (directory?.nodes.map(n => n.entry) ?? []);
  const allowedOrigins = new Set(onionOnly
    ? []
    : [...frontendOrigins, ...entries.filter(validOrigin)]);
  const publicDirectory = directory && directory.v!==3 && !onionOnly
    ? Buffer.from(JSON.stringify(directory))
    : null;
  let queue = [];
  let pending = 0;
  let allowance = 24;
  let lastRefill = performance.now();

  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', localProxy ? 'loopback' : false);
  app.set('query parser', false);

  function cleanup() {
    const now = Date.now();
    for (const [key, expiry] of clients) {
      if (expiry <= now) clients.delete(key);
    }
  }

  setInterval(cleanup, 15000).unref();

  function admit(ip) {
    // Tor presents all users on loopback. Use one process-wide token bucket
    // instead of linking clients by IP. This bounds load, not fairness.
    if (onionOnly) {
      const now = performance.now();
      allowance = Math.min(24, allowance + (now - lastRefill) * 0.002);
      lastRefill = now;
      if (allowance < 1) return false;
      allowance--;
      return true;
    }
    if (!cooldownMs) return true;
    const key = createHmac('sha256', secret).update(ip).digest('base64url');
    const now = Date.now();
    if (clients.get(key) > now) return false;
    if (clients.size >= MAX_CLIENTS && !clients.has(key)) return false;
    clients.set(key, now + cooldownMs);
    return true;
  }

  async function forward(body) {
    try {
      const response = await fetch(gateway, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(TIMEOUT),
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'message/ohttp-req'
        },
        body
      });

      if (response.status !== 200 ||
          response.headers.get('content-type')?.toLowerCase() !== 'message/ohttp-res' ||
          response.headers.has('content-encoding') ||
          Number(response.headers.get('content-length')) > MAX_RESPONSE) {
        await response.body?.cancel();
        return null;
      }

      return response.body
        ? await readBounded(response.body, MAX_RESPONSE)
        : Buffer.alloc(0);
    } catch {
      return null;
    }
  }

  async function flush() {
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    shuffle(batch);

    const results = await Promise.all(batch.map(item => forward(item.body)));
    for (let i = 0; i < batch.length; i++) {
      const { res } = batch[i];
      pending--;
      if (res.destroyed || res.writableEnded) continue;
      if (results[i] === null) {
        res.status(502).end();
      } else {
        res.setHeader('Content-Type', 'message/ohttp-res');
        res.setHeader('Content-Length', results[i].length);
        res.status(200).end(results[i]);
      }
    }
  }

  if (batchMs) setInterval(flush, batchMs).unref();

  app.use(async (req, res) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self' " + entries.join(' '),
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store, max-age=0',
      'Pragma': 'no-cache'
    });

    const path = req.originalUrl;
    const origin = req.headers.origin;
    const method = path === '/ohttp' ? 'POST'
      : path === DIRECTORY && publicDirectory ? 'GET' : null;
    const preflight = req.method === 'OPTIONS';
    const crossOrigin = origin !== undefined && !sameOrigin(req, origin);

    if (method && !onionOnly) res.vary('Origin');

    if (crossOrigin && (!method || !allowedOrigins.has(origin))) {
      return res.status(403).end();
    }

    if (preflight) {
      if (!method || onionOnly || origin === undefined ||
          !allowedOrigins.has(origin)) {
        return res.status(403).end();
      }
      res.vary('Access-Control-Request-Method');
      res.vary('Access-Control-Request-Headers');
      const requested = req.headers['access-control-request-headers'];
      if (req.headers['access-control-request-method'] !== method ||
          (requested !== undefined &&
           (method !== 'POST' || requested.trim().toLowerCase() !== 'content-type'))) {
        return res.status(403).end();
      }
    }

    if (method && (preflight || req.method === method) &&
        allowedOrigins.has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      if (preflight) {
        res.set('Access-Control-Allow-Methods', method);
        res.set('Access-Control-Max-Age', '0');
        if (method === 'POST') res.set('Access-Control-Allow-Headers', 'Content-Type');
      }
    }

    if (directory && Date.now() >= directory.expires) return res.status(503).end();
    if (preflight) return res.status(204).end();

    if (req.method === 'GET' && path === DIRECTORY && publicDirectory) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(publicDirectory);
    }

    if (req.method === 'GET' && ROUTES.has(path)) {
      const asset = assets.get(path);
      if (!asset) return res.status(404).end();
      res.setHeader('Content-Type', asset.type);
      return res.end(asset.body);
    }

    if (req.method !== 'POST' || path !== '/ohttp') {
      return res.status(404).end();
    }

    if (req.headers['content-type']?.toLowerCase() !== 'message/ohttp-req' ||
        req.headers['content-encoding'] !== undefined) {
      return res.status(415).end();
    }

    const length = req.headers['content-length'];
    if (length !== undefined && Number(length) !== size) {
      return res.status(400).end();
    }

    if (pending >= MAX_PENDING) return res.status(503).end();
    if (!admit(onionOnly ? null : req.ip || 'unknown')) return res.status(429).end();

    pending++;
    const timer = setTimeout(() => req.destroy(), TIMEOUT);
    timer.unref();
    try {
      const body = await readBounded(req, size);
      if (body.length !== size) throw new Error('Invalid body');
      queue.push({ body, res });
      if (!batchMs) void flush();
    } catch {
      pending--;
      if (!res.destroyed) res.status(400).end();
    } finally {
      clearTimeout(timer);
    }
  });

  app.use((_err, _req, res, _next) => {
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });

  return app;
}
