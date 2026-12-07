# Blurit

A completely anonymous, text-only place to say whatever's on your mind.

> **Note:** the old blurit.org domain is no longer active. A new address is coming soon.

No accounts. No sign-up. No login.

No names. No profiles. No photos.

No likes. No replies. No follower counts.

Just one shared public feed that anyone can read.

Posts appear immediately and are never tied to an identity or profile.

If you see something illegal, threatening, abusive, or that doesn't belong here, click Report. Posts are automatically hidden once they receive enough community reports.

All posts automatically expire after 48 hours.

There is no delete button for regular users. Once you post, it becomes part of the shared public feed until it expires or is removed through community moderation.

That's Blurit — a simple place to share thoughts without building an online identity.

## What's in this repo

- [`ui/`](ui/) — the website: the feed at `/`, and about, FAQ, rules, privacy and blog pages under [`ui/about/`](ui/about/)
- [`worker/`](worker/) — the backend, a Cloudflare Worker that keeps posts in memory (no database server)
- [`functions/`](functions/) — small Cloudflare Pages functions that forward `/posts` and `/admin` to the Worker, and build `robots.txt` and `sitemap.xml`

Everything runs on one domain, so the site works on any address without code changes.

## Deploy on Cloudflare (free)

1. Deploy the backend Worker: see [`worker/README.md`](worker/README.md).
2. In the Cloudflare dashboard, create a **Pages** project connected to this repo, with no build command and `ui` as the output directory. The root [`wrangler.toml`](wrangler.toml) links it to the Worker.
3. To use your own domain, add it under the Pages project's **Custom domains**.

## Read more

- [FAQ](ui/about/faq.html)
- [Community rules](ui/about/rules.html)
- [Privacy — exactly what the server keeps](ui/about/privacy.html)
- [Blog](ui/about/blog/)

## License

MIT — see [LICENSE](LICENSE).
