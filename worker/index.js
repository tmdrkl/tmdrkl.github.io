/* ===========================
   drkl.net — stories Worker entry

   Standalone Worker for the public stories feed. Deploy it on its own:

     npx wrangler kv namespace create STORIES   # once, paste the id below
     npm run worker:deploy

   or run it locally on http://127.0.0.1:8788 and point the page at it with
   `window.DRKL_STORIES_API = 'http://127.0.0.1:8788/stories'`.

   Routes:
     GET  /stories  -> { stories: [...] }   newest first
     POST /stories  -> { story }            { name?, text }
     GET  /health   -> { ok, kv }
   `/` is treated as `/stories` so the bare worker URL works too.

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

    if (path === '/stories' || path === '/') {
      return withCors(await handleStories(request, env));
    }

    if (path === '/health') {
      return withCors(json({ ok: true, kv: Boolean(env && env.STORIES) }, 200));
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
