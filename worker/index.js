/* ===========================
   drkl.net — stories Worker entry

   Standalone Worker for the public stories feed. Deploy it on its own:

     npx wrangler kv namespace create STORIES   # once, paste the id in wrangler.toml
     npm run worker:dev                         # site + feed on :8788
     npm run worker:deploy

   The static files are attached as assets (see wrangler.toml), so the dev
   server serves stories.html and /stories from one origin. Without an assets
   binding the Worker is API-only and `/` answers like `/stories`.

   Routes:
     GET  /stories  -> { stories: [...] }   newest first
     POST /stories  -> { story }            { name?, text }
     GET  /health   -> { ok, kv }
     *              -> static asset, else JSON 404

   CORS: the feed is public and writes are rate limited per IP, so any origin
   may read and post.
   =========================== */

import { handleStories } from './stories.js';

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return withCors(new Response(null, { status: 204 }));
    }

    const path = normalizePath(new URL(request.url).pathname);

    if (path === '/stories') {
      return withCors(await handleStories(request, env));
    }

    if (path === '/health') {
      return withCors(json({ ok: true, kv: Boolean(env && env.STORIES) }, 200));
    }

    const assets = env && env.ASSETS;
    if (assets) {
      const asset = await assets.fetch(
        path === '/' ? new Request(new URL('/index.html', request.url), request) : request,
      );
      if (asset.status !== 404) return asset;
    } else if (path === '/') {
      return withCors(await handleStories(request, env));
    }

    return withCors(json({ error: 'not found' }, 404));
  },
};

function normalizePath(pathname) {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function withCors(response) {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Accept');
  headers.set('Access-Control-Max-Age', '86400');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
