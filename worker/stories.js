/* ===========================
   drkl.net — /stories Worker route
   Public visitor feed used by stories.html.

   The handler has no Worker-specific imports, so it can be used two ways:

   Standalone (this repo): worker/index.js + wrangler.toml already wire it up:
     1. npx wrangler kv namespace create STORIES
     2. paste the printed id into wrangler.toml
     3. npm run worker:deploy

   Inside the existing groq-chat Worker (the one that serves /chat, /contact
   and /geo): add the STORIES binding and the route before the other routes:
          import { handleStories } from './stories.js';
          if (url.pathname === '/stories') return handleStories(request, env);

   CORS is left to the Worker's existing handling, the same way /contact is
   already called from drkl.net. If the Worker sets CORS per route instead of
   globally, add the headers in json() and handle OPTIONS.

   GET  /stories  -> { stories: [{ id, name, text, ts }] }  newest first
   POST /stories  -> { story: { id, name, text, ts } }       body: { name?, text }
   =========================== */

const PREFIX = 'story:';
const MAX_TEXT = 280;
const MAX_NAME = 24;
const LIST_LIMIT = 100;
const RATE_LIMIT = 10;                 // posts per IP per window
const RATE_WINDOW_SECONDS = 3600;

export async function handleStories(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method === 'GET') return listStories(env);
  if (request.method === 'POST') return addStory(request, env);
  return json({ error: 'method not allowed' }, 405);
}

async function listStories(env) {
  // Keys are zero-padded timestamps, so KV's lexicographic order is
  // chronological: take the tail for the newest stories.
  const listed = await env.STORIES.list({ prefix: PREFIX, limit: 1000 });
  const keys = listed.keys.slice(-LIST_LIMIT);
  const rows = await Promise.all(keys.map((key) => env.STORIES.get(key.name, 'json')));
  return json({ stories: rows.filter(Boolean) });
}

async function addStory(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const windowId = Math.floor(Date.now() / (RATE_WINDOW_SECONDS * 1000));
  const rateKey = `rl:${ip}:${windowId}`;

  const used = Number(await env.STORIES.get(rateKey)) || 0;
  if (used >= RATE_LIMIT) {
    return json({ error: 'too many posts from this connection — try again later' }, 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid JSON body' }, 400);
  }

  const text = clean(body && body.text, MAX_TEXT);
  const name = clean(body && body.name, MAX_NAME);
  if (text.length < 2) return json({ error: 'write at least 2 characters' }, 400);

  const story = { id: crypto.randomUUID(), name, text, ts: Date.now() };
  const key = PREFIX + String(story.ts).padStart(13, '0') + '-' + story.id;

  await env.STORIES.put(key, JSON.stringify(story));
  await env.STORIES.put(rateKey, String(used + 1), { expirationTtl: RATE_WINDOW_SECONDS * 2 });

  return json({ story }, 201);
}

function clean(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
