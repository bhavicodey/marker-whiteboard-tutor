// Marker lesson server (Cloudflare Worker). Free to run: lessons use the Gemini API free tier.
// POST /              -> lessons (GEMINI_API_KEY secret), streamed back in the format the app reads
// POST /tts           -> natural voice audio (Workers AI binding: AI); the app uses the browser voice when it's out
// POST /auth/google   -> sign in with a Google ID token, returns a session
// POST /auth/logout, DELETE /auth/account -> end the session / erase the account
// GET/PUT/DELETE /topics[/id] -> saved topics for the signed-in user (KV binding: STORE)

const ALLOWED_ORIGINS = ['https://marker-tutor.pages.dev'];
const GOOGLE_CLIENT_ID = '383168059232-kbmkk7tspd4m2s91qcb1obpo7604k581.apps.googleusercontent.com';
const MODELS = ['gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const VOICES = ['apollo', 'thalia', 'orion', 'luna', 'athena', 'helena', 'arcas', 'zeus'];
const MAX_TOKENS = 4096;
const PER_MINUTE = 20;
const TTS_PER_MINUTE = 40;
const MAX_TTS_CHARS = 1200;
const SESSION_DAYS = 30;
const hits = new Map();
let jwks = null, jwksAt = 0;

function cors(origin) {
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, authorization', 'Access-Control-Max-Age': '86400', 'Vary': 'Origin' };
}
function fail(status, message, origin) {
  return new Response(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message } }), { status, headers: { 'content-type': 'application/json', ...(origin ? cors(origin) : {}) } });
}
function json(data, origin, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(origin) } });
}
function limited(key, max) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter(t => now - t < 60000);
  if (recent.length >= max) return true;
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}
function b64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
async function verifyGoogle(token) {
  const [h, p, sig] = String(token).split('.');
  if (!h || !p || !sig) throw new Error('Bad token');
  const header = JSON.parse(new TextDecoder().decode(b64url(h)));
  const claims = JSON.parse(new TextDecoder().decode(b64url(p)));
  if (header.alg !== 'RS256') throw new Error('Bad token');
  if (!jwks || Date.now() - jwksAt > 3600000) {
    jwks = (await (await fetch('https://www.googleapis.com/oauth2/v3/certs')).json()).keys;
    jwksAt = Date.now();
  }
  const jwk = jwks.find(k => k.kid === header.kid);
  if (!jwk) throw new Error('Unknown key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(sig), new TextEncoder().encode(h + '.' + p));
  if (!ok) throw new Error('Bad signature');
  if (claims.aud !== GOOGLE_CLIENT_ID) throw new Error('Wrong app');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw new Error('Wrong issuer');
  if (claims.exp * 1000 < Date.now()) throw new Error('Expired');
  return claims;
}
async function whoIs(req, env) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer ([A-Za-z0-9-]{20,80})$/);
  if (!m) return null;
  return await env.STORE.get('s:' + m[1]);
}

function toGemini(messages) {
  const out = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (Array.isArray(m.content) ? m.content : []);
    const parts = [];
    for (const b of blocks) {
      if (b.type === 'text' && b.text) parts.push({ text: b.text });
      else if ((b.type === 'image' || b.type === 'document') && b.source && b.source.type === 'base64') parts.push({ inlineData: { mimeType: b.source.media_type, data: b.source.data } });
      else if (b.type === 'document' && b.source && b.source.type === 'text') parts.push({ text: b.source.data });
    }
    if (!parts.length) continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(...parts); else out.push({ role, parts });
  }
  return out;
}
function sseFromGemini(rd, firstBytes, origin) {
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(), enc = new TextEncoder();
  const send = o => w.write(enc.encode('data: ' + JSON.stringify(o) + '\n\n'));
  (async () => {
    const dec = new TextDecoder();
    let buf = '', pending = firstBytes;
    try {
      for (;;) {
        let value;
        if (pending) { value = pending; pending = null; } else { const x = await rd.read(); if (x.done) break; value = x.value; }
        buf += dec.decode(value, { stream: true });
        let k;
        while ((k = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, k).trim(); buf = buf.slice(k + 1);
          if (!line.startsWith('data:')) continue;
          let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
          if (ev.error) { await send({ type: 'error', error: { type: 'api_error', message: ev.error.message || 'Gemini error' } }); continue; }
          const c = (ev.candidates || [])[0];
          const t = ((c && c.content && c.content.parts) || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
          if (t) await send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } });
        }
      }
      await send({ type: 'message_stop' });
    } catch (e) {
      try { await send({ type: 'error', error: { type: 'api_error', message: 'The lesson stream was cut off.' } }); } catch {}
    } finally { try { await w.close(); } catch {} }
  })();
  const h = new Headers(cors(origin));
  h.set('content-type', 'text/event-stream'); h.set('cache-control', 'no-store');
  return new Response(readable, { status: 200, headers: h });
}

async function speech(env, raw, voice, origin) {
  const text = String(raw || '').slice(0, MAX_TTS_CHARS).trim();
  if (!text) return fail(400, 'No text.', origin);
  const speaker = VOICES.includes(voice) ? voice : VOICES[0];
  let audio = null, err = '';
  try { audio = await env.AI.run('@cf/deepgram/aura-2-en', { text, speaker, encoding: 'mp3' }, { returnRawResponse: true }); } catch (e) { err = String(e && e.message || e); }
  const h = new Headers(cors(origin));
  h.set('cache-control', 'no-store');
  if (audio && (audio.status || 200) < 300) { h.set('content-type', 'audio/mpeg'); return new Response(audio.body, { status: 200, headers: h }); }
  if ((audio && audio.status === 429) || /4006|neurons|daily free allocation/i.test(err)) return fail(429, 'Natural voices are used up for today.', origin);
  return fail(503, 'The voice hiccuped. Try again.', origin);
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);
    if (req.method === 'OPTIONS') return allowed ? new Response(null, { status: 204, headers: cors(origin) }) : new Response(null, { status: 403 });
    if (!allowed) return fail(403, 'This site is not allowed to use this server.');
    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    const path = new URL(req.url).pathname;

    if (path === '/auth/google' || path === '/auth/logout' || path === '/auth/account' || path.startsWith('/topics')) {
      if (!env.STORE) return fail(500, 'The KV binding (STORE) is not set.', origin);
      if (limited('acct:' + ip, 60)) return fail(429, 'Too many requests.', origin);
      if (path === '/auth/google' && req.method === 'POST') {
        let body;
        try { body = await req.json(); } catch { return fail(400, 'Bad request.', origin); }
        let c;
        try { c = await verifyGoogle(body.credential); } catch (e) { return fail(401, 'Google sign-in failed: ' + e.message, origin); }
        const user = { id: c.sub, email: c.email || '', name: c.name || '', picture: c.picture || '' };
        const session = crypto.randomUUID() + '-' + crypto.randomUUID();
        await env.STORE.put('s:' + session, c.sub, { expirationTtl: SESSION_DAYS * 86400 });
        await env.STORE.put('u:' + c.sub, JSON.stringify(user));
        return json({ session, user }, origin);
      }
      const uid = await whoIs(req, env);
      if (!uid) return fail(401, 'Please sign in again.', origin);
      if (path === '/auth/logout' && req.method === 'POST') {
        const m = (req.headers.get('Authorization') || '').match(/^Bearer (.+)$/);
        if (m) await env.STORE.delete('s:' + m[1]);
        return new Response(null, { status: 204, headers: cors(origin) });
      }
      if (path === '/auth/account' && req.method === 'DELETE') {
        let cur;
        do { cur = await env.STORE.list({ prefix: 't:' + uid + ':', cursor: cur && cur.cursor }); for (const k of cur.keys) await env.STORE.delete(k.name); } while (!cur.list_complete);
        await env.STORE.delete('u:' + uid);
        const m = (req.headers.get('Authorization') || '').match(/^Bearer (.+)$/);
        if (m) await env.STORE.delete('s:' + m[1]);
        return new Response(null, { status: 204, headers: cors(origin) });
      }
      if (path === '/topics' && req.method === 'GET') {
        const list = await env.STORE.list({ prefix: 't:' + uid + ':', limit: 100 });
        return json({ topics: list.keys.map(k => k.metadata).filter(Boolean) }, origin);
      }
      const id = decodeURIComponent(path.slice('/topics/'.length));
      if (!/^[A-Za-z0-9-]{6,64}$/.test(id)) return fail(400, 'Bad topic id.', origin);
      const key = 't:' + uid + ':' + id;
      if (req.method === 'GET') {
        const v = await env.STORE.get(key);
        return v ? new Response(v, { headers: { 'content-type': 'application/json', ...cors(origin) } }) : fail(404, 'Not found.', origin);
      }
      if (req.method === 'DELETE') {
        await env.STORE.delete(key);
        return new Response(null, { status: 204, headers: cors(origin) });
      }
      if (req.method === 'PUT') {
        const text = await req.text();
        if (text.length > 300000) return fail(413, 'Too large.', origin);
        let t;
        try { t = JSON.parse(text); } catch { return fail(400, 'Bad request.', origin); }
        const rec = { id, title: String(t.title || 'Untitled').slice(0, 200), style: t.style === 'practice' ? 'practice' : 'lesson', level: String(t.level || '').slice(0, 40), outline: (Array.isArray(t.outline) ? t.outline : []).slice(0, 12).map(x => String(x).slice(0, 80)), curTopic: Number(t.curTopic) || 0, done: (Array.isArray(t.done) ? t.done : []).filter(Number.isInteger).slice(0, 12), material: String(t.material || '').slice(0, 100000), docs: (Array.isArray(t.docs) ? t.docs : []).slice(0, 12).map(x => String(x).slice(0, 120)), updatedAt: Date.now() };
        const meta = { id, title: rec.title.slice(0, 120), style: rec.style, total: rec.outline.length, doneCount: rec.done.length, updatedAt: rec.updatedAt };
        await env.STORE.put(key, JSON.stringify(rec), { metadata: meta });
        return new Response(null, { status: 204, headers: cors(origin) });
      }
      return fail(405, 'Not allowed.', origin);
    }

    if (path === '/tts' && req.method === 'GET') {
      if (limited('tts:' + ip, TTS_PER_MINUTE)) return fail(429, 'Too many voice requests.', origin);
      const q = new URL(req.url).searchParams;
      return speech(env, q.get('t'), q.get('v'), origin);
    }
    if (req.method !== 'POST') return fail(405, 'Use POST.', origin);
    let body;
    try { body = await req.json(); } catch { return fail(400, 'Bad request.', origin); }

    if (path === '/tts') {
      if (limited('tts:' + ip, TTS_PER_MINUTE)) return fail(429, 'Too many voice requests.', origin);
      return speech(env, body.text, body.voice, origin);
    }

    if (!env.GEMINI_API_KEY) return fail(500, 'The GEMINI_API_KEY secret is not set.', origin);
    if (limited(ip, PER_MINUTE)) return fail(429, 'Too many requests. Wait a minute and try again.', origin);
    const contents = toGemini(Array.isArray(body.messages) ? body.messages.slice(-12) : []);
    if (!contents.length) return fail(400, 'No message.', origin);
    const max = Math.min(Number(body.max_tokens) || 1024, MAX_TOKENS);
    if (JSON.stringify(contents).length > 4000000) return fail(413, 'Request too large.', origin);
    const order = [MODELS.includes(body.model) ? body.model : MODELS[0], ...MODELS].filter((m, i, a) => a.indexOf(m) === i);
    const ctrls = [];
    const start = async (model) => {
      const c = new AbortController(); ctrls.push(c);
      const think = model.startsWith('gemini-2.5') ? { thinkingBudget: 0 } : { thinkingLevel: 'minimal' };
      const call = (cfg) => fetch(GEMINI + model + ':streamGenerateContent?alt=sse', { method: 'POST', signal: c.signal, headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: max, temperature: 0.7, ...cfg } }) });
      let r = await call({ thinkingConfig: think });
      if (r.status === 400) r = await call({});
      if (!r.ok) { const e = new Error('upstream'); e.r = r; throw e; }
      const rd = r.body.getReader();
      const first = await rd.read();
      if (first.done) throw new Error('empty');
      return { rd, bytes: first.value, c };
    };
    // Start the first model; if it hasn't begun answering in 1.2s (or fails), race the next one too.
    let last = null;
    let queue = order.slice();
    const tryRace = () => new Promise((resolve) => {
      let live = 0, done = false;
      const launch = () => {
        if (done || !queue.length) { if (!live && !done) { done = true; resolve(null); } return; }
        const m = queue.shift(); live++;
        start(m).then(w => { if (done) { try { w.c.abort(); } catch {} return; } done = true; resolve(w); },
          e => { live--; if (e && e.r) last = e.r; if (!done) launch(); });
      };
      launch();
      setTimeout(() => { if (!done && live < 2) launch(); }, 1200);
    });
    const win = await tryRace();
    if (win) { for (const c of ctrls) if (c !== win.c) { try { c.abort(); } catch {} } return sseFromGemini(win.rd, win.bytes, origin); }
    let msg = 'The lesson service is unavailable.';
    try { msg = ((await last.json()).error || {}).message || msg; } catch {}
    const busy = last && last.status === 429;
    return fail(busy ? 429 : 502, busy ? 'Marker has hit today\'s free limit. Try again later.' : msg, origin);
  },
};
