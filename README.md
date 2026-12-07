# Blurit

**A free, open-source, privacy-first place to say whatever's on your mind.**

Blurit is a completely anonymous, text-only public board. It is a
non-commercial community project: no ads, no tracking, no data to sell, and
all of its code is public under the MIT license.

- **Live site:** https://blurit-4tp.pages.dev
- **New home:** `blurit.eu.org` (coming soon; the old blurit.org domain is no longer active)

## How it works

No accounts. No sign-up. No login.

No names. No profiles. No photos.

No likes. No replies. No follower counts.

Just one shared public feed that anyone can read.

Posts appear immediately and are never tied to an identity or profile.

All posts automatically expire after 48 hours.

There is no delete button for regular users. Once you post, it becomes part of the shared public feed until it expires or is removed through community moderation.

## Privacy by design

Blurit is built to know as little about you as possible:

- **No accounts and no cookies.** There is nothing to log in to and nothing that follows you around.
- **No analytics and no third-party scripts.** The feed loads only its own code.
- **Only the post is stored:** its text, the time it was posted and how many times it was reported. Nothing else.
- **IP addresses are never stored.** They are held briefly in memory only to stop spam (one post every 15 seconds) and to stop the same person reporting a post twice, then thrown away.
- **Everything expires.** Posts are deleted after 48 hours.
- **Open source, so you can check.** Every claim above can be verified in this repository.

Blurit is hosted on Cloudflare, which, like any hosting provider, may keep its own network logs. Blurit does not use those logs to identify anyone. See the [privacy page](ui/about/privacy.html) for the full details.

## Keeping it safe

If you see something illegal, threatening, abusive, or that doesn't belong here, click **Report**. Posts are automatically hidden once they receive enough community reports, and the maintainer can remove illegal content immediately. See the [community rules](ui/about/rules.html).

## Free and open source

Blurit is free software under the [MIT license](LICENSE). You can read the
code, run your own copy, and suggest changes. Issues and pull requests are
welcome on [GitHub](https://github.com/varadTheDeveloper/blurit/issues).

### What's in this repo

- [`ui/`](ui/) — the website: the feed at `/`, and about, FAQ, rules, privacy and blog pages under [`ui/about/`](ui/about/)
- [`worker/`](worker/) — the backend, a Cloudflare Worker that keeps posts in memory (no database server)
- [`functions/`](functions/) — small Cloudflare Pages functions that forward `/posts` and `/admin` to the Worker, and build `robots.txt` and `sitemap.xml`

Everything runs on one domain, so the site works on any address without code changes.

### Run your own copy (free on Cloudflare)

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
