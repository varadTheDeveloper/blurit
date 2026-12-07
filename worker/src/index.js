// Blurit API on Cloudflare Workers.
//
// One Durable Object ("Feed") holds the whole public feed in RAM.
// Same endpoints as the old Express + Postgres server, so the frontend
// keeps working with only its API URL pointing here.
//
// PERSIST=false (default): posts live only in memory. They are lost when
//   Cloudflare evicts the object (after it sits idle) or on every deploy.
// PERSIST=true: every write is mirrored to the object's built-in SQLite
//   storage, and the feed is reloaded into RAM on wake-up. Reads still
//   come from RAM. No external database either way.
//
// IP addresses are used only for rate limiting and duplicate-report
// checks, kept only in RAM, never stored or returned.

import { DurableObject } from "cloudflare:workers";

const LINK_PATTERN = /(https?:\/\/|www\.)\S+/i;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MAX_BODY_BYTES = 10 * 1024;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
  "Access-Control-Max-Age": "86400",
};

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function intEnv(env, name, fallback) {
  const n = parseInt(env[name] ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function getConfig(env) {
  return {
    reportThreshold: intEnv(env, "REPORT_THRESHOLD", 1000),
    rateLimitMs: intEnv(env, "RATE_LIMIT_MS", 15000),
    expiryMs: intEnv(env, "POST_EXPIRY_HOURS", 48) * HOUR,
    maxPostLength: intEnv(env, "MAX_POST_LENGTH", 500),
    maxPosts: intEnv(env, "MAX_POSTS", 10000),
    feedCacheSeconds: intEnv(env, "FEED_CACHE_SECONDS", 2),
    persist: env.PERSIST === "true",
  };
}

function clampInt(value, fallback, min, max) {
  const n = parseInt(value ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function publicView(p) {
  return {
    id: p.id,
    text: p.text,
    created_at: new Date(p.createdAt).toISOString(),
    report_count: p.reportCount,
  };
}

// ---------------------------------------------------------------------------
// The feed: one instance for the whole site.
// ---------------------------------------------------------------------------
export class Feed extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.cfg = getConfig(env);
    this.posts = []; // newest first: { id, text, createdAt, reportCount, hidden }
    this.lastId = 0;
    this.lastPostByIp = new Map(); // ip -> last post time (RAM only)
    this.reportsByIp = new Map(); // ip -> Set of reported post ids (RAM only)
    this.reportsClearedAt = Date.now();

    ctx.blockConcurrencyWhile(async () => {
      if (this.cfg.persist) {
        const sql = ctx.storage.sql;
        sql.exec(`CREATE TABLE IF NOT EXISTS posts (
          id INTEGER PRIMARY KEY,
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          report_count INTEGER NOT NULL DEFAULT 0,
          hidden INTEGER NOT NULL DEFAULT 0
        )`);
        sql.exec("DELETE FROM posts WHERE created_at <= ?", Date.now() - this.cfg.expiryMs);
        this.posts = sql
          .exec("SELECT id, text, created_at, report_count, hidden FROM posts ORDER BY id DESC")
          .toArray()
          .map((r) => ({
            id: r.id,
            text: r.text,
            createdAt: r.created_at,
            reportCount: r.report_count,
            hidden: !!r.hidden,
          }));
        this.lastId = this.posts[0]?.id ?? 0;
      }
      if ((await ctx.storage.getAlarm()) === null) {
        await ctx.storage.setAlarm(Date.now() + HOUR);
      }
    });
  }

  // Time-based ids keep increasing even after the RAM is wiped, so the
  // frontend's "is there a newer post?" check still works after a restart.
  nextId() {
    this.lastId = Math.max(this.lastId + 1, Date.now());
    return this.lastId;
  }

  isVisible(p, now) {
    return !p.hidden && p.createdAt > now - this.cfg.expiryMs;
  }

  listPosts(limit, offset) {
    const now = Date.now();
    const out = [];
    let skipped = 0;
    for (const p of this.posts) {
      if (!this.isVisible(p, now)) continue;
      if (skipped < offset) {
        skipped++;
        continue;
      }
      out.push(publicView(p));
      if (out.length >= limit) break;
    }
    return out;
  }

  latestId() {
    const now = Date.now();
    for (const p of this.posts) if (this.isVisible(p, now)) return p.id;
    return 0;
  }

  createPost(text, ip) {
    const now = Date.now();
    const last = this.lastPostByIp.get(ip) || 0;
    if (now - last < this.cfg.rateLimitMs) {
      const waitSec = Math.ceil((this.cfg.rateLimitMs - (now - last)) / 1000);
      return { status: 429, body: { error: `wait ${waitSec}s before posting again` } };
    }

    const post = { id: this.nextId(), text, createdAt: now, reportCount: 0, hidden: false };
    this.posts.unshift(post);
    this.lastPostByIp.set(ip, now);

    let dropped = [];
    if (this.posts.length > this.cfg.maxPosts) dropped = this.posts.splice(this.cfg.maxPosts);

    if (this.cfg.persist) {
      const sql = this.ctx.storage.sql;
      sql.exec(
        "INSERT INTO posts (id, text, created_at, report_count, hidden) VALUES (?, ?, ?, 0, 0)",
        post.id,
        post.text,
        post.createdAt
      );
      for (const d of dropped) sql.exec("DELETE FROM posts WHERE id = ?", d.id);
    }

    return { status: 201, body: publicView(post) };
  }

  report(id, ip) {
    let reported = this.reportsByIp.get(ip);
    if (reported?.has(id)) return { status: 409, body: { error: "you already reported this post" } };

    const post = this.posts.find((p) => p.id === id);
    if (!post) return { status: 404, body: { error: "post not found" } };

    if (!reported) {
      reported = new Set();
      this.reportsByIp.set(ip, reported);
    }
    reported.add(id);

    post.reportCount += 1;
    post.hidden = post.reportCount >= this.cfg.reportThreshold;

    if (this.cfg.persist) {
      this.ctx.storage.sql.exec(
        "UPDATE posts SET report_count = ?, hidden = ? WHERE id = ?",
        post.reportCount,
        post.hidden ? 1 : 0,
        post.id
      );
    }

    return { status: 200, body: { id: post.id, report_count: post.reportCount, hidden: post.hidden } };
  }

  // Flagged posts, worst first, including ones already auto-hidden.
  adminList() {
    return this.posts
      .filter((p) => p.reportCount > 0)
      .sort((a, b) => b.reportCount - a.reportCount || b.createdAt - a.createdAt)
      .slice(0, 200)
      .map((p) => ({ ...publicView(p), hidden: p.hidden }));
  }

  purge(id) {
    this.posts = this.posts.filter((p) => p.id !== id);
    if (this.cfg.persist) this.ctx.storage.sql.exec("DELETE FROM posts WHERE id = ?", id);
    return { deleted: id };
  }

  // Runs hourly: drop expired posts and stale rate-limit entries,
  // and forget who reported what once a day.
  async alarm() {
    const now = Date.now();
    const cutoff = now - this.cfg.expiryMs;
    this.posts = this.posts.filter((p) => p.createdAt > cutoff);
    if (this.cfg.persist) this.ctx.storage.sql.exec("DELETE FROM posts WHERE created_at <= ?", cutoff);

    for (const [ip, t] of this.lastPostByIp) {
      if (now - t >= this.cfg.rateLimitMs) this.lastPostByIp.delete(ip);
    }
    if (now - this.reportsClearedAt >= DAY) {
      this.reportsByIp.clear();
      this.reportsClearedAt = now;
    }

    await this.ctx.storage.setAlarm(now + HOUR);
  }
}

// ---------------------------------------------------------------------------
// Edge cache for the public GET routes, so a burst of polling clients
// mostly hits Cloudflare's cache instead of the Durable Object.
// (The Cache API only works on a custom domain, not on *.workers.dev.)
// ---------------------------------------------------------------------------
async function cachedGet(request, ctx, seconds, produce) {
  const cache = caches.default;
  const key = new Request(request.url, { method: "GET" });

  if (seconds > 0) {
    const hit = await cache.match(key);
    if (hit) {
      const res = new Response(hit.body, hit);
      res.headers.set("Cache-Control", "no-store");
      return res;
    }
  }

  const body = JSON.stringify(await produce());
  if (seconds > 0) {
    const stored = new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${seconds}`, ...CORS_HEADERS },
    });
    ctx.waitUntil(cache.put(key, stored));
  }
  return new Response(body, {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS },
  });
}

function invalidateFeedCache(url, ctx) {
  const cache = caches.default;
  ctx.waitUntil(
    Promise.all([
      cache.delete(new Request(`${url.origin}/posts`)),
      cache.delete(new Request(`${url.origin}/posts/latest`)),
    ]).catch(() => {})
  );
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { error: json({ error: "request too large" }, 413) };
  try {
    return { data: raw ? JSON.parse(raw) : {} };
  } catch {
    return { error: json({ error: "invalid json" }, 400) };
  }
}

function isAdmin(request, env) {
  return Boolean(env.ADMIN_KEY) && request.headers.get("X-Admin-Key") === env.ADMIN_KEY;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;
    const cfg = getConfig(env);
    const feed = env.FEED.get(env.FEED.idFromName("global"));
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";

    try {
      if (method === "GET" && path === "/") {
        return json({ ok: true, service: "blurit-api" });
      }

      if (method === "GET" && path === "/posts") {
        const limit = clampInt(url.searchParams.get("limit"), 20, 1, 50);
        const offset = clampInt(url.searchParams.get("offset"), 0, 0, 1e6);
        return await cachedGet(request, ctx, cfg.feedCacheSeconds, () => feed.listPosts(limit, offset));
      }

      if (method === "GET" && path === "/posts/latest") {
        return await cachedGet(request, ctx, cfg.feedCacheSeconds, async () => ({
          latestId: await feed.latestId(),
        }));
      }

      if (method === "POST" && path === "/posts") {
        const { data, error } = await readJson(request);
        if (error) return error;

        const text = (data?.text ?? "").toString().trim();
        if (!text) return json({ error: "empty post" }, 400);
        if (text.length > cfg.maxPostLength) return json({ error: "too long" }, 400);
        if (LINK_PATTERN.test(text)) return json({ error: "links are not allowed" }, 400);

        const result = await feed.createPost(text, ip);
        if (result.status === 201) invalidateFeedCache(url, ctx);
        return json(result.body, result.status);
      }

      const reportMatch = path.match(/^\/posts\/(\d+)\/report$/);
      if (method === "POST" && reportMatch) {
        const id = Number(reportMatch[1]);
        if (!Number.isSafeInteger(id)) return json({ error: "invalid post id" }, 400);
        const result = await feed.report(id, ip);
        if (result.status === 200) invalidateFeedCache(url, ctx);
        return json(result.body, result.status);
      }

      // ---- admin-only routes (X-Admin-Key header required) ----
      if (path === "/admin/posts" || path.startsWith("/admin/")) {
        if (!isAdmin(request, env)) return json({ error: "forbidden" }, 403);

        if (method === "GET" && path === "/admin/posts") {
          return json(await feed.adminList());
        }

        const purgeMatch = path.match(/^\/admin\/posts\/(\d+)\/purge$/);
        if (method === "POST" && purgeMatch) {
          const result = await feed.purge(Number(purgeMatch[1]));
          invalidateFeedCache(url, ctx);
          return json(result);
        }
      }

      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: "server error" }, 500);
    }
  },
};
