// Marker lesson server (Cloudflare Worker).
// POST /              -> Claude lessons (ANTHROPIC_API_KEY secret)
// POST /tts           -> natural voice audio (Workers AI binding: AI)
// POST /auth/google   -> sign in with a Google ID token, returns a session
// POST /auth/logout   -> end the session
// GET/PUT/DELETE /topics[/id] -> saved topics for the signed-in user (KV binding: STORE)

const ALLOWED_ORIGINS = ['https://marker-tutor.pages.dev'];
const GOOGLE_CLIENT_ID = '383168059232-kbmkk7tspd4m2s91qcb1obpo7604k581.apps.googleusercontent.com';
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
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

    if (req.method !== 'POST') return fail(405, 'Use POST.', origin);
    let body;
    try { body = await req.json(); } catch { return fail(400, 'Bad request.', origin); }

    if (path === '/tts') {
      if (!env.AI) return fail(500, 'The Workers AI binding (AI) is not set.', origin);
      if (limited('tts:' + ip, TTS_PER_MINUTE)) return fail(429, 'Too many voice requests.', origin);
      const text = String(body.text || '').slice(0, MAX_TTS_CHARS).trim();
      if (!text) return fail(400, 'No text.', origin);
      const speaker = VOICES.includes(body.voice) ? body.voice : VOICES[0];
      const audio = await env.AI.run('@cf/deepgram/aura-2-en', { text, speaker, encoding: 'mp3' }, { returnRawResponse: true });
      const h = new Headers(cors(origin));
      h.set('content-type', 'audio/mpeg');
      h.set('cache-control', 'no-store');
      return new Response(audio.body, { status: audio.status || 200, headers: h });
    }

    if (!env.ANTHROPIC_API_KEY) return fail(500, 'The ANTHROPIC_API_KEY secret is not set.', origin);
    if (limited(ip, PER_MINUTE)) return fail(429, 'Too many requests. Wait a minute and try again.', origin);
    const clean = { model: MODELS.includes(body.model) ? body.model : MODELS[0], max_tokens: Math.min(Number(body.max_tokens) || 1024, MAX_TOKENS), stream: true, messages: Array.isArray(body.messages) ? body.messages.slice(-12) : [] };
    const payload = JSON.stringify(clean);
    if (payload.length > 4000000) return fail(413, 'Request too large.', origin);
    const call = (p) => fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, body: p });
    let upstream = await call(JSON.stringify({ ...clean, thinking: { type: 'disabled' } }));
    if (upstream.status === 400) upstream = await call(payload);
    const headers = new Headers(cors(origin));
    headers.set('content-type', upstream.headers.get('content-type') || 'text/event-stream');
    headers.set('cache-control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
