// Marker lesson server (Cloudflare Worker). Free to run: lessons use the Gemini API free tier.
// POST /              -> lessons (GEMINI_API_KEY secret), streamed back in the format the app reads
// POST /tts           -> natural voice audio (Workers AI binding: AI, then Gemini speech as a backup)
// POST /auth/google   -> sign in with a Google ID token, returns a session
// POST /auth/logout, DELETE /auth/account -> end the session / erase the account
// GET/PUT/DELETE /topics[/id] -> saved topics for the signed-in user (KV binding: STORE)

const ALLOWED_ORIGINS = ['https://marker-tutor.pages.dev'];
const GOOGLE_CLIENT_ID = '383168059232-kbmkk7tspd4m2s91qcb1obpo7604k581.apps.googleusercontent.com';
const MODELS = ['gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const GVOICE = { apollo: 'Puck', orion: 'Orus', arcas: 'Charon', zeus: 'Fenrir', thalia: 'Kore', luna: 'Aoede', athena: 'Leda', helena: 'Zephyr' };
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
function wav(b64, rate) {
  const pcm = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const buf = new ArrayBuffer(44 + pcm.length), v = new DataView(buf);
  const w = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length, true);
  new Uint8Array(buf, 44).set(pcm);
  return buf;
}
async function geminiVoice(env, text, voice) {
  const r = await fetch(GEMINI + 'gemini-3.1-flash-tts-preview:generateContent', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GVOICE[voice] || 'Puck' } } } } }) });
  if (!r.ok) return null;
  const j = await r.json();
  const part = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  const d = part.find(x => x.inlineData && x.inlineData.data);
  if (!d) return null;
  const m = /rate=(\d+)/.exec(d.inlineData.mimeType || '');
  return wav(d.inlineData.data, m ? Number(m[1]) : 24000);
}
function sseFromGemini(upstream, origin) {
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(), enc = new TextEncoder();
  const send = o => w.write(enc.encode('data: ' + JSON.stringify(o) + '\n\n'));
  (async () => {
    const rd = upstream.body.getReader(), dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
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
      if (limited('tts:' + ip, TTS_PER_MINUTE)) return fail(429, 'Too many voice requests.', origin);
      const text = String(body.text || '').slice(0, MAX_TTS_CHARS).trim();
      if (!text) return fail(400, 'No text.', origin);
      const speaker = VOICES.includes(body.voice) ? body.voice : VOICES[0];
      let audio = null;
      try { audio = await env.AI.run('@cf/deepgram/aura-2-en', { text, speaker, encoding: 'mp3' }, { returnRawResponse: true }); } catch { audio = null; }
      const h = new Headers(cors(origin));
      h.set('cache-control', 'no-store');
      if (audio && (audio.status || 200) < 300) { h.set('content-type', 'audio/mpeg'); return new Response(audio.body, { status: 200, headers: h }); }
      if (env.GEMINI_API_KEY) {
        let g = null;
        try { g = await geminiVoice(env, text, speaker); } catch { g = null; }
        if (g) { h.set('content-type', 'audio/wav'); return new Response(g, { status: 200, headers: h }); }
      }
      return fail(429, 'Natural voices are used up for today.', origin);
    }

    if (!env.GEMINI_API_KEY) return fail(500, 'The GEMINI_API_KEY secret is not set.', origin);
    if (limited(ip, PER_MINUTE)) return fail(429, 'Too many requests. Wait a minute and try again.', origin);
    const contents = toGemini(Array.isArray(body.messages) ? body.messages.slice(-12) : []);
    if (!contents.length) return fail(400, 'No message.', origin);
    const max = Math.min(Number(body.max_tokens) || 1024, MAX_TOKENS);
    if (JSON.stringify(contents).length > 4000000) return fail(413, 'Request too large.', origin);
    const order = [MODELS.includes(body.model) ? body.model : MODELS[0], ...MODELS].filter((m, i, a) => a.indexOf(m) === i);
    let last = null;
    for (const model of order) {
      const think = model.startsWith('gemini-2.5') ? { thinkingBudget: 0 } : { thinkingLevel: 'minimal' };
      const call = (cfg) => fetch(GEMINI + model + ':streamGenerateContent?alt=sse', { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: max, temperature: 0.7, ...cfg } }) });
      let r = await call({ thinkingConfig: think });
      if (r.status === 400) r = await call({});
      if (r.ok) return sseFromGemini(r, origin);
      last = r;
      if (![429, 404, 500, 503].includes(r.status)) break;
    }
    let msg = 'The lesson service is unavailable.';
    try { msg = ((await last.json()).error || {}).message || msg; } catch {}
    return fail(last.status === 429 ? 429 : 502, last.status === 429 ? 'Marker has hit today\'s free limit. Try again later.' : msg, origin);
  },
};
