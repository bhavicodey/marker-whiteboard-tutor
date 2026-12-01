// Marker lesson server (Cloudflare Worker).
// POST /     -> Claude lessons (uses the ANTHROPIC_API_KEY secret)
// POST /tts  -> natural voice audio (uses the Workers AI binding named AI)

const ALLOWED_ORIGINS = ['https://bhavicodey.github.io']; // sites allowed to use this server
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
const VOICES = ['thalia', 'luna', 'athena', 'helena', 'orion', 'apollo', 'arcas', 'zeus'];
const MAX_TOKENS = 4096;   // cap on each reply's length
const PER_MINUTE = 20;     // lesson requests per visitor per minute
const TTS_PER_MINUTE = 40; // voice requests per visitor per minute
const MAX_TTS_CHARS = 1200;

const hits = new Map();

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function fail(status, message, origin) {
  return new Response(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message } }), {
    status,
    headers: { 'content-type': 'application/json', ...(origin ? cors(origin) : {}) },
  });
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

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);

    if (req.method === 'OPTIONS') {
      return allowed ? new Response(null, { status: 204, headers: cors(origin) }) : new Response(null, { status: 403 });
    }
    if (!allowed) return fail(403, 'This site is not allowed to use this server.');
    if (req.method !== 'POST') return fail(405, 'Use POST.', origin);

    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    const path = new URL(req.url).pathname;

    let body;
    try { body = await req.json(); } catch { return fail(400, 'Bad request.', origin); }

    if (path === '/tts') {
      if (!env.AI) return fail(500, 'The Workers AI binding (AI) is not set.', origin);
      if (limited('tts:' + ip, TTS_PER_MINUTE)) return fail(429, 'Too many voice requests.', origin);
      const text = String(body.text || '').slice(0, MAX_TTS_CHARS).trim();
      if (!text) return fail(400, 'No text.', origin);
      const speaker = VOICES.includes(body.voice) ? body.voice : VOICES[0];
      const audio = await env.AI.run('@cf/deepgram/aura-2-en', { text, speaker, encoding: 'mp3' }, { returnRawResponse: true });
      const headers = new Headers(cors(origin));
      headers.set('content-type', 'audio/mpeg');
      headers.set('cache-control', 'no-store');
      return new Response(audio.body, { status: audio.status || 200, headers });
    }

    if (!env.ANTHROPIC_API_KEY) return fail(500, 'The ANTHROPIC_API_KEY secret is not set.', origin);
    if (limited(ip, PER_MINUTE)) return fail(429, 'Too many requests. Wait a minute and try again.', origin);

    // Only forward the fields the app needs, with limits applied.
    const clean = {
      model: MODELS.includes(body.model) ? body.model : MODELS[0],
      max_tokens: Math.min(Number(body.max_tokens) || 1024, MAX_TOKENS),
      stream: true,
      messages: Array.isArray(body.messages) ? body.messages.slice(-12) : [],
    };
    const payload = JSON.stringify(clean);
    if (payload.length > 4000000) return fail(413, 'Request too large.', origin);

    const call = (p) => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: p,
    });
    // Thinking off = replies start right away. If a model refuses that setting, retry without it.
    let upstream = await call(JSON.stringify({ ...clean, thinking: { type: 'disabled' } }));
    if (upstream.status === 400) upstream = await call(payload);

    const headers = new Headers(cors(origin));
    headers.set('content-type', upstream.headers.get('content-type') || 'text/event-stream');
    headers.set('cache-control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
