import test from 'node:test';
import assert from 'node:assert/strict';

import { handleStories } from './stories.js';
import worker from './index.js';

function makeEnv() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    STORIES: {
      async list({ prefix = '', limit = 1000 } = {}) {
        const keys = [...store.keys()]
          .filter((key) => key.startsWith(prefix))
          .sort()
          .slice(0, limit)
          .map((name) => ({ name }));
        return { keys, list_complete: true };
      },
      async get(key, type) {
        if (!store.has(key)) return null;
        const value = store.get(key);
        return type === 'json' ? JSON.parse(value) : value;
      },
      async put(key, value, options) {
        puts.push({ key, value, options });
        store.set(key, value);
      },
    },
  };
}

function post(body, init = {}) {
  return new Request('https://stories.test/stories', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });
}

test('GET returns an empty feed', async () => {
  const env = makeEnv();
  const res = await handleStories(new Request('https://stories.test/stories'), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { stories: [] });
});

test('POST stores a story and GET returns it', async () => {
  const env = makeEnv();
  const res = await handleStories(post({ name: 'ada', text: 'hello world' }), env);
  assert.equal(res.status, 201);

  const { story } = await res.json();
  assert.equal(story.name, 'ada');
  assert.equal(story.text, 'hello world');
  assert.ok(story.id);
  assert.ok(story.ts > 0);

  const list = await (await handleStories(new Request('https://stories.test/stories'), env)).json();
  assert.equal(list.stories.length, 1);
  assert.equal(list.stories[0].text, 'hello world');
});

test('names are optional and text is trimmed and clamped', async () => {
  const env = makeEnv();
  const res = await handleStories(post({ text: '   ' + 'x'.repeat(400) + '   ' }), env);
  assert.equal(res.status, 201);

  const { story } = await res.json();
  assert.equal(story.name, '');
  assert.equal(story.text.length, 280);
  assert.equal(story.text[0], 'x');
});

test('control characters and newlines are flattened', async () => {
  const env = makeEnv();
  const res = await handleStories(post({ name: 'a\nb', text: 'one\ntwo\u0007' }), env);
  const { story } = await res.json();
  assert.equal(story.name, 'a b');
  assert.equal(story.text, 'one two');
});

test('rejects invalid JSON and too-short text', async () => {
  const env = makeEnv();
  assert.equal((await handleStories(post('{nope'), env)).status, 400);
  assert.equal((await handleStories(post({ text: 'x' }), env)).status, 400);
  assert.equal((await handleStories(post({ text: '   ' }), env)).status, 400);
});

test('rejects unsupported methods', async () => {
  const env = makeEnv();
  const res = await handleStories(new Request('https://stories.test/stories', { method: 'PUT' }), env);
  assert.equal(res.status, 405);
});

test('rate limits after 10 posts per IP per hour', async () => {
  const env = makeEnv();
  for (let i = 0; i < 10; i += 1) {
    const res = await handleStories(post({ text: 'story number ' + i }), env);
    assert.equal(res.status, 201, 'post ' + i + ' should succeed');
  }
  const limited = await handleStories(post({ text: 'one too many' }), env);
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /too many/i);

  // a different connection is unaffected
  const other = await handleStories(
    post({ text: 'from elsewhere' }, { headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' } }),
    env,
  );
  assert.equal(other.status, 201);
});

test('GET lists newest stories last-sliced to the newest 100', async () => {
  const env = makeEnv();
  for (let i = 0; i < 105; i += 1) {
    env.store.set(
      'story:' + String(1700000000000 + i).padStart(13, '0') + '-id' + i,
      JSON.stringify({ id: 'id' + i, name: '', text: 't' + i, ts: 1700000000000 + i }),
    );
  }
  const { stories } = await (await handleStories(new Request('https://stories.test/stories'), env)).json();
  assert.equal(stories.length, 100);
  assert.equal(stories[0].text, 't5');
  assert.equal(stories[99].text, 't104');
});

test('entry serves /stories and / and 404s unknown routes', async () => {
  const env = makeEnv();

  const created = await worker.fetch(post({ text: 'via entry' }), env);
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('Access-Control-Allow-Origin'), '*');

  const listed = await worker.fetch(new Request('https://stories.test/'), env);
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).stories[0].text, 'via entry');

  const missing = await worker.fetch(new Request('https://stories.test/nope'), env);
  assert.equal(missing.status, 404);

  const health = await worker.fetch(new Request('https://stories.test/health'), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, kv: true });
});

test('entry serves the site root from assets when they are bound', async () => {
  const env = makeEnv();
  const seen = [];
  env.ASSETS = {
    async fetch(request) {
      const { pathname } = new URL(request.url);
      seen.push(pathname);
      if (pathname === '/index.html') {
        return new Response('<html>site</html>', { headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('missing', { status: 404 });
    },
  };

  const root = await worker.fetch(new Request('https://stories.test/'), env);
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('Content-Type'), 'text/html');

  const feed = await worker.fetch(new Request('https://stories.test/stories'), env);
  assert.equal(feed.status, 200);
  assert.deepEqual(seen, ['/index.html'], 'the feed must not fall through to assets');
});

test('entry answers CORS preflight', async () => {
  const env = makeEnv();
  const res = await worker.fetch(
    new Request('https://stories.test/stories', {
      method: 'OPTIONS',
      headers: { Origin: 'https://www.drkl.net', 'Access-Control-Request-Method': 'POST' },
    }),
    env,
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(res.headers.get('Access-Control-Allow-Methods'), /POST/);
});
