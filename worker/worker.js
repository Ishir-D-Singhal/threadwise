/* Threadwise AI Worker
   Sits between the app and Google Gemini. It holds your Gemini key, so users never need one.
   - Only logged-in Threadwise users can use it (checks their Firebase login).
   - Counts the Free plan limits itself, so they can't be got around in the browser.
   - Reads who is Pro from Firestore (users/{uid}.plan == "pro", optional proUntil in ms).

   Routes (POST, JSON):
     /v1/chat/completions   OpenAI-style chat (text or photos). Header X-TW-Meter: outfit | upload | (nothing)
     /v1/search             { prompt } → Gemini with Google Search (used by Scents, Pro only)
*/

const GEM = 'https://generativelanguage.googleapis.com/v1beta';
const JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const MAX_BODY = 12 * 1024 * 1024; // photos are sent as text, so allow a few MB

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const okOrigin = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : (allowed[0] || ''),
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-TW-Meter',
      'Access-Control-Expose-Headers': 'X-TW-Usage',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const out = (obj, status = 200, extra = {}) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', ...extra } });
    const fail = (status, code, message, extra) => out({ error: { code, message } }, status, extra);

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!okOrigin) return fail(403, 'origin', 'This address is not allowed to use the Threadwise AI.');
    const path = new URL(req.url).pathname;
    if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/search'].includes(path)) return fail(404, 'not_found', 'Not found.');
    if (!env.GEMINI_KEY) return fail(500, 'setup', 'The Worker has no Gemini key yet (GEMINI_KEY secret).');

    // 1. who is this?
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    let uid;
    try { uid = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID); }
    catch (e) { return fail(401, 'login', 'Please log in again to use the stylist.'); }

    // 2. read the request
    const len = +req.headers.get('Content-Length') || 0;
    if (len > MAX_BODY) return fail(413, 'too_big', 'That photo is too big.');
    let body;
    try { const t = await req.text(); if (t.length > MAX_BODY) return fail(413, 'too_big', 'That photo is too big.'); body = JSON.parse(t); }
    catch (e) { return fail(400, 'bad_request', 'Bad request.'); }

    // 3. plan + limits
    const pro = await isPro(uid, token, env, ctx);
    const search = path === '/v1/search';
    if (search && !pro) return fail(402, 'pro_only', 'Scents is a Pro feature.');
    let meter = String(req.headers.get('X-TW-Meter') || '').toLowerCase();
    if (!['outfit', 'upload'].includes(meter)) meter = '';
    const limits = {
      outfits: num(env.FREE_OUTFITS_PER_DAY, 2),
      uploads: num(env.FREE_UPLOADS_TOTAL, 15),
      calls: pro ? num(env.PRO_CALLS_PER_DAY, 300) : num(env.FREE_CALLS_PER_DAY, 40),
    };
    const usage = env.USAGE.get(env.USAGE.idFromName(uid));
    const held = await (await usage.fetch('https://usage/reserve', { method: 'POST', body: JSON.stringify({ meter, pro, limits }) })).json();
    if (!held.ok) {
      const msg = held.why === 'outfits' ? `You've used today's ${limits.outfits} free outfit picks. More tomorrow, or get Pro for unlimited.`
        : held.why === 'uploads' ? `You've added ${limits.uploads} pieces, the most on the Free plan. Get Pro to keep adding.`
        : 'You\'ve reached today\'s limit for the stylist. It resets tomorrow.';
      return fail(402, 'limit_' + held.why, msg, { 'X-TW-Usage': JSON.stringify(held.usage) });
    }
    const refund = () => usage.fetch('https://usage/refund', { method: 'POST', body: JSON.stringify({ meter }) });

    // 4. ask Gemini
    let res;
    try { res = search ? await gemSearch(body, env) : await gemChat(body, env); }
    catch (e) { ctx.waitUntil(refund()); return fail(502, 'upstream', 'Couldn\'t reach the AI. Try again.'); }
    if (!res.ok) {
      ctx.waitUntil(refund());
      const busy = res.status === 429 || res.status === 503;
      return fail(busy ? 429 : 502, busy ? 'busy' : 'upstream', busy ? 'The stylist is very busy right now. Try again in a minute.' : 'The AI had a problem. Try again.');
    }
    const data = await res.json();
    if (search) {
      const c = (data.candidates && data.candidates[0]) || {};
      const text = ((c.content && c.content.parts) || []).map(x => x.text || '').join('');
      const sources = (((c.groundingMetadata || {}).groundingChunks) || []).map(g => g && g.web)
        .filter(w => w && /^https:\/\//.test(w.uri || '')).slice(0, 6).map(w => ({ title: String(w.title || 'source'), uri: String(w.uri) }));
      return out({ text, sources }, 200, { 'X-TW-Usage': JSON.stringify(held.usage) });
    }
    return out(data, 200, { 'X-TW-Usage': JSON.stringify(held.usage) });
  },
};

const num = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };

/* ---------- Gemini calls (the model is chosen here, never by the browser) ---------- */
function hasImage(messages) {
  return messages.some(m => Array.isArray(m && m.content) && m.content.some(p => p && p.type === 'image_url'));
}
async function gemChat(body, env) {
  const messages = Array.isArray(body.messages) ? body.messages.slice(-40) : null;
  if (!messages || !messages.length) throw new Error('no messages');
  const vision = hasImage(messages);
  const model = vision ? (env.VISION_MODEL || 'gemini-3.8-flash') : (env.TEXT_MODEL || 'gemini-3.8-flash');
  const t = +body.temperature;
  return fetch(GEM + '/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.GEMINI_KEY },
    body: JSON.stringify({ model, messages, temperature: Number.isFinite(t) ? Math.min(Math.max(t, 0), 1.2) : 0.7, max_tokens: 8192 }),
  });
}
async function gemSearch(body, env) {
  const prompt = String(body.prompt || '').slice(0, 20000);
  if (!prompt) throw new Error('no prompt');
  const model = env.TEXT_MODEL || 'gemini-3.8-flash';
  return fetch(GEM + '/models/' + encodeURIComponent(model) + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.2 } }),
  });
}

/* ---------- Pro: read users/{uid} from Firestore with the user's own login (cached 5 minutes) ---------- */
async function isPro(uid, token, env, ctx) {
  const key = new Request('https://tw-cache.internal/pro/' + encodeURIComponent(uid));
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return (await hit.text()) === '1';
  let pro = false;
  try {
    const r = await fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/users/${encodeURIComponent(uid)}`,
      { headers: { Authorization: 'Bearer ' + token } });
    if (r.ok) {
      const f = (await r.json()).fields || {};
      const plan = f.plan && f.plan.stringValue;
      const until = f.proUntil ? +(f.proUntil.integerValue || f.proUntil.doubleValue || 0) : 0;
      pro = plan === 'pro' && (!until || until > Date.now());
    }
  } catch (e) { /* treat as Free if Firestore can't be read */ }
  ctx.waitUntil(cache.put(key, new Response(pro ? '1' : '0', { headers: { 'Cache-Control': 'max-age=300' } })));
  return pro;
}

/* ---------- Firebase login check (RS256 ID token) ---------- */
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const jsonPart = s => JSON.parse(new TextDecoder().decode(b64u(s)));
async function googleKeys() {
  const cache = caches.default;
  let r = await cache.match(JWKS);
  if (!r) {
    r = await fetch(JWKS);
    if (!r.ok) throw new Error('keys');
    const age = (/max-age=(\d+)/.exec(r.headers.get('Cache-Control') || '') || [])[1] || '3600';
    const copy = new Response(await r.clone().text(), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + age } });
    await cache.put(JWKS, copy);
  }
  return (await r.json()).keys || [];
}
export async function verifyFirebaseToken(token, project) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || !project) throw new Error('format');
  const head = jsonPart(parts[0]), claims = jsonPart(parts[1]);
  if (head.alg !== 'RS256' || !head.kid) throw new Error('alg');
  const jwk = (await googleKeys()).find(k => k.kid === head.kid);
  if (!jwk) throw new Error('kid');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!good) throw new Error('sig');
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== project || claims.iss !== 'https://securetoken.google.com/' + project) throw new Error('aud');
  if (!(claims.exp > now) || claims.iat > now + 300 || (claims.auth_time && claims.auth_time > now + 300)) throw new Error('time');
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128) throw new Error('sub');
  return claims.sub;
}

/* ---------- per-user counters (one Durable Object per user, so counts are exact) ---------- */
export class Usage {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const { meter, pro, limits } = await req.json();
    const day = new Date().toISOString().slice(0, 10);
    let u = (await this.state.storage.get('u')) || { day, outfits: 0, calls: 0, uploads: 0 };
    if (u.day !== day) u = { ...u, day, outfits: 0, calls: 0 };
    if (path === '/refund') {
      u.calls = Math.max(0, u.calls - 1);
      if (meter === 'outfit') u.outfits = Math.max(0, u.outfits - 1);
      if (meter === 'upload') u.uploads = Math.max(0, u.uploads - 1);
      await this.state.storage.put('u', u);
      return Response.json({ ok: true });
    }
    const view = () => ({ day: u.day, outfits: u.outfits, uploads: u.uploads, calls: u.calls, pro: !!pro });
    if (u.calls >= limits.calls) return Response.json({ ok: false, why: 'daily', usage: view() });
    if (!pro && meter === 'outfit' && u.outfits >= limits.outfits) return Response.json({ ok: false, why: 'outfits', usage: view() });
    if (!pro && meter === 'upload' && u.uploads >= limits.uploads) return Response.json({ ok: false, why: 'uploads', usage: view() });
    u.calls++;
    if (meter === 'outfit') u.outfits++;
    if (meter === 'upload') u.uploads++;
    await this.state.storage.put('u', u);
    return Response.json({ ok: true, usage: view() });
  }
}
