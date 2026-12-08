// StudyMate server: accounts, private data and AI for Cloudflare Pages (advanced mode).
// Bindings (Pages > Settings > Bindings): DB = D1 database, AI = Workers AI.
// Variables (Pages > Settings > Variables and Secrets):
//   INVITE_CODE        code friends need to create an account (required)
//   ANTHROPIC_API_KEY  optional, secret. Claude backup when the free AI runs out, and for photos
//   CLAUDE_MODEL       optional, default claude-haiku-5-5
//   CF_MODEL           optional, default @cf/meta/llama-3.3-70b-instruct-fp8-fast
//   AI_DAILY_LIMIT     optional, AI requests per person per day, default 80

const LISTS = new Set(['courses', 'classes', 'items', 'logs', 'cards', 'plan', 'mats', 'settings', 'quizzes', 'chats']);
const SESSION_DAYS = 60;
const enc = new TextEncoder();

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (error, status = 400, code) => json({ error, code: code || String(status) }, status);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 }, key, 256));
}
const safeEqual = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const today = () => new Date().toISOString().slice(0, 10);

let ready = false;
async function ensureSchema(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, salt TEXT NOT NULL, created INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS docs (user_id TEXT NOT NULL, list TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (user_id, list, id))'),
    db.prepare('CREATE TABLE IF NOT EXISTS ai_usage (user_id TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (user_id, day))'),
  ]);
  ready = true;
}
async function readBody(request, max = 2_500_000) {
  const len = +(request.headers.get('content-length') || 0);
  if (len > max) throw Object.assign(new Error('That is too large to send.'), { status: 413 });
  const text = await request.text();
  if (text.length > max) throw Object.assign(new Error('That is too large to send.'), { status: 413 });
  try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(new Error('Bad request'), { status: 400 }); }
}
async function newSession(db, userId) {
  const token = randomHex(32);
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)').bind(await sha256(token), userId, Date.now() + SESSION_DAYS * 864e5).run();
  return token;
}
async function currentUser(request, db) {
  const m = (request.headers.get('authorization') || '').match(/^Bearer ([a-f0-9]{64})$/);
  if (!m) return null;
  const row = await db.prepare('SELECT s.user_id AS id, s.expires, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').bind(await sha256(m[1])).first();
  if (!row || row.expires < Date.now()) return null;
  return { id: row.id, username: row.username, tokenHash: await sha256(m[1]) };
}

/* ---------------- AI ---------------- */
const CF_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/zai-org/glm-4.7-flash', '@cf/meta/llama-3.1-8b-instruct-fast'];
const isQuota = (m) => /4006|neuron|allocation|daily limit|quota|exceeded/i.test(String(m));
function pickText(out) {
  if (typeof out === 'string') return out;
  const c = out?.response ?? out?.result?.response ?? out?.choices?.[0]?.message?.content ?? out?.choices?.[0]?.text ?? out?.output_text
    ?? (Array.isArray(out?.output) ? out.output.flatMap((o) => o?.content || []).map((x) => x?.text || '').join('') : undefined);
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('');
  return JSON.stringify(c);
}
async function cloudflareAI(env, messages, wantJson) {
  if (typeof env.AI?.run !== 'function') throw Object.assign(new Error('Workers AI binding "AI" is missing or the wrong type'), { setup: true });
  const models = [...new Set([env.CF_MODEL, ...CF_MODELS].filter(Boolean))];
  let last;
  for (const model of models) {
    try {
      const out = await env.AI.run(model, { messages, max_tokens: wantJson ? 3000 : 1200, temperature: wantJson ? 0.3 : 0.6 });
      const text = pickText(out).replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '');
      if (text.trim()) return text;
      last = new Error(model + ': empty answer');
    } catch (e) {
      last = new Error(model + ': ' + (e?.message || e));
      console.log('Workers AI', last.message);
      if (isQuota(e?.message)) { last.quota = true; break; }
    }
  }
  throw last;
}
async function claudeAI(env, messages, images, wantJson) {
  const content = (m, i) => {
    if (i === messages.length - 1 && images?.length) {
      return [...images.map((d) => { const mm = String(d).match(/^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/); if (!mm) throw new Error('Bad image'); return { type: 'image', source: { type: 'base64', media_type: mm[1], data: mm[2] } }; }), { type: 'text', text: m.content }];
    }
    return m.content;
  };
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.CLAUDE_MODEL || 'claude-haiku-5-5', max_tokens: wantJson ? 4000 : 1500, messages: messages.map((m, i) => ({ role: m.role, content: content(m, i) })) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Claude API: ' + (j?.error?.message || r.status));
  return (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}
function cleanMessages(list) {
  if (!Array.isArray(list)) throw Object.assign(new Error('Bad request'), { status: 400 });
  const msgs = list.slice(-14).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 40000) })).filter((m) => m.content);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  // merge consecutive same-role turns
  const out = [];
  for (const m of msgs) { if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += '\n\n' + m.content; else out.push({ ...m }); }
  if (!out.length || out[out.length - 1].role !== 'user') throw Object.assign(new Error('Bad request'), { status: 400 });
  return out;
}
async function handleAI(request, env, user) {
  const body = await readBody(request);
  const messages = cleanMessages(body.messages);
  const images = Array.isArray(body.images) ? body.images.slice(0, 2) : [];
  const limit = +(env.AI_DAILY_LIMIT || 80);
  const day = today();
  const row = await env.DB.prepare('SELECT n FROM ai_usage WHERE user_id = ? AND day = ?').bind(user.id, day).first();
  if ((row?.n || 0) >= limit) return fail(`You've used today's ${limit} AI requests. They reset at 1:00 AM.`, 429, 'rate_limited');
  await env.DB.prepare('INSERT INTO ai_usage (user_id, day, n) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET n = n + 1').bind(user.id, day).run();
  const hasClaude = !!env.ANTHROPIC_API_KEY;
  if (images.length) {
    if (!hasClaude) return fail('Reading photos needs the Claude backup key. Paste the text instead.', 400, 'no_vision');
    try { return json({ text: await claudeAI(env, messages, images, body.json), provider: 'claude' }); }
    catch (e) { console.log(e.message); return fail('The AI is busy right now. Please try again in a minute.', 503, 'rate_limited'); }
  }
  try { return json({ text: await cloudflareAI(env, messages, body.json), provider: 'free' }); }
  catch (e1) {
    console.log('Workers AI failed:', e1.message);
    if (hasClaude) {
      try { return json({ text: await claudeAI(env, messages, null, body.json), provider: 'claude' }); }
      catch (e2) { console.log('Claude failed:', e2.message); }
    }
    if (e1.setup) return fail(env.AI ? 'AI setup problem: "AI" exists but is not a Workers AI binding. In Settings, delete the AI variable/binding and add Bindings → Workers AI named AI, then redeploy.' : 'AI is not connected. Add Bindings → Workers AI named AI, then redeploy.', 503, 'ai_setup');
    if (e1.quota) return fail(hasClaude ? 'The AI is busy right now. Please try again in a minute.' : 'The free AI allowance for today is used up. It resets at 1:00 AM.', 503, 'rate_limited');
    return fail('AI error: ' + String(e1.message).slice(0, 160), 503, 'ai_error');
  }
}

/* ---------------- routes ---------------- */
async function api(request, env, path) {
  if (!env.DB) return fail('Database not connected. Add the D1 binding named DB.', 500);
  await ensureSchema(env.DB);
  const db = env.DB, method = request.method;

  if (path === 'register' && method === 'POST') {
    const { username, password, invite } = await readBody(request, 10000);
    if (!env.INVITE_CODE) return fail('Sign-ups are closed: INVITE_CODE is not set.', 403);
    if (!safeEqual(String(invite || '').trim(), String(env.INVITE_CODE).trim())) return fail('That invite code is not right.', 403);
    const u = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9_.]{3,24}$/.test(u)) return fail('Username: 3–24 letters, numbers, dots or underscores.');
    if (String(password || '').length < 6) return fail('Password: at least 6 characters.');
    if (await db.prepare('SELECT 1 FROM users WHERE username = ?').bind(u).first()) return fail('That username is taken.', 409);
    const id = randomHex(12), salt = randomHex(16);
    await db.prepare('INSERT INTO users (id, username, pass, salt, created) VALUES (?, ?, ?, ?, ?)').bind(id, u, await hashPassword(String(password), salt), salt, Date.now()).run();
    return json({ token: await newSession(db, id), username: u });
  }
  if (path === 'login' && method === 'POST') {
    const { username, password } = await readBody(request, 10000);
    const row = await db.prepare('SELECT id, pass, salt, username FROM users WHERE username = ?').bind(String(username || '').trim().toLowerCase()).first();
    if (!row || !safeEqual(await hashPassword(String(password || ''), row.salt), row.pass)) return fail('Wrong username or password.', 401);
    await db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires < ?').bind(row.id, Date.now()).run();
    return json({ token: await newSession(db, row.id), username: row.username });
  }

  const user = await currentUser(request, db);
  if (!user) return fail('Please sign in again.', 401, 'auth');

  if (path === 'logout' && method === 'POST') { await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(user.tokenHash).run(); return json({ ok: true }); }
  if (path === 'me' && method === 'GET') {
    const u = await db.prepare('SELECT n FROM ai_usage WHERE user_id = ? AND day = ?').bind(user.id, today()).first();
    return json({ username: user.username, ai: { claude: !!env.ANTHROPIC_API_KEY, free: typeof env.AI?.run === 'function', used: u?.n || 0, limit: +(env.AI_DAILY_LIMIT || 80) } });
  }
  if (path === 'data' && method === 'GET') {
    const { results } = await db.prepare('SELECT list, id, data FROM docs WHERE user_id = ?').bind(user.id).all();
    const lists = {};
    for (const r of results) { (lists[r.list] ||= {})[r.id] = JSON.parse(r.data); }
    return json({ lists });
  }
  const m = path.match(/^doc\/([a-z]+)\/([A-Za-z0-9_-]{1,64})$/);
  if (m) {
    const [, list, id] = m;
    if (!LISTS.has(list)) return fail('Unknown list', 400);
    if (method === 'PUT') {
      const obj = await readBody(request, 400000);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail('Bad request');
      obj.id = id;
      await db.prepare('INSERT INTO docs (user_id, list, id, data, updated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, list, id) DO UPDATE SET data = excluded.data, updated = excluded.updated').bind(user.id, list, id, JSON.stringify(obj), Date.now()).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') { await db.prepare('DELETE FROM docs WHERE user_id = ? AND list = ? AND id = ?').bind(user.id, list, id).run(); return json({ ok: true }); }
  }
  if (path === 'ai' && method === 'POST') return handleAI(request, env, user);
  return fail('Not found', 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await api(request, env, url.pathname.slice(5).replace(/\/+$/, '')); }
      catch (e) { console.log(e.stack || e.message); return fail(e.status ? e.message : 'Server error. Please try again.', e.status || 500); }
    }
    return env.ASSETS.fetch(request);
  },
};
