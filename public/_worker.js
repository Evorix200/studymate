// StudyMate server: accounts, private data, class sharing, files, reminders and AI.
// Runs as a Cloudflare Pages "advanced mode" worker.
//
// Bindings (Pages > Settings > Bindings):
//   DB     D1 database (required)
//   AI     Workers AI (required for the AI tutor)
//   FILES  R2 bucket (optional, enables the Files section)
// Variables (Pages > Settings > Variables and Secrets):
//   INVITE_CODE        code friends need to create an account (required)
//   OWNER_USERNAME     your username; lets you reset friends' passwords (recommended)
//   ANTHROPIC_API_KEY  optional secret: Claude backup AI
//   CLAUDE_MODEL       optional, default claude-haiku-5-5
//   CF_MODEL           optional, first Workers AI text model to try
//   AI_DAILY_LIMIT     optional, AI requests per person per day, default 80
//   CRON_KEY           optional secret: lets an outside scheduler call /api/cron?key=...
//   TZ_OFFSET_MIN      optional, minutes ahead of UTC for reminders, default 60 (Nigeria)

const LISTS = new Set(['courses', 'classes', 'items', 'logs', 'cards', 'plan', 'mats', 'settings', 'quizzes', 'chats', 'reminders', 'filetext', 'booknotes']);
const SHARED_KINDS = new Set(['items', 'packs', 'courseinfo', 'scores', 'booksum']);
const SESSION_DAYS = 60;
const MAX_FILE = 25 * 1024 * 1024;
const enc = new TextEncoder();

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (error, status = 400, code) => json({ error, code: code || String(status) }, status);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 }, key, 256));
}
const safeEqual = (a, b) => { a = String(a); b = String(b); if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const today = () => new Date().toISOString().slice(0, 10);
const err = (message, status = 400, code) => Object.assign(new Error(message), { status, code });
const isOwner = (env, user) => !!env.OWNER_USERNAME && user.username === String(env.OWNER_USERNAME).trim().toLowerCase();
const RC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newRecovery = () => { const b = crypto.getRandomValues(new Uint8Array(12)); const s = [...b].map((x) => RC[x % RC.length]).join(''); return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`; };
const normRecovery = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/* ---------------- schema ---------------- */
let ready = false;
async function ensureSchema(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, salt TEXT NOT NULL, created INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS docs (user_id TEXT NOT NULL, list TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (user_id, list, id))'),
    db.prepare('CREATE TABLE IF NOT EXISTS ai_usage (user_id TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (user_id, day))'),
    db.prepare('CREATE TABLE IF NOT EXISTS shared (kind TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL, username TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, id))'),
    db.prepare('CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, username TEXT NOT NULL, course TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, shared INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS sent (k TEXT PRIMARY KEY, at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS tts_usage (user_id TEXT NOT NULL, day TEXT NOT NULL, chars INTEGER NOT NULL, PRIMARY KEY (user_id, day))'),
    db.prepare('CREATE TABLE IF NOT EXISTS ringing (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, until INTEGER NOT NULL, last INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS snoozes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, due INTEGER NOT NULL)'),
  ]);
  // columns added after the first version
  for (const sql of ['ALTER TABLE docs ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE users ADD COLUMN recovery TEXT', 'ALTER TABLE users ADD COLUMN mcp_key TEXT']) {
    try { await db.prepare(sql).run(); } catch (e) { /* already there */ }
  }
  ready = true;
}
async function readBody(request, max = 2_500_000) {
  const len = +(request.headers.get('content-length') || 0);
  if (len > max) throw err('That is too large to send.', 413);
  const text = await request.text();
  if (text.length > max) throw err('That is too large to send.', 413);
  try { return text ? JSON.parse(text) : {}; } catch { throw err('Bad request'); }
}
async function newSession(db, userId) {
  const token = randomHex(32);
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)').bind(await sha256(token), userId, Date.now() + SESSION_DAYS * 864e5).run();
  return token;
}
async function currentUser(request, db) {
  const m = (request.headers.get('authorization') || '').match(/^Bearer ([a-f0-9]{64})$/);
  if (!m) return null;
  const th = await sha256(m[1]);
  const row = await db.prepare('SELECT s.user_id AS id, s.expires, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').bind(th).first();
  if (!row || row.expires < Date.now()) return null;
  return { id: row.id, username: row.username, tokenHash: th };
}
async function setPassword(db, userId, password) {
  if (String(password || '').length < 6) throw err('Password: at least 6 characters.');
  const salt = randomHex(16);
  await db.prepare('UPDATE users SET pass = ?, salt = ? WHERE id = ?').bind(await hashPassword(String(password), salt), salt, userId).run();
}
async function setRecovery(db, userId) {
  const code = newRecovery();
  await db.prepare('UPDATE users SET recovery = ? WHERE id = ?').bind(await sha256(normRecovery(code)), userId).run();
  return code;
}

/* ---------------- AI ---------------- */
const CF_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/zai-org/glm-4.7-flash', '@cf/meta/llama-3.1-8b-instruct-fast'];
const CF_VISION = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-4-26b-a4b-it'];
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
async function cloudflareAI(env, messages, wantJson, images) {
  if (typeof env.AI?.run !== 'function') throw Object.assign(new Error('Workers AI binding "AI" is missing or the wrong type'), { setup: true });
  let msgs = messages, models = [...new Set([env.CF_MODEL, ...CF_MODELS].filter(Boolean))];
  if (images?.length) {
    models = [...new Set([env.CF_VISION_MODEL, ...CF_VISION].filter(Boolean))];
    msgs = messages.map((m, i) => (i === messages.length - 1 ? { role: m.role, content: [{ type: 'text', text: m.content }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] } : m));
  }
  let last;
  for (const model of models) {
    try {
      const out = await env.AI.run(model, { messages: msgs, max_tokens: wantJson ? 3500 : 1400, temperature: wantJson ? 0.2 : 0.6 });
      const text = pickText(out).replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '');
      if (text.trim()) return { text, model };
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
let geminiModel = null;
async function geminiAI(env, messages, images, wantJson) {
  const parts = (m, i) => {
    const p = [{ text: m.content }];
    if (i === messages.length - 1 && images?.length) for (const d of images) { const mm = String(d).match(/^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/); if (mm) p.unshift({ inline_data: { mime_type: mm[1], data: mm[2] } }); }
    return p;
  };
  const body = JSON.stringify({ contents: messages.map((m, i) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: parts(m, i) })), generationConfig: { maxOutputTokens: wantJson ? 6000 : 2000, ...(wantJson ? { responseMimeType: 'application/json' } : {}) } });
  const models = [...new Set([geminiModel, ...String(env.GEMINI_MODEL || '').split(',').map((s) => s.trim()), 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-latest'].filter(Boolean))];
  let last = '';
  for (const model of models) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'content-type': 'application/json' }, body });
    const j = await r.json().catch(() => ({}));
    if (r.status === 404 || (r.status === 400 && /not found|not supported|unknown name/i.test(j?.error?.message || ''))) { last = model + ': not available'; continue; }
    if (r.status === 429) { const e = new Error('Gemini quota: ' + (j?.error?.message || '429')); e.quota = true; throw e; }
    if (!r.ok) throw new Error('Gemini: ' + (j?.error?.message || r.status));
    const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    if (!text) throw new Error('Gemini sent an empty reply' + (j.candidates?.[0]?.finishReason ? ' (' + j.candidates[0].finishReason + ')' : ''));
    geminiModel = model; return text;
  }
  throw new Error('Gemini: no model available (' + last + '). Set GEMINI_MODEL to a model id from Google AI Studio.');
}
function cleanMessages(list) {
  if (!Array.isArray(list)) throw err('Bad request');
  const msgs = list.slice(-14).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 40000) })).filter((m) => m.content);
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  const out = [];
  for (const m of msgs) { if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += '\n\n' + m.content; else out.push({ ...m }); }
  if (!out.length || out[out.length - 1].role !== 'user') throw err('Bad request');
  return out;
}
async function handleAI(request, env, user) {
  const body = await readBody(request, 8_000_000);
  const messages = cleanMessages(body.messages);
  const images = Array.isArray(body.images) ? body.images.slice(0, 4).filter((d) => /^data:image\/(jpeg|png|webp|gif);base64,/.test(String(d))) : [];
  const limit = +(env.AI_DAILY_LIMIT || 80);
  const day = today();
  const row = await env.DB.prepare('SELECT n FROM ai_usage WHERE user_id = ? AND day = ?').bind(user.id, day).first();
  if ((row?.n || 0) >= limit) return fail(`You've used today's ${limit} AI requests. They reset at 1:00 AM.`, 429, 'rate_limited');
  await env.DB.prepare('INSERT INTO ai_usage (user_id, day, n) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET n = n + 1').bind(user.id, day).run();
  const hasClaude = !!env.ANTHROPIC_API_KEY, hasGemini = !!env.GEMINI_API_KEY;
  try { const r = await cloudflareAI(env, messages, body.json, images); return json({ text: r.text, provider: 'free' }); }
  catch (e1) {
    console.log('Workers AI failed:', e1.message);
    if (hasGemini) {
      try { return json({ text: await geminiAI(env, messages, images, body.json), provider: 'gemini' }); }
      catch (eg) { console.log('Gemini failed:', eg.message); if (!hasClaude && !e1.setup) return fail(eg.quota ? 'Both free AIs are used up for now. Cloudflare resets at 1:00 AM, Gemini at about 9:00 AM.' : 'AI error: ' + String(eg.message).slice(0, 200), 503, eg.quota ? 'rate_limited' : 'ai_error'); }
    }
    if (hasClaude) {
      try { return json({ text: await claudeAI(env, messages, images, body.json), provider: 'claude' }); }
      catch (e2) { console.log('Claude failed:', e2.message); }
    }
    if (e1.setup) return fail(env.AI ? 'AI setup problem: "AI" exists but is not a Workers AI binding. In Settings, delete it and add Bindings → Workers AI named AI, then redeploy.' : 'AI is not connected. Add Bindings → Workers AI named AI, then redeploy.', 503, 'ai_setup');
    if (e1.quota) return fail(hasClaude ? 'The AI is busy right now. Please try again in a minute.' : 'The free AI allowance for today is used up. It resets at 1:00 AM.', 503, 'rate_limited');
    return fail((images.length ? 'Could not read that image. ' : '') + 'AI error: ' + String(e1.message).slice(0, 160), 503, 'ai_error');
  }
}

/* ---------------- web push (VAPID, no payload) ---------------- */
async function getVapid(db) {
  const row = await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  if (row) return JSON.parse(row.v);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const v = { pub: b64url(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
  await db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(v)).run();
  return JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first()).v);
}
async function sendPush(db, endpoint, vapid) {
  const u = new URL(endpoint);
  const head = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64url(enc.encode(JSON.stringify({ aud: u.origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:studymate@example.com' })));
  const key = await crypto.subtle.importKey('jwk', vapid.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = b64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body)));
  const r = await fetch(endpoint, { method: 'POST', headers: { TTL: '86400', Urgency: 'high', Authorization: `vapid t=${head}.${body}.${sig}, k=${vapid.pub}` } });
  if (r.status === 404 || r.status === 410) await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint).run();
  return r.status;
}
const pad2 = (n) => String(n).padStart(2, '0');
const fmt12 = (t) => { const [h, m] = String(t).split(':').map(Number); return `${((h + 11) % 12) + 1}:${pad2(m)} ${h < 12 ? 'AM' : 'PM'}`; };
async function runReminders(env, force) {
  const db = env.DB;
  const last = await db.prepare("SELECT v FROM kv WHERE k = 'lastrun'").first();
  if (!force && last && Date.now() - +last.v < 9 * 60 * 1000) return { skipped: true };
  await db.prepare("INSERT INTO kv (k, v) VALUES ('lastrun', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(String(Date.now())).run();
  const { results: subs } = await db.prepare('SELECT endpoint, user_id FROM push_subs').all();
  if (!subs.length) return { users: 0 };
  const { results: snz } = await db.prepare('SELECT id, user_id, title, body FROM snoozes WHERE due <= ?').bind(Date.now()).all();
  const off = +(env.TZ_OFFSET_MIN || 60);
  const local = new Date(Date.now() + off * 60000);
  const date = local.toISOString().slice(0, 10), dow = local.getUTCDay(), mins = local.getUTCHours() * 60 + local.getUTCMinutes();
  const tomorrow = new Date(local.getTime() + 864e5).toISOString().slice(0, 10);
  const toMin = (t) => { const [h, m] = String(t || '').split(':').map(Number); return h * 60 + (m || 0); };
  const users = [...new Set(subs.map((s) => s.user_id))];
  const vapid = await getVapid(db);
  let queued = 0;
  const { results: sharedItems } = await db.prepare("SELECT id, data FROM shared WHERE kind = 'items' AND deleted = 0").all();
  for (const uid of users) {
    const { results } = await db.prepare("SELECT list, id, data FROM docs WHERE user_id = ? AND deleted = 0 AND list IN ('classes','items','plan','courses','settings','reminders')").bind(uid).all();
    const L = { classes: [], items: [], plan: [], reminders: [], courses: {}, settings: {} };
    for (const r of results) { const d = JSON.parse(r.data); if (r.list === 'courses') L.courses[r.id] = d; else if (r.list === 'settings') L.settings = d; else L[r.list].push(d); }
    const classDone = L.settings.classDone || {}, classHidden = L.settings.classHidden || {};
    const items = [...L.items.filter((i) => !i.done), ...sharedItems.map((r) => JSON.parse(r.data)).filter((i) => !classDone[i.id] && !classHidden[i.id])];
    const code = (i) => i.course || L.courses[i.courseId]?.code || '';
    const msgs = [], pref = L.settings.remind || {};
    const lead = pref.classLead === undefined ? 30 : +pref.classLead, morning = toMin(pref.morning || '07:00');
    for (const r of L.reminders) {
      if (r.on === false || !r.time) continue;
      const rep = r.repeat || 'once';
      const today = rep === 'once' ? r.date === date : rep === 'daily' ? true : rep === 'weekdays' ? dow >= 1 && dow <= 5 : (r.days || []).map(Number).includes(dow);
      const t = toMin(r.time);
      if (today && mins >= t && mins < t + 20) msgs.push({ ring: +r.ring || 0, k: `u:${uid}:${r.id}:${date}:${r.time}`, title: `⏰ ${r.title || 'Reminder'}`, body: r.note || `${L.courses[r.courseId]?.code ? L.courses[r.courseId].code + ' · ' : ''}${fmt12(r.time)}` });
    }
    for (const n of snz.filter((x) => x.user_id === uid)) msgs.push({ ring: 10, k: `s:${n.id}`, title: n.title, body: n.body, snooze: n.id });
    const autoRing = +pref.ring || 0;
    for (const c of lead > 0 ? L.classes : []) {
      const s = toMin(c.start) - mins;
      if (+c.day === dow && s > 0 && s <= lead + 5) msgs.push({ k: `c:${uid}:${c.id}:${date}`, title: `${c.label || L.courses[c.courseId]?.code || 'Class'} at ${fmt12(c.start)}`, body: `Starts in ${s} minutes${c.venue ? ' · ' + c.venue : ''}` });
    }
    if (pref.deadlines !== false && mins >= morning) {
      for (const i of items) {
        if (i.date === date) msgs.push({ k: `d0:${uid}:${i.id}:${date}`, title: `Due today: ${i.title}`, body: `${code(i)}${i.time ? ' at ' + fmt12(i.time) : ''}` });
        else if (i.date === tomorrow) msgs.push({ k: `d1:${uid}:${i.id}:${date}`, title: `Due tomorrow: ${i.title}`, body: code(i) });
      }
    }
    const readAt = toMin(L.settings.readAt || '19:00');
    const plan = L.plan.filter((p) => p.date === date && !p.done);
    if (pref.reading !== false && plan.length && mins >= readAt && mins < readAt + 60) msgs.push({ k: `r:${uid}:${date}`, title: 'Time to read', body: plan.map((p) => `${L.courses[p.courseId]?.code || ''} ${p.text}`).join(' · ').slice(0, 160) });
    let any = false;
    for (const m of msgs) {
      if (await db.prepare('SELECT 1 FROM sent WHERE k = ?').bind(m.k).first()) continue;
      await db.prepare('INSERT OR IGNORE INTO sent (k, at) VALUES (?, ?)').bind(m.k, Date.now()).run();
      await db.prepare('INSERT INTO notes (user_id, title, body, created) VALUES (?, ?, ?, ?)').bind(uid, m.title, m.body, Date.now()).run();
      if (m.snooze) await db.prepare('DELETE FROM snoozes WHERE id = ?').bind(m.snooze).run();
      const ring = m.ring !== undefined ? m.ring : autoRing;
      if (ring > 0) await db.prepare('INSERT INTO ringing (user_id, title, body, until, last) VALUES (?, ?, ?, ?, ?)').bind(uid, m.title, m.body, Date.now() + ring * 60000, Date.now()).run();
      any = true; queued++;
    }
    // keep ringing: repeat active alarms about once a minute until Done / opened / time is up
    const { results: rg } = await db.prepare('SELECT id, title, body, until FROM ringing WHERE user_id = ? AND until > ? AND last < ?').bind(uid, Date.now(), Date.now() - 50000).all();
    for (const r of rg) {
      const left = Math.max(1, Math.round((r.until - Date.now()) / 60000));
      await db.prepare('INSERT INTO notes (user_id, title, body, created) VALUES (?, ?, ?, ?)').bind(uid, r.title, `${r.body ? r.body + ' · ' : ''}Ringing for ${left} more min. Tap Done to stop.`, Date.now()).run();
      await db.prepare('UPDATE ringing SET last = ? WHERE id = ?').bind(Date.now(), r.id).run();
      any = true; queued++;
    }
    if (any) for (const s of subs.filter((x) => x.user_id === uid)) { try { await sendPush(db, s.endpoint, vapid); } catch (e) { console.log('push', e.message); } }
  }
  await db.prepare('DELETE FROM sent WHERE at < ?').bind(Date.now() - 4 * 864e5).run();
  await db.prepare('DELETE FROM ringing WHERE until < ?').bind(Date.now()).run();
  await db.prepare('DELETE FROM notes WHERE created < ?').bind(Date.now() - 2 * 864e5).run();
  return { users: users.length, queued };
}


/* ---------------- Claude connector (remote MCP) ---------------- */
// URL: https://YOUR-SITE/mcp/<personal key>. The key is created in the app (Settings → Connect to Claude).
const nowDate = (env) => new Date(Date.now() + +(env.TZ_OFFSET_MIN || 60) * 60000).toISOString().slice(0, 10);
const nrm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
async function userDocs(db, uid, lists) {
  const { results } = await db.prepare(`SELECT list, id, data FROM docs WHERE user_id = ? AND deleted = 0 AND list IN (${lists.map(() => '?').join(',')})`).bind(uid, ...lists).all();
  const L = Object.fromEntries(lists.map((l) => [l, []]));
  for (const r of results) L[r.list].push(JSON.parse(r.data));
  return L;
}
async function putDoc(db, uid, list, obj) {
  obj = { ...obj, id: obj.id || randomHex(8), updated: Date.now() };
  await db.prepare('INSERT INTO docs (user_id, list, id, data, updated, deleted) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(user_id, list, id) DO UPDATE SET data = excluded.data, updated = excluded.updated, deleted = 0').bind(uid, list, obj.id, JSON.stringify(obj), Date.now()).run();
  return obj;
}
async function courseByCode(db, uid, code) {
  const { courses } = await userDocs(db, uid, ['courses']);
  const c = courses.find((x) => nrm(x.code) === nrm(code));
  if (!c) throw new Error(`No course "${code}". Courses: ${courses.map((x) => x.code).join(', ') || 'none yet'}`);
  return c;
}
const S = (props, req) => ({ type: 'object', properties: props, required: req || [] });
const Q_SCHEMA = { type: 'array', items: S({ type: { type: 'string', enum: ['flash', 'mcq', 'calc'] }, topic: { type: 'string' }, q: { type: 'string' }, a: { type: 'string', description: 'Correct answer. For mcq it must exactly equal one of the options.' }, options: { type: 'array', items: { type: 'string' } }, steps: { type: 'array', items: { type: 'string' }, description: 'Worked steps for calc questions' } }, ['q', 'a']) };
/* study book page splitting: keep in step with index.html */
function bookHash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); }
function bookSplit(text, pdf) {
  const T = String(text || '').replace(/\r/g, ''), hash = bookHash;
  const out = [];
  if (pdf || T.includes('\f')) {
    (T.includes('\f') ? T.split('\f') : T.split('\n')).forEach((t, i) => { t = t.trim(); if (t) out.push({ head: '', text: t, src: i + 1 }); });
  } else {
    const L = T.split('\n').map((l) => l.trim()).filter(Boolean);
    const bullet = /^([•*–-]|\(?[a-z0-9]{1,4}[.)]\s)/i;
    const small = /^(between|from|with|into|under|about|their|other|versus|within|through|towards?)$/i;
    const isHead = (l, nx) => l.length >= 3 && l.length <= 90 && /^[A-Z]/.test(l) && !/[.,;:]$/.test(l) && !bullet.test(l) && l.split(/\s+/).length <= 12
      && ((l === l.toUpperCase() && /[A-Z]{3}/.test(l)) || (l.split(/\s+/).every((w) => w.length < 4 || small.test(w) || !/^[a-z]/.test(w)) && (!nx || nx.length > l.length + 8 || bullet.test(nx))));
    let cur = null, last = '';
    const push = () => { if (cur) out.push({ head: cur.head, text: cur.lines.join('\n') }); cur = null; };
    L.forEach((l, i) => {
      const hd = isHead(l, L[i + 1]);
      if (cur && cur.len >= 900 && (hd || (cur.len + l.length > 3200 && !cur.lines[cur.lines.length - 1].startsWith('## ')))) push();
      if (!cur) cur = { head: hd ? l : last ? last + ' (continued)' : '', lines: [], len: 0 };
      if (hd) { last = l; if (!cur.head) cur.head = l; }
      cur.lines.push((hd ? '## ' : '') + l); cur.len += l.length + 1;
    });
    push();
    if (out.length > 1 && out[out.length - 1].text.length < 300) { const z = out.pop(); out[out.length - 1].text += '\n' + z.text; }
  }
  return out.map((p) => ({ ...p, h: hash(p.text) }));
}
const bookKey = (fid, h) => String(fid).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) + '_' + h;
function bookPages(docs) {
  docs = docs.filter((d) => d.text && !d.error && !d.scanned).sort((a, b) => String(a.name).localeCompare(String(b.name), 'en', { numeric: true, sensitivity: 'base' }) || (a.id < b.id ? -1 : 1));
  const pages = [];
  docs.forEach((d, pi) => {
    let sec = 0;
    bookSplit(d.text, /\.pdf$/i.test(d.name)).forEach((p, k) => {
      if (p.src) sec = p.src; else if (p.head && !/ \(continued\)$/.test(p.head)) sec++;
      pages.push({ ...p, part: pi + 1, file: d.id, fname: d.name, num: `${pi + 1}.${Math.max(sec, 1)}`, key: bookKey(d.id, p.h) });
    });
  });
  return { docs, pages, topics: bookTopics(pages) };
}
function bookTopics(pages) {
  const raw = []; let cur = null, part = 0;
  pages.forEach((p, pi) => {
    if (p.part !== part) { part = p.part; cur = null; }
    if (p.src) { raw.push({ title: 'Page ' + p.src, lines: [p.text], part, file: p.file, fname: p.fname, pages: [pi], src: p.src }); cur = null; return; }
    for (const l of p.text.split('\n')) {
      if (l.startsWith('## ')) { cur = { title: l.slice(3), lines: [l], part, file: p.file, fname: p.fname, pages: [pi] }; raw.push(cur); continue; }
      if (!cur) { cur = { title: 'Introduction', lines: [], part, file: p.file, fname: p.fname, pages: [pi] }; raw.push(cur); }
      cur.lines.push(l); if (!cur.pages.includes(pi)) cur.pages.push(pi);
    }
  });
  const out = []; let carry = null;
  for (const t of raw) {
    if (carry && carry.part === t.part) { t.lines = [...carry.lines, ...t.lines]; t.pages = [...new Set([...carry.pages, ...t.pages])].sort((a, b) => a - b); if (/^[^a-z]*$/.test(t.title) === false && /^[^a-z]*$/.test(carry.title)) t.unit = carry.title; }
    carry = null;
    const body = t.lines.filter((l) => !l.startsWith('## ')).join(' ').length, prev = out[out.length - 1];
    if (!t.src && body < 200) {
      if (prev && prev.part === t.part && !/^[^a-z]*$/.test(t.title)) { prev.lines.push(...t.lines); prev.pages = [...new Set([...prev.pages, ...t.pages])].sort((a, b) => a - b); continue; }
      carry = t; continue;
    }
    out.push(t);
  }
  if (carry) out.push(carry);
  const n = {};
  return out.map((t) => { n[t.part] = (n[t.part] || 0) + 1; const text = t.lines.join('\n'); return { head: t.title, text, part: t.part, file: t.file, fname: t.fname, pages: t.pages, src: t.src, unit: t.unit, num: `${t.part}.${n[t.part]}`, key: bookKey(t.file, 'T' + bookHash(text)) }; });
}
async function studyBook(db, uid, code) {
  const L = await userDocs(db, uid, ['filetext']);
  const { results: files } = await db.prepare('SELECT id, shared, user_id = ? AS mine FROM files WHERE user_id = ? OR shared = 1').bind(uid, uid).all();
  const ids = new Map(files.map((f) => [f.id, f]));
  const b = bookPages(L.filetext.filter((d) => nrm(d.course) === nrm(code) && ids.has(d.id)));
  return { ...b, files: ids };
}
const MCP_TOOLS = [
  { name: 'get_overview', description: "Get the student's StudyMate overview: courses (code, title, topics and which are covered), weekly timetable, upcoming deadlines (own and class-shared), number of saved questions and quiz averages per course. Call this first.", inputSchema: S({}) },
  { name: 'get_course_notes', description: "Get a course's class notes (class log), saved summaries/formulas, and the text of files the student uploaded to that course (PDFs, text files).", inputSchema: S({ course: { type: 'string', description: 'Course code, e.g. AGE 305' } }, ['course']) },
  { name: 'get_weak_spots', description: 'Get the questions the student has missed most, optionally for one course.', inputSchema: S({ course: { type: 'string' } }) },
  { name: 'add_questions', description: 'Save practice questions (flashcards, multiple choice, calculations) to a course. They appear in Practice and come back in Review until learned.', inputSchema: S({ course: { type: 'string' }, questions: Q_SCHEMA }, ['course', 'questions']) },
  { name: 'add_summary', description: "Save a summary (and optional formulas) to a course's Summaries & formulas section.", inputSchema: S({ course: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, formulas: { type: 'array', items: S({ name: { type: 'string' }, formula: { type: 'string' }, meaning: { type: 'string' } }, ['formula']) } }, ['course', 'title', 'summary']) },
  { name: 'get_study_book', description: "Get a course's Study Book: all its uploaded files joined in order and split by topic (each heading with all its content) or by page. Returns numbered items with title, full text and whether a summary exists. Long books come in batches: pass from to get the next batch.", inputSchema: S({ course: { type: 'string' }, by: { type: 'string', enum: ['topic', 'page'], description: 'Default topic' }, from: { type: 'integer', description: 'First topic/page number to return (default 1)' } }, ['course']) },
  { name: 'add_page_notes', description: "Save a study summary and check questions for Study Book topics or pages (give topic or page number from get_study_book). The summary should keep every heading, definition, list item, author/year and example from the page, said briefly; use '## ' headings, '- ' points and **bold** key terms. Questions: 2-4 per page, mcq (4 options) or flash.", inputSchema: S({ course: { type: 'string' }, pages: { type: 'array', items: S({ topic: { type: 'integer' }, page: { type: 'integer' }, summary: { type: 'string' }, questions: Q_SCHEMA }, ['summary']) } }, ['course', 'pages']) },
  { name: 'add_class_note', description: "Add a note to a course's class log.", inputSchema: S({ course: { type: 'string' }, topic: { type: 'string' }, notes: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD, default today' } }, ['course', 'topic']) },
  { name: 'add_topics', description: "Add topics to a course's topic checklist (skips ones already there).", inputSchema: S({ course: { type: 'string' }, topics: { type: 'array', items: { type: 'string' } } }, ['course', 'topics']) },
  { name: 'add_reminder', description: "Add a reminder (alarm) that notifies the student's phone. repeat: once (needs date), daily, weekdays, or weekly (needs days: 0=Sun … 6=Sat).", inputSchema: S({ title: { type: 'string' }, time: { type: 'string', description: 'HH:MM 24h, Nigeria time' }, repeat: { type: 'string', enum: ['once', 'daily', 'weekdays', 'weekly'] }, date: { type: 'string', description: 'YYYY-MM-DD, for once' }, days: { type: 'array', items: { type: 'integer' } }, note: { type: 'string' }, course: { type: 'string' }, ring_minutes: { type: 'integer', description: 'Keep ringing every minute for this many minutes until the student taps Done (0 = sound once). Default 10.' } }, ['title', 'time', 'repeat']) },
  { name: 'add_deadline', description: 'Add an assignment, test or exam. Set share_with_class to give it to every classmate on StudyMate.', inputSchema: S({ course: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string', enum: ['assignment', 'test', 'exam', 'other'] }, date: { type: 'string', description: 'YYYY-MM-DD' }, time: { type: 'string', description: 'HH:MM 24h, optional' }, share_with_class: { type: 'boolean' } }, ['course', 'title', 'kind', 'date']) },
];
async function mcpCall(env, user, name, a) {
  const db = env.DB, uid = user.id;
  if (name === 'get_overview') {
    const L = await userDocs(db, uid, ['courses', 'classes', 'items', 'cards', 'quizzes', 'settings']);
    const { results: sh } = await db.prepare("SELECT data, username FROM shared WHERE kind = 'items' AND deleted = 0").all();
    const code = (id) => L.courses.find((c) => c.id === id)?.code || '';
    const D = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], t = nowDate(env);
    const done = L.settings.find((s) => s.id === 'main')?.classDone || {};
    const deadlines = [...L.items.filter((i) => !i.done).map((i) => ({ course: code(i.courseId), title: i.title, kind: i.kind, date: i.date, time: i.time || undefined })),
      ...sh.map((r) => ({ ...JSON.parse(r.data), by: r.username })).filter((i) => !done[i.id]).map((i) => ({ course: i.course, title: i.title, kind: i.kind, date: i.date, time: i.time || undefined, shared_by: i.by }))]
      .filter((i) => i.date >= t).sort((x, y) => x.date.localeCompare(y.date));
    return { today: t, student: user.username, courses: L.courses.map((c) => { const qz = L.quizzes.filter((q) => q.courseId === c.id).slice(-10); return { code: c.code, title: c.title || '', topics: (c.topics || []).map((x) => (x.done ? '✓ ' : '') + x.title), questions_saved: L.cards.filter((x) => x.courseId === c.id).length, quiz_average: qz.length ? Math.round(qz.reduce((s, q) => s + q.pct, 0) / qz.length) : null }; }),
      timetable: L.classes.map((c) => `${D[c.day]} ${c.start}-${c.end} ${c.label || code(c.courseId)}${c.venue ? ' @ ' + c.venue : ''}`), deadlines };
  }
  if (name === 'get_course_notes') {
    const c = await courseByCode(db, uid, a.course);
    const L = await userDocs(db, uid, ['logs', 'mats', 'filetext']);
    return { course: c.code, title: c.title || '', class_log: L.logs.filter((l) => l.courseId === c.id).sort((x, y) => y.date.localeCompare(x.date)).map((l) => ({ date: l.date, topic: l.topic, notes: l.notes })),
      summaries: L.mats.filter((m) => m.courseId === c.id).map((m) => ({ title: m.title, summary: m.summary, formulas: m.formulas })),
      files: L.filetext.filter((f) => nrm(f.course) === nrm(c.code)).map((f, i, arr) => ({ name: f.name, scanned: !!f.scanned, text: f.scanned ? '' : String(f.text || '').slice(0, Math.floor(240000 / arr.length)) })) };
  }
  if (name === 'get_weak_spots') {
    const L = await userDocs(db, uid, ['cards', 'courses']);
    const c = a.course ? await courseByCode(db, uid, a.course) : null;
    return { weak: L.cards.filter((x) => (!c || x.courseId === c.id) && x.wrong).sort((x, y) => (y.wrong - (y.right || 0)) - (x.wrong - (x.right || 0))).slice(0, 25).map((x) => ({ course: L.courses.find((k) => k.id === x.courseId)?.code, topic: x.topic, q: x.q, a: x.a, missed: x.wrong, right: x.right || 0 })) };
  }
  if (name === 'add_questions') {
    const c = await courseByCode(db, uid, a.course); let n = 0;
    for (const q of (a.questions || []).slice(0, 60)) {
      if (!q?.q || !q?.a) continue;
      let type = ['flash', 'mcq', 'calc'].includes(q.type) ? q.type : 'flash', options = type === 'mcq' && Array.isArray(q.options) ? q.options.map(String).slice(0, 6) : undefined;
      if (options && !options.includes(String(q.a))) options.push(String(q.a));
      if (type === 'mcq' && !options?.length) type = 'flash';
      await putDoc(db, uid, 'cards', { courseId: c.id, topic: String(q.topic || '').slice(0, 80), type, q: String(q.q), a: String(q.a), options, steps: Array.isArray(q.steps) && q.steps.length ? q.steps.map(String) : undefined, box: 1, next: nowDate(env), right: 0, wrong: 0, via: 'claude' });
      n++;
    }
    return { saved: n, course: c.code };
  }
  if (name === 'add_summary') {
    const c = await courseByCode(db, uid, a.course), title = String(a.title).slice(0, 80);
    const same = (await userDocs(db, uid, ['mats'])).mats.find((m) => m.courseId === c.id && String(m.title).trim().toLowerCase() === title.trim().toLowerCase());
    await putDoc(db, uid, 'mats', { ...(same ? { id: same.id } : {}), courseId: c.id, title, summary: String(a.summary).slice(0, 12000), formulas: (a.formulas || []).filter((f) => f?.formula).slice(0, 30).map((f) => ({ name: String(f.name || ''), formula: String(f.formula), meaning: String(f.meaning || '') })) });
    return { saved: true, course: c.code };
  }
  if (name === 'get_study_book') {
    const c = await courseByCode(db, uid, a.course), b = await studyBook(db, uid, c.code);
    const { results: mine } = await db.prepare("SELECT id FROM docs WHERE user_id = ? AND list = 'booknotes' AND deleted = 0").bind(uid).all();
    const { results: sh } = await db.prepare("SELECT id FROM shared WHERE kind = 'booksum' AND deleted = 0").all();
    const has = new Set([...mine, ...sh].map((r) => r.id));
    const byTopic = a.by !== 'page', L = byTopic ? b.topics : b.pages, from = Math.max(1, +a.from || +a.from_page || 1), out = []; let chars = 0;
    for (let i = from - 1; i < L.length && (chars < 45000 || !out.length); i++) { const p = L[i]; out.push({ [byTopic ? 'topic' : 'page']: i + 1, part: p.part, number: p.num, file: p.fname, title: p.head || (p.src ? 'Original page ' + p.src : ''), has_summary: has.has(p.key), text: p.text }); chars += p.text.length; }
    const last = from - 1 + out.length;
    return { course: c.code, by: byTopic ? 'topic' : 'page', total_topics: b.topics.length, total_pages: b.pages.length, parts: b.docs.map((d, i) => `Part ${i + 1}: ${d.name}`), items: out, next_from: last < L.length ? last + 1 : null };
  }
  if (name === 'add_page_notes') {
    const c = await courseByCode(db, uid, a.course), b = await studyBook(db, uid, c.code); let n = 0;
    for (const it of (a.pages || []).slice(0, 40)) {
      const p = it.topic ? b.topics[(+it.topic || 0) - 1] : b.pages[(+it.page || 0) - 1]; if (!p || !it.summary) continue;
      const qs = (it.questions || []).filter((q) => q?.q && q?.a).slice(0, 6).map((q) => { let o = Array.isArray(q.options) ? q.options.map(String).slice(0, 6) : []; if (o.length && !o.includes(String(q.a))) o.push(String(q.a)); return o.length >= 2 ? { type: 'mcq', q: String(q.q), a: String(q.a), options: o } : { type: 'flash', q: String(q.q), a: String(q.a) }; });
      const rec = { id: p.key, course: c.code, file: p.file, title: (p.head || p.fname).replace(/ \(continued\)$/, ''), sum: String(it.summary).slice(0, 12000), qs, by: 'claude' };
      await putDoc(db, uid, 'booknotes', rec);
      const f = b.files.get(p.file);
      if (f && (f.shared || !f.mine)) await db.prepare('INSERT INTO shared (kind, id, user_id, username, data, updated, deleted) VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated, deleted = 0, username = excluded.username').bind('booksum', p.key, uid, user.username, JSON.stringify(rec), Date.now()).run();
      n++;
    }
    return { saved: n, course: c.code, note: 'Open the course in StudyMate → 📚 Study book → Summary or Both view.' };
  }
  if (name === 'add_class_note') {
    const c = await courseByCode(db, uid, a.course);
    await putDoc(db, uid, 'logs', { courseId: c.id, date: /^\d{4}-\d{2}-\d{2}$/.test(a.date || '') ? a.date : nowDate(env), topic: String(a.topic).slice(0, 120), notes: String(a.notes || '').slice(0, 20000) });
    return { saved: true, course: c.code };
  }
  if (name === 'add_topics') {
    const c = await courseByCode(db, uid, a.course);
    const have = new Set((c.topics || []).map((t) => t.title.toLowerCase()));
    const add = (a.topics || []).map((t) => String(t).trim()).filter((t) => t && !have.has(t.toLowerCase())).slice(0, 60);
    await putDoc(db, uid, 'courses', { ...c, topics: [...(c.topics || []), ...add.map((title) => ({ id: randomHex(6), title, done: false }))] });
    return { added: add.length, course: c.code };
  }
  if (name === 'add_reminder') {
    if (!/^\d{2}:\d{2}$/.test(a.time || '')) throw new Error('time must be HH:MM');
    const repeat = ['once', 'daily', 'weekdays', 'weekly'].includes(a.repeat) ? a.repeat : 'once';
    if (repeat === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(a.date || '')) throw new Error('date (YYYY-MM-DD) is needed for a one-time reminder');
    const c = a.course ? await courseByCode(db, uid, a.course) : null;
    await putDoc(db, uid, 'reminders', { title: String(a.title).slice(0, 100), note: String(a.note || '').slice(0, 200), time: a.time, repeat, date: repeat === 'once' ? a.date : '', days: repeat === 'weekly' ? (a.days || []).map(Number).filter((d) => d >= 0 && d <= 6) : [], courseId: c?.id || '', on: true, ring: a.ring_minutes === undefined ? 10 : Math.max(0, Math.min(30, +a.ring_minutes || 0)) });
    return { saved: true, note: 'The student needs reminders turned on in StudyMate Settings on their phone.' };
  }
  if (name === 'add_deadline') {
    const c = await courseByCode(db, uid, a.course);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a.date || '')) throw new Error('date must be YYYY-MM-DD');
    const v = { title: String(a.title).slice(0, 100), kind: ['assignment', 'test', 'exam', 'other'].includes(a.kind) ? a.kind : 'other', date: a.date, time: /^\d{2}:\d{2}$/.test(a.time || '') ? a.time : '' };
    if (a.share_with_class) { const id = randomHex(8); await db.prepare('INSERT INTO shared (kind, id, user_id, username, data, updated, deleted) VALUES (?, ?, ?, ?, ?, ?, 0)').bind('items', id, uid, user.username, JSON.stringify({ ...v, id, course: c.code }), Date.now()).run(); return { saved: true, shared_with_class: true }; }
    await putDoc(db, uid, 'items', { ...v, courseId: c.id, done: false });
    return { saved: true, course: c.code };
  }
  throw new Error('Unknown tool ' + name);
}
async function handleMCP(request, env, key) {
  if (request.method === 'GET' || request.method === 'DELETE') return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
  if (request.method !== 'POST') return new Response(null, { status: 204 });
  if (!env.DB) return fail('Database not connected', 500);
  await ensureSchema(env.DB);
  const row = await env.DB.prepare('SELECT id, username FROM users WHERE mcp_key = ?').bind(await sha256(key)).first();
  if (!row) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'This StudyMate connector link is not valid any more. Make a new one in StudyMate → Settings → Connect to Claude.' } }, 401);
  const user = { id: row.id, username: row.username };
  let body; try { body = await request.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const one = async (m) => {
    if (!m || m.id === undefined || m.id === null) return null; // notification
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'StudyMate', version: '1.0.0' }, instructions: "StudyMate is the student's study app. Call get_overview first. Use the exact course codes it returns. Save things only when the student asks." });
    if (m.method === 'ping') return ok({});
    if (m.method === 'tools/list') return ok({ tools: MCP_TOOLS });
    if (m.method === 'tools/call') {
      try { const out = await mcpCall(env, user, m.params?.name, m.params?.arguments || {}); return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] }); }
      catch (e) { return ok({ content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true }); }
    }
    if (m.method === 'resources/list') return ok({ resources: [] });
    if (m.method === 'prompts/list') return ok({ prompts: [] });
    return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
  };
  if (Array.isArray(body)) { const out = (await Promise.all(body.map(one))).filter(Boolean); return out.length ? json(out) : new Response(null, { status: 202 }); }
  const out = await one(body);
  return out ? json(out) : new Response(null, { status: 202 });
}

/* ---------------- routes ---------------- */
async function api(request, env, path, ctx) {
  if (!env.DB) return fail('Database not connected. Add the D1 binding named DB.', 500);
  await ensureSchema(env.DB);
  const db = env.DB, method = request.method, url = new URL(request.url);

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
    const recovery = await setRecovery(db, id);
    return json({ token: await newSession(db, id), username: u, recovery });
  }
  if (path === 'login' && method === 'POST') {
    const { username, password } = await readBody(request, 10000);
    const row = await db.prepare('SELECT id, pass, salt, username FROM users WHERE username = ?').bind(String(username || '').trim().toLowerCase()).first();
    if (!row || !safeEqual(await hashPassword(String(password || ''), row.salt), row.pass)) return fail('Wrong username or password.', 401);
    await db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires < ?').bind(row.id, Date.now()).run();
    return json({ token: await newSession(db, row.id), username: row.username });
  }
  if (path === 'reset' && method === 'POST') {
    const { username, recovery, password } = await readBody(request, 10000);
    const row = await db.prepare('SELECT id, username, recovery FROM users WHERE username = ?').bind(String(username || '').trim().toLowerCase()).first();
    if (!row || !row.recovery || !safeEqual(await sha256(normRecovery(recovery)), row.recovery)) return fail('That username and recovery code do not match.', 401);
    await setPassword(db, row.id, password);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.id).run();
    const code = await setRecovery(db, row.id);
    return json({ token: await newSession(db, row.id), username: row.username, recovery: code });
  }
  if (path === 'cron') {
    if (!env.CRON_KEY || !safeEqual(url.searchParams.get('key') || '', env.CRON_KEY)) return fail('Not allowed', 403);
    return json(await runReminders(env, true));
  }
  if (path === 'push/pending' && method === 'POST') {
    // called by the service worker after a push; the subscription endpoint identifies the user
    const { endpoint } = await readBody(request, 5000);
    const sub = await db.prepare('SELECT user_id FROM push_subs WHERE endpoint = ?').bind(String(endpoint || '')).first();
    if (!sub) return json({ notes: [] });
    const { results } = await db.prepare('SELECT id, title, body FROM notes WHERE user_id = ? ORDER BY id').bind(sub.user_id).all();
    if (results.length) await db.prepare('DELETE FROM notes WHERE user_id = ? AND id <= ?').bind(sub.user_id, results[results.length - 1].id).run();
    return json({ notes: results.map((n) => ({ title: n.title, body: n.body })) });
  }

  if (path === 'push/stop' && method === 'POST' && !request.headers.get('authorization')) {
    const { endpoint } = await readBody(request, 5000);
    const sub = await db.prepare('SELECT user_id FROM push_subs WHERE endpoint = ?').bind(String(endpoint || '')).first();
    if (sub) await db.prepare('DELETE FROM ringing WHERE user_id = ?').bind(sub.user_id).run();
    return json({ ok: true });
  }
  if (path === 'push/snooze' && method === 'POST') {
    const { endpoint, title, body, minutes } = await readBody(request, 5000);
    const sub = await db.prepare('SELECT user_id FROM push_subs WHERE endpoint = ?').bind(String(endpoint || '')).first();
    if (!sub) return fail('Unknown subscription', 404);
    const m = Math.min(120, Math.max(1, +minutes || 10));
    await db.prepare('DELETE FROM ringing WHERE user_id = ?').bind(sub.user_id).run();
    await db.prepare('INSERT INTO snoozes (user_id, title, body, due) VALUES (?, ?, ?, ?)').bind(sub.user_id, String(title || 'Reminder').slice(0, 120), String(body || '').slice(0, 300), Date.now() + m * 60000).run();
    return json({ ok: true, due_in_minutes: m });
  }

  const user = await currentUser(request, db);
  if (!user) return fail('Please sign in again.', 401, 'auth');
  if (ctx?.waitUntil) ctx.waitUntil(runReminders(env, false).catch((e) => console.log('reminders', e.message)));

  if (path === 'logout' && method === 'POST') { await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(user.tokenHash).run(); return json({ ok: true }); }
  if (path === 'me' && method === 'GET') {
    const u = await db.prepare('SELECT n FROM ai_usage WHERE user_id = ? AND day = ?').bind(user.id, today()).first();
    const rec = await db.prepare('SELECT recovery, mcp_key FROM users WHERE id = ?').bind(user.id).first();
    const free = typeof env.AI?.run === 'function';
    return json({ username: user.username, owner: isOwner(env, user), hasRecovery: !!rec?.recovery, hasMcp: !!rec?.mcp_key, files: !!env.FILES, ai: { claude: !!env.ANTHROPIC_API_KEY, gemini: !!env.GEMINI_API_KEY, free: free || !!env.GEMINI_API_KEY, vision: free || !!env.ANTHROPIC_API_KEY || !!env.GEMINI_API_KEY, used: u?.n || 0, limit: +(env.AI_DAILY_LIMIT || 80) } });
  }
  if (path === 'password' && method === 'POST') {
    const { old, password } = await readBody(request, 10000);
    const row = await db.prepare('SELECT pass, salt FROM users WHERE id = ?').bind(user.id).first();
    if (!safeEqual(await hashPassword(String(old || ''), row.salt), row.pass)) return fail('Your current password is not right.', 401);
    await setPassword(db, user.id, password);
    await db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(user.id, user.tokenHash).run();
    return json({ ok: true });
  }
  if (path === 'recovery' && method === 'POST') return json({ recovery: await setRecovery(db, user.id) });
  if (path === 'mcp-key' && method === 'POST') { const k = 'sm_' + randomHex(24); await db.prepare('UPDATE users SET mcp_key = ? WHERE id = ?').bind(await sha256(k), user.id).run(); return json({ url: `${url.origin}/mcp/${k}` }); }
  if (path === 'mcp-key' && method === 'DELETE') { await db.prepare('UPDATE users SET mcp_key = NULL WHERE id = ?').bind(user.id).run(); return json({ ok: true }); }
  if (path === 'admin/users' && method === 'GET') {
    if (!isOwner(env, user)) return fail('Only the owner can do this.', 403);
    const { results } = await db.prepare('SELECT username, created FROM users ORDER BY created').all();
    return json({ users: results });
  }
  if (path === 'admin/reset' && method === 'POST') {
    if (!isOwner(env, user)) return fail('Only the owner can do this.', 403);
    const { username, password } = await readBody(request, 10000);
    const row = await db.prepare('SELECT id FROM users WHERE username = ?').bind(String(username || '').trim().toLowerCase()).first();
    if (!row) return fail('No user with that username.', 404);
    await setPassword(db, row.id, password);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.id).run();
    return json({ ok: true });
  }

  /* private data */
  if (path === 'data' && method === 'GET') {
    const now = Date.now();
    const { results } = await db.prepare('SELECT list, id, data FROM docs WHERE user_id = ? AND deleted = 0').bind(user.id).all();
    const lists = {};
    for (const r of results) { (lists[r.list] ||= {})[r.id] = JSON.parse(r.data); }
    return json({ lists, now });
  }
  if (path === 'changes' && method === 'GET') {
    const now = Date.now(), since = +(url.searchParams.get('since') || 0);
    const { results } = await db.prepare('SELECT list, id, data, deleted, updated FROM docs WHERE user_id = ? AND updated > ? ORDER BY updated LIMIT 500').bind(user.id, since).all();
    return json({ changes: results.map((r) => ({ list: r.list, id: r.id, deleted: !!r.deleted, data: r.deleted ? null : JSON.parse(r.data) })), now: results.length === 500 ? results[499].updated : now });
  }
  let m = path.match(/^doc\/([a-z]+)\/([A-Za-z0-9_-]{1,64})$/);
  if (m) {
    const [, list, id] = m;
    if (!LISTS.has(list)) return fail('Unknown list');
    if (method === 'PUT') {
      const obj = await readBody(request, 400000);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail('Bad request');
      obj.id = id;
      await db.prepare('INSERT INTO docs (user_id, list, id, data, updated, deleted) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(user_id, list, id) DO UPDATE SET data = excluded.data, updated = excluded.updated, deleted = 0').bind(user.id, list, id, JSON.stringify(obj), Date.now()).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') { await db.prepare("UPDATE docs SET deleted = 1, data = '{}', updated = ? WHERE user_id = ? AND list = ? AND id = ?").bind(Date.now(), user.id, list, id).run(); return json({ ok: true }); }
  }

  /* class space shared by everyone on this site */
  if (path === 'class' && method === 'GET') {
    const now = Date.now(), since = +(url.searchParams.get('since') || 0);
    const { results } = await db.prepare(`SELECT kind, id, username, data, deleted, updated FROM shared WHERE updated > ?${since ? '' : ' AND deleted = 0'} ORDER BY updated`).bind(since).all();
    return json({ items: results.map((r) => ({ kind: r.kind, id: r.id, by: r.username, deleted: !!r.deleted, updated: r.updated, data: r.deleted ? null : JSON.parse(r.data) })), now });
  }
  m = path.match(/^class\/([a-z]+)\/([A-Za-z0-9_-]{1,64})$/);
  if (m) {
    const [, kind, id] = m;
    if (!SHARED_KINDS.has(kind)) return fail('Unknown kind');
    const cur = await db.prepare('SELECT user_id, deleted FROM shared WHERE kind = ? AND id = ?').bind(kind, id).first();
    const mine = !cur || cur.deleted || cur.user_id === user.id || isOwner(env, user) || kind === 'courseinfo' || kind === 'booksum';
    if (!mine) return fail('Only the person who shared this can change it.', 403);
    if (method === 'PUT') {
      const obj = await readBody(request, 400000);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail('Bad request');
      obj.id = id;
      await db.prepare('INSERT INTO shared (kind, id, user_id, username, data, updated, deleted) VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated = excluded.updated, deleted = 0, username = excluded.username').bind(kind, id, user.id, user.username, JSON.stringify(obj), Date.now()).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') { await db.prepare("UPDATE shared SET deleted = 1, data = '{}', updated = ? WHERE kind = ? AND id = ?").bind(Date.now(), kind, id).run(); return json({ ok: true }); }
  }

  /* files (R2) */
  if (path === 'files' && method === 'GET') {
    const { results } = await db.prepare('SELECT id, username, course, name, type, size, shared, created, user_id = ? AS mine FROM files WHERE user_id = ? OR shared = 1 ORDER BY created DESC').bind(user.id, user.id).all();
    return json({ files: results.map((f) => ({ ...f, mine: !!f.mine, shared: !!f.shared })), enabled: !!env.FILES });
  }
  if (path === 'files' && method === 'POST') {
    if (!env.FILES) return fail('File storage is not set up yet. Add the R2 bucket binding named FILES.', 503, 'no_files');
    const len = +(request.headers.get('content-length') || 0);
    if (!len) return fail('Empty file.');
    if (len > MAX_FILE) return fail('Files can be up to 25 MB.', 413);
    const name = String(url.searchParams.get('name') || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').slice(0, 120);
    const course = String(url.searchParams.get('course') || '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, 20);
    const type = (request.headers.get('content-type') || 'application/octet-stream').slice(0, 100);
    const id = randomHex(12);
    await env.FILES.put(`f/${id}`, request.body, { httpMetadata: { contentType: type } });
    await db.prepare('INSERT INTO files (id, user_id, username, course, name, type, size, shared, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, user.id, user.username, course, name, type, len, url.searchParams.get('shared') === '1' ? 1 : 0, Date.now()).run();
    return json({ id });
  }
  m = path.match(/^files\/([a-f0-9]{24})$/);
  if (m) {
    const f = await db.prepare('SELECT * FROM files WHERE id = ?').bind(m[1]).first();
    if (!f || (f.user_id !== user.id && !f.shared)) return fail('File not found.', 404);
    if (method === 'GET') {
      if (!env.FILES) return fail('File storage is not set up.', 503);
      const obj = await env.FILES.get(`f/${f.id}`);
      if (!obj) return fail('File not found.', 404);
      return new Response(obj.body, { headers: { 'content-type': f.type, 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'cache-control': 'private, max-age=3600' } });
    }
    const can = f.user_id === user.id || isOwner(env, user);
    if (!can) return fail('Only the person who uploaded this can change it.', 403);
    if (method === 'PATCH') { const { shared } = await readBody(request, 1000); await db.prepare('UPDATE files SET shared = ? WHERE id = ?').bind(shared ? 1 : 0, f.id).run(); return json({ ok: true }); }
    if (method === 'DELETE') { if (env.FILES) await env.FILES.delete(`f/${f.id}`); await db.prepare('DELETE FROM files WHERE id = ?').bind(f.id).run(); return json({ ok: true }); }
  }

  /* push subscriptions */
  if (path === 'push/key' && method === 'GET') return json({ key: (await getVapid(db)).pub });
  if (path === 'push/sub' && method === 'POST') {
    const { endpoint } = await readBody(request, 5000);
    if (!/^https:\/\//.test(String(endpoint || ''))) return fail('Bad subscription');
    await db.prepare('INSERT INTO push_subs (endpoint, user_id, created) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id').bind(endpoint, user.id, Date.now()).run();
    return json({ ok: true });
  }
  if (path === 'push/stop' && method === 'POST') { await db.prepare('DELETE FROM ringing WHERE user_id = ?').bind(user.id).run(); return json({ ok: true }); }
  if (path === 'push/unsub' && method === 'POST') { const { endpoint } = await readBody(request, 5000); await db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?').bind(String(endpoint || ''), user.id).run(); return json({ ok: true }); }
  if (path === 'push/test' && method === 'POST') {
    const { results } = await db.prepare('SELECT endpoint FROM push_subs WHERE user_id = ?').bind(user.id).all();
    if (!results.length) return fail('Reminders are not turned on for this phone yet.');
    await db.prepare('INSERT INTO notes (user_id, title, body, created) VALUES (?, ?, ?, ?)').bind(user.id, 'StudyMate reminders are on', 'You will get class, deadline and reading reminders here.', Date.now()).run();
    const vapid = await getVapid(db); const out = [];
    for (const r of results) out.push(await sendPush(db, r.endpoint, vapid));
    return json({ sent: out });
  }

  if (path === 'ai' && method === 'POST') return handleAI(request, env, user);
  if (path === 'tts' && method === 'POST') {
    if (typeof env.AI?.run !== 'function') return fail('Natural voice needs the Workers AI binding.', 503, 'tts_error');
    const { text } = await readBody(request, 5000);
    const t = String(text || '').trim().slice(0, 700);
    if (!t) return fail('Nothing to read');
    const limit = +(env.TTS_DAILY_CHARS || 5000), day = today();
    const row = await db.prepare('SELECT chars FROM tts_usage WHERE user_id = ? AND day = ?').bind(user.id, day).first();
    if ((row?.chars || 0) + t.length > limit) return fail("Today's natural-voice allowance is used up. Using the phone voice until tomorrow.", 429, 'tts_quota');
    let audio = null, lastErr = '';
    for (const [model, input] of [[env.TTS_MODEL, { text: t }], ['@cf/deepgram/aura-2-en', { text: t }], ['@cf/deepgram/aura-1', { text: t }], ['@cf/myshell-ai/melotts', { prompt: t, lang: 'en' }]]) {
      if (!model) continue;
      try {
        const out = await env.AI.run(model, input);
        if (out instanceof ReadableStream) audio = new Uint8Array(await new Response(out).arrayBuffer());
        else if (out instanceof ArrayBuffer) audio = new Uint8Array(out);
        else if (out instanceof Uint8Array) audio = out;
        else if (out?.audio) audio = Uint8Array.from(atob(out.audio), (ch) => ch.charCodeAt(0));
        if (audio && audio.length > 200) break;
        audio = null; lastErr = model + ': no audio';
      } catch (e) { lastErr = model + ': ' + (e?.message || e); console.log('tts', lastErr); if (isQuota(e?.message)) break; }
    }
    if (!audio) return fail(isQuota(lastErr) ? 'The free AI allowance for today is used up. Using the phone voice.' : 'Natural voice is not available right now (' + lastErr.slice(0, 80) + '). Using the phone voice.', 503, 'tts_error');
    await db.prepare('INSERT INTO tts_usage (user_id, day, chars) VALUES (?, ?, ?) ON CONFLICT(user_id, day) DO UPDATE SET chars = chars + excluded.chars').bind(user.id, day, t.length).run();
    return new Response(audio, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=86400' } });
  }
  return fail('Not found', 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const mk = url.pathname.match(/^\/mcp\/(sm_[a-f0-9]{48})\/?$/);
    if (mk) { try { return await handleMCP(request, env, mk[1]); } catch (e) { console.log(e.stack || e.message); return fail('Server error', 500); } }
    if (url.pathname.startsWith('/api/')) {
      try { return await api(request, env, url.pathname.slice(5).replace(/\/+$/, ''), ctx); }
      catch (e) { console.log(e.stack || e.message); return fail(e.status ? e.message : 'Server error. Please try again.', e.status || 500, e.code); }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) { if (env.DB) { await ensureSchema(env.DB); ctx.waitUntil(runReminders(env, true)); } },
};
