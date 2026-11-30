// Marker lesson server (Cloudflare Worker).
// Keeps your Anthropic API key secret: the website talks to this Worker,
// and only this Worker talks to Anthropic using the ANTHROPIC_API_KEY secret.

const ALLOWED_ORIGINS = ['https://bhavicodey.github.io']; // sites allowed to use this server
const MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
const MAX_TOKENS = 4096;   // cap on each reply's length
const PER_MINUTE = 20;     // requests allowed per visitor per minute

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

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);

    if (req.method === 'OPTIONS') {
      return allowed ? new Response(null, { status: 204, headers: cors(origin) }) : new Response(null, { status: 403 });
    }
    if (!allowed) return fail(403, 'This site is not allowed to use this server.');
    if (req.method !== 'POST') return fail(405, 'Use POST.', origin);
    if (!env.ANTHROPIC_API_KEY) return fail(500, 'The ANTHROPIC_API_KEY secret is not set.', origin);

    // Simple per-visitor rate limit.
    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter(t => now - t < 60000);
    if (recent.length >= PER_MINUTE) return fail(429, 'Too many requests. Wait a minute and try again.', origin);
    recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 5000) hits.clear();

    let body;
    try { body = await req.json(); } catch { return fail(400, 'Bad request.', origin); }

    // Only forward the fields the app needs, with limits applied.
    const clean = {
      model: MODELS.includes(body.model) ? body.model : MODELS[0],
      max_tokens: Math.min(Number(body.max_tokens) || 1024, MAX_TOKENS),
      stream: true,
      messages: Array.isArray(body.messages) ? body.messages.slice(-12) : [],
    };
    const payload = JSON.stringify(clean);
    if (payload.length > 4000000) return fail(413, 'Request too large.', origin);

    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: payload,
    });

    const headers = new Headers(cors(origin));
    headers.set('content-type', upstream.headers.get('content-type') || 'text/event-stream');
    headers.set('cache-control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
