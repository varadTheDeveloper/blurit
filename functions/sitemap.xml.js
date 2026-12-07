// Built per request so the URLs always use whatever domain the site is on.
const PAGES = [
  ["/", "2026-12-07"],
  ["/about/", "2026-10-02"],
  ["/about/faq.html", "2026-10-02"],
  ["/about/rules.html", "2026-10-02"],
  ["/about/privacy.html", "2026-10-02"],
  ["/about/blog/", "2026-10-02"],
  ["/about/blog/post-anonymously-without-an-account.html", "2026-10-02"],
];

export function onRequest({ request }) {
  const origin = new URL(request.url).origin;
  const urls = PAGES.map(
    ([path, lastmod]) => `<url><loc>${origin}${path}</loc><lastmod>${lastmod}</lastmod></url>`
  ).join("\n");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
  return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8" } });
}
