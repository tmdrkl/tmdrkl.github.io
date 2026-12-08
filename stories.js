/* ===========================
   drkl.net — stories feed
   Visitors post short stories; everyone sees the same feed.

   Reads and writes go to the Worker route in worker/stories.js.
   If that route is unreachable (not deployed yet, offline), the page
   falls back to this browser's localStorage and says so in a banner.
   =========================== */

const PROD_API = 'https://groq-chat.tomx13.workers.dev/stories';

// On drkl.net the feed lives on the chat Worker. Everywhere else (the local
// `npm run worker:dev` server, which serves this page and /stories from the
// same origin) use a relative path so posts share one origin and no CORS.
function defaultApi() {
  return /(^|\.)drkl\.net$/.test(location.hostname) ? PROD_API : '/stories';
}

const API = window.DRKL_STORIES_API || defaultApi();
const MAX_TEXT = 280;
const MAX_NAME = 24;
const LOCAL_KEY = 'drkl_stories_local';
const NAME_KEY = 'drkl_stories_name';
const COOLDOWN_MS = 15000;

const $ = (id) => document.getElementById(id);
const form = $('storyForm');
const nameInput = $('storyName');
const textInput = $('storyText');
const counter = $('counter');
const postBtn = $('postBtn');
const formStatus = $('formStatus');
const list = $('storyList');
const feedCount = $('feedCount');
const refreshBtn = $('refreshBtn');
const banner = $('banner');

let remote = true;   // talking to the shared worker feed
let stories = [];
let busy = false;
let lastPost = 0;

/* ── storage helpers ── */
function readLocal() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
function writeLocal(items) {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(items.slice(-200)));
  } catch { /* storage full or blocked — the banner already warns */ }
}

function normalize(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s) => ({
      id: String(s && s.id ? s.id : (s && s.ts) || ''),
      name: String((s && s.name) || '').slice(0, MAX_NAME),
      text: String((s && s.text) || '').slice(0, MAX_TEXT),
      ts: Number(s && s.ts) || Date.now(),
    }))
    .filter((s) => s.text)
    .sort((a, b) => b.ts - a.ts);
}

function timeAgo(ts) {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 45) return 'just now';
  let out = '';
  if (seconds < 3600) out = Math.round(seconds / 60) + ' min ago';
  else if (seconds < 86400) out = Math.round(seconds / 3600) + ' hr ago';
  else if (seconds < 86400 * 30) out = Math.round(seconds / 86400) + ' day' + (Math.round(seconds / 86400) === 1 ? '' : 's') + ' ago';
  else out = new Date(ts).toLocaleDateString();
  return out.replace('1 mins ago', '1 min ago').replace('1 hrs ago', '1 hr ago');
}

function setStatus(text, kind) {
  formStatus.textContent = text || '';
  formStatus.className = 'status' + (kind ? ' ' + kind : '');
}

function showBanner(text) {
  banner.textContent = text;
  banner.hidden = false;
}
function hideBanner() {
  banner.hidden = true;
  banner.textContent = '';
}

/* ── rendering ── */
function render() {
  list.textContent = '';
  feedCount.textContent = stories.length ? '(' + stories.length + ')' : '';

  if (!stories.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = remote ? 'no stories yet — be the first to post one.' : 'no stories here yet — your first post will show up below.';
    list.appendChild(empty);
    return;
  }

  for (const story of stories) {
    const card = document.createElement('article');
    card.className = 'story';

    const head = document.createElement('div');
    head.className = 'story-head';

    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = (story.name || 'anonymous').trim().charAt(0) || '?';

    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = story.name || 'anonymous';

    const when = document.createElement('time');
    when.className = 'when';
    when.dateTime = new Date(story.ts).toISOString();
    when.textContent = timeAgo(story.ts);
    when.title = new Date(story.ts).toLocaleString();

    head.append(avatar, who, when);

    const body = document.createElement('p');
    body.className = 'story-text';
    body.textContent = story.text;

    card.append(head, body);
    list.appendChild(card);
  }
}

function updateCounter() {
  counter.textContent = String(textInput.value.length);
}

/* ── loading ── */
function goLocal(message) {
  remote = false;
  stories = normalize(readLocal());
  showBanner(message);
  render();
}

async function load() {
  refreshBtn.disabled = true;
  try {
    const res = await fetch(API, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    stories = normalize(Array.isArray(data) ? data : data.stories);
    remote = true;
    hideBanner();
  } catch {
    goLocal('Shared feed unreachable — stories you post now are saved in this browser only.');
  } finally {
    refreshBtn.disabled = false;
  }
  if (remote) render();
}

/* ── posting ── */
function localStory(name, text) {
  const story = {
    id: (crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2),
    name,
    text,
    ts: Date.now(),
  };
  writeLocal([...readLocal(), story]);
  return story;
}

async function postStory(name, text) {
  if (remote) {
    let res;
    try {
      res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ name, text }),
      });
    } catch {
      goLocal('Shared feed unreachable — stories you post now are saved in this browser only.');
      return localStory(name, text);
    }

    if (res.status === 404 || res.status === 405) {
      goLocal('Shared feed is not running yet — stories you post now are saved in this browser only.');
      return localStory(name, text);
    }
    if (res.status === 429) {
      throw new Error('too many posts from this connection — try again in a little while');
    }
    if (!res.ok) {
      let message = 'could not post (' + res.status + ')';
      try {
        const data = await res.json();
        if (data && data.error) message = String(data.error);
      } catch { /* non-JSON error body */ }
      throw new Error(message);
    }

    const data = await res.json();
    const story = normalize([(data && data.story) || data])[0];
    return story || { id: String(Date.now()), name, text, ts: Date.now() };
  }

  return localStory(name, text);
}

async function submit(event) {
  event.preventDefault();
  if (busy) return;

  const text = textInput.value.trim();
  const name = nameInput.value.trim().slice(0, MAX_NAME);
  if (!text) {
    setStatus('write something first', 'err');
    textInput.focus();
    return;
  }

  const wait = COOLDOWN_MS - (Date.now() - lastPost);
  if (lastPost && wait > 0) {
    setStatus('wait ' + Math.ceil(wait / 1000) + 's before posting again', 'err');
    return;
  }

  busy = true;
  postBtn.disabled = true;
  setStatus('posting…');

  try {
    const story = await postStory(name, text);
    stories = [story, ...stories.filter((s) => s.id !== story.id)].sort((a, b) => b.ts - a.ts);
    render();
    textInput.value = '';
    updateCounter();
    try { localStorage.setItem(NAME_KEY, name); } catch { /* ignore */ }
    lastPost = Date.now();
    setStatus(remote ? 'posted — thanks!' : 'saved in this browser only', remote ? 'ok' : 'warn');
    textInput.focus();
  } catch (error) {
    setStatus(error && error.message ? error.message : 'could not post', 'err');
  } finally {
    busy = false;
    postBtn.disabled = false;
  }
}

/* ── init ── */
try {
  const saved = localStorage.getItem(NAME_KEY);
  if (saved) nameInput.value = saved.slice(0, MAX_NAME);
} catch { /* ignore */ }

textInput.addEventListener('input', updateCounter);
form.addEventListener('submit', submit);
refreshBtn.addEventListener('click', load);
updateCounter();
list.innerHTML = '<p class="empty">loading stories…</p>';
load();
