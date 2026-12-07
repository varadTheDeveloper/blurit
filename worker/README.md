# blurit-api (Cloudflare Worker)

The backend. Replaces the old Express + Postgres `api/`. There is no database
server: one Durable Object keeps the whole feed in RAM.

| Route | What it does |
| --- | --- |
| `GET /posts?limit=&offset=` | Public feed, newest first |
| `GET /posts/latest` | `{ latestId }`, cheap check for new posts |
| `POST /posts` | `{ "text": "..." }`, 500 chars, no links, 1 post / 15 s per IP |
| `POST /posts/:id/report` | One report per IP per post, auto-hide at threshold |
| `GET /admin/posts` | Flagged posts (needs `X-Admin-Key`) |
| `POST /admin/posts/:id/purge` | Delete a post (needs `X-Admin-Key`) |

The Pages site forwards these routes here, so the browser only ever talks to
one domain.

## RAM only vs RAM + backup

`PERSIST` in `wrangler.toml`:

- `"false"` (default): pure RAM. Posts disappear when Cloudflare puts the
  object to sleep after it sits idle, and on every deploy.
- `"true"`: reads still come from RAM, but each write is also saved to the
  object's built-in SQLite, so posts survive sleep and deploys. Still no
  external database and still free.

IPs are used only for rate limiting and duplicate reports, kept in RAM, never
saved or returned.

## Deploy

```bash
cd worker
npm install
npx wrangler login
npx wrangler secret put ADMIN_KEY     # paste a long random string
npx wrangler deploy
```

## Limits

- One feed object handles all writes, which is plenty for Blurit's traffic.
- `MAX_POSTS` (10,000) caps memory; the oldest posts drop off first.
- The Workers Free plan has a daily request limit. The feed checks
  `/posts/latest` every 15 s (about 5,760 requests a day per open tab), so
  check Cloudflare's current free limits before launch.
