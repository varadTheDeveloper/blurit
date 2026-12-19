import express from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { normalizeText, TTL } from './protocol.js';

const MAX_IPS = 20000;
const MAX_REPORTS = 50000;
const ID = /^[0-9a-f]{64}$/;

function integer(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

function project({ id, text, created, origin }) {
  return { id, text, created_at: new Date(created).toISOString(), origin };
}

function fail(res, status, error) {
  return res.status(status).json({ error });
}

export function createApp({ store, signer, adminKey, now = Date.now, cooldownMs = 15000, reportThreshold = 1000, localProxy = false, privateGateway, federation, exchange }) {
  if (typeof adminKey !== 'string' || !adminKey.trim()) throw new TypeError('Missing admin key');
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) throw new TypeError('Invalid cooldown');
  if (!Number.isSafeInteger(reportThreshold) || reportThreshold < 1) throw new TypeError('Invalid report threshold');

  const app = express();
  const secret = randomBytes(32);
  const digest = value => createHmac('sha256', secret).update(value).digest();
  const expected = digest(adminKey);
  const cooldowns = new Map();
  const reports = new Map();
  let reportCount = 0;
  let nextSweep = 0;

  app.disable('x-powered-by');
  app.disable('etag');
  app.set('trust proxy', localProxy ? 'loopback' : false);
  app.set('query parser', 'simple');
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  function sweep(time) {
    if (time < nextSweep) return;
    nextSweep = time + 30000;
    for (const [key, until] of cooldowns) if (until <= time) cooldowns.delete(key);
    for (const [id, entry] of reports) if (entry.expires <= time) forget(id);
  }

  function forget(id) {
    const entry = reports.get(id);
    if (entry) reportCount -= entry.ips.size;
    reports.delete(id);
  }

  function throttle(action) {
    return (req, res, next) => {
      const time = now();
      sweep(time);
      const ip = digest(req.ip || 'unknown').toString('hex');
      res.locals.ipHash = ip;
      const key = action + ip;
      const until = cooldowns.get(key);
      if (until > time) {
        res.set('Retry-After', String(Math.ceil((until - time) / 1000)));
        return fail(res, 429, 'Rate limited');
      }
      if (cooldownMs && !cooldowns.has(key) && cooldowns.size >= MAX_IPS)
        return fail(res, 503, 'Busy');
      if (cooldownMs) cooldowns.set(key, time + cooldownMs);
      next();
    };
  }

  if(federation) {
    federation.mount(app);
    exchange?.(app);
    app.use('/relay/v1', (req,res)=>res.status(404).end());
  }
  app.get('/relay/v1/info', (req, res) => res.json({ v: 1, origin: signer.origin }));

  app.get('/relay/v1/changes', async (req, res) => {
    if (Object.keys(req.query).some(k => k !== 'after' && k !== 'limit'))
      return fail(res, 400, 'Unknown parameter');
    const after = integer(req.query.after, 0);
    const limit = integer(req.query.limit, 100, 1, 100);
    if (after === null || limit === null) return fail(res, 400, 'Invalid pagination');
    const events = await store.changes(after, limit, now());
    res.json({ v: 1, origin: signer.origin, events });
  });

  if (privateGateway) {
    app.use('/gateway', privateGateway);
    // Never offer browser clients a plaintext fallback.
    app.use('/posts', (req, res) => fail(res, 404, 'Not found'));
  }
  app.get('/posts', async (req, res) => {
    const limit = integer(req.query.limit, 20, 1, 100);
    const offset = integer(req.query.offset, 0);
    if (limit === null || offset === null) return fail(res, 400, 'Invalid pagination');
    const events = await store.feed(now(), limit, offset);
    res.json(events.map(project));
  });

  app.post('/posts', express.json({ limit: '8kb', inflate: false }), throttle('post'), async (req, res) => {
    if (!req.is('application/json')) return fail(res, 415, 'Expected JSON');
    const body = req.body;
    if (!body || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !Object.hasOwn(body, 'text') || typeof body.text !== 'string')
      return fail(res, 400, 'Invalid post');
    let text;
    try { text = normalizeText(body.text); }
    catch { return fail(res, 400, 'Invalid text'); }
    const event = await store.publish(seq => signer.post(text, now(), seq));
    res.status(201).json(project(event));
  });

  app.post('/posts/:id/report', throttle('report'), async (req, res) => {
    const { id } = req.params;
    if (!ID.test(id)) return fail(res, 400, 'Invalid id');
    const event = await store.get(id);
    const time = now();
    if (!event || event.kind !== 'post' || event.created + TTL <= time)
      return fail(res, 404, 'Post not found');
    const ip = res.locals.ipHash;
    const entry = reports.get(id) ?? { expires: event.created + TTL, ips: new Set() };
    if (!entry.ips.has(ip)) {
      if (reportCount >= MAX_REPORTS) return fail(res, 503, 'Busy');
      reports.set(id, entry);
      entry.ips.add(ip);
      reportCount++;
    }
    if (entry.ips.size >= reportThreshold) await store.hide(id, time);
    res.json({ count: entry.ips.size });
  });

  app.use('/admin', (req, res, next) => {
    const key = req.get('X-Admin-Key') ?? '';
    if (!timingSafeEqual(digest(key), expected)) return fail(res, 401, 'Unauthorized');
    next();
  });

  app.get('/admin/posts', async (req, res) => {
    const time = now();
    if (privateGateway) return res.json((await store.flagged(time)).map(project));
    sweep(time);
    const result = [];
    for (const [id, entry] of [...reports]) {
      const event = await store.get(id);
      if (event?.kind === 'post' && entry.expires > time)
        result.push({ ...project(event), count: entry.ips.size });
      else forget(id);
    }
    res.json(result);
  });

  app.post('/admin/posts/:id/purge', async (req, res) => {
    const { id } = req.params;
    if (!ID.test(id)) return fail(res, 400, 'Invalid id');
    const event = await store.get(id);
    const time = now();
    if (!event || event.kind !== 'post' || event.created + TTL <= time)
      return fail(res, 404, 'Post not found');
    const local = event.origin === signer.origin;
    const done = local
      ? await store.remove(id, (seq, old) => signer.remove(old, seq), time)
      : await store.hide(id, time);
    if (!done && local) return fail(res, 404, 'Post not found');
    forget(id);
    res.json({ scope: local ? 'origin' : 'local' });
  });

  app.use((req, res) => fail(res, 404, 'Not found'));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.too.large') return fail(res, 413, 'Body too large');
    if (err.status === 415) return fail(res, 415, 'Unsupported media type');
    if (err.status === 400) return fail(res, 400, 'Invalid request');
    return fail(res, 500, 'Internal server error');
  });
  return app;
}
