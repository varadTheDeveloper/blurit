// /admin/posts, /admin/posts/:id/purge → blurit-api Worker
// (only these; the admin page itself is the static /admin.html, served at /admin)
// Forwarded to the blurit-api Worker through the "API" service binding
// (see wrangler.toml at the repo root).
export function onRequest({ request, env }) {
  if (!env.API) {
    return new Response(JSON.stringify({ error: "api not connected" }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  return env.API.fetch(request);
}
