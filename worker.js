/**
 * freepi2api — freepi.ai → OpenAI-compatible API proxy (Cloudflare Worker)
 *
 * Upstream contract (reverse-engineered from free-pi-cli 0.6.15, verified 2026-11-09):
 * - POST https://api.freepi.ai/v1/chat/completions  (OpenAI chat format, SSE supported)
 * - Headers: Authorization: Bearer <JWT>, x-session-id: <uuid>, x-client-version: <ver>
 * - The catalog's model ids are forwarded as they are; an id the upstream
 *   no longer knows is answered with its pool default (particle-ai/particle-1)
 * - Concurrency 1 per account; daily 15000 credits (~$1.125), resets 00:00 UTC
 * - GET /me → remaining_credits_today / refill_at
 * - JWT valid 90 days
 * - Ads gate: server tracks ad impressions per account; without them chat returns
 *   403 {code:"ads_required"}. Fix: GET /ads/next?slot=banner then POST /ads/impression
 *   {ad_id, click_token, imp_fired:true} — done lazily before each chat.
 * - Session gate: max 4 concurrent CLI sessions per account; 429 {code:"concurrent_session"}.
 *   Fix: POST /session/reset (Bearer only) releases the stuck slot.
 */

// the provider prefix magpie puts in front of a model id ("freepi/savant-1.4")
const MODEL_PREFIX = 'freepi/';

const MAX_OUTPUT_TOKENS = 32_768;

// Exact windows from the shipped CLI (0.6.44, CONTEXT_WINDOWS in its bundle)
// — numbers the vendor itself declares, so they no longer have to be probed
// by pushing filler until a 413. The four model ids we probed on 2026-12-14
// (savant-1.4 1M, gemma-4-uncensored 64K, uncensored-1.2 64K, solar-pro-4
// 32K) all agree with this table, which is why it replaces them.
//
// Ids are matched on the trailing segment of a "vendor/model" string and
// lower-cased, the way the CLI's own contextWindowFor() resolves them.
const CONTEXT_BY_MODEL = {
  'savant-1.4': 3_400_000,
  'deepseek-v4.1-flash': 850_000,
  'deepseek-v4.1-flash-1017-ultrafast': 200_000,
  'deepseek-v4.1-flash-600tps': 200_000,
  'abliterated-large-v2': 200_000,
  'solar-mini-4': 445_000,
  'ling-3.0-tiny': 262_144,
  'ling-3.0-flash': 262_144,
  'qwen3.5-35b-darkbloom': 262_144,
  'gpt-oss-20b': 131_072,
  'qwen3.7-flash': 185_000,
  'gpt-6.2-astra': 195_000,
  'gpt-6.3-astra': 195_000,
  'qwen4-35b-a3b-fp8-uncensored': 131_072,
  'gemma-4-uncensored': 65_536,
  'uncensored-1.2': 65_536,
  'solar-pro-4': 32_000,
};
// UNKNOWN_MODEL_WINDOW in the same table: claiming more than this for a
// model we cannot name is a 413 the client never sees coming.
const UNKNOWN_MODEL_WINDOW = 262_144;
const contextOf = (id) => {
  const key = String(id || '').slice(String(id || '').lastIndexOf('/') + 1).toLowerCase();
  return CONTEXT_BY_MODEL[key] ?? UNKNOWN_MODEL_WINDOW;
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const VERSION = '1.0.0';

    // healthz: public, before auth; no token/key info leaked
    if (url.pathname === '/healthz') {
      return Response.json({ status: 'ok', version: VERSION }, { headers: cors });
    }

    // freepi passthrough: any /freepi/<path> goes to api.freepi.ai/<path>
    // verbatim from the worker's own egress — clients behind ad-gate-blocked
    // IPs (e.g. WARP) route their whole client through here. Authenticated
    // with the same WORKER_API_KEY; the caller's own FreePI Bearer rides along.
    if (url.pathname.startsWith('/freepi/')) {
      const key = (request.headers.get('x-worker-key') || (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim());
      const a = new TextEncoder().encode(key), b = new TextEncoder().encode(env.WORKER_API_KEY);
      let diff = a.length ^ b.length;
      for (let i = 0; i < Math.min(a.length, b.length); i++) diff |= a[i] ^ b[i];
      if (diff !== 0 || !env.WORKER_API_KEY) {
        return Response.json({ error: { message: 'Invalid API key', code: 'invalid_api_key' } }, { status: 401, headers: cors });
      }
      const upstream = new URL('https://api.freepi.ai' + url.pathname.replace(/^\/freepi/, '') + url.search);
      const fwd = new Request(upstream, request);
      fwd.headers.delete('x-worker-key');
      fwd.headers.delete('host');
      fwd.headers.delete('cf-connecting-ip');
      fwd.headers.delete('cf-ipcountry');
      fwd.headers.delete('cf-ray');
      fwd.headers.delete('cf-visitor');
      fwd.headers.delete('x-forwarded-for');
      fwd.headers.delete('x-forwarded-proto');
      fwd.headers.delete('x-real-ip');
      return fetch(fwd);
    }

    // local API key check (WORKER_API_KEY optional; if unset, reject protected routes)
    const protectedPaths = ['/v1/chat/completions', '/v1/models', '/v1/usage'];
    if (protectedPaths.includes(url.pathname)) {
      const key = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
      if (!env.WORKER_API_KEY || !poolOf(env).length) {
        return Response.json({ error: { message: 'service misconfigured', code: 'config_error' } }, { status: 500, headers: cors });
      }
      // constant-time compare
      const a = new TextEncoder().encode(key), b = new TextEncoder().encode(env.WORKER_API_KEY);
      let diff = a.length ^ b.length;
      for (let i = 0; i < Math.min(a.length, b.length); i++) diff |= a[i] ^ b[i];
      if (diff !== 0) {
        return Response.json({ error: { message: 'Invalid API key', code: 'invalid_api_key' } }, { status: 401, headers: cors });
      }
    }

    // models: fetch live catalog from /client-version (falls back to static list)
    if (url.pathname === '/v1/models') {
      let list = null;
      try {
        const cv = await fetch('https://api.freepi.ai/client-version', {
          headers: { 'Authorization': 'Bearer ' + poolOf(env)[0] },
        });
        if (cv.ok) {
          const d = await cv.json();
          if (Array.isArray(d.models)) {
            list = d.models
              .filter((m) => !m.unavailable)
              .map((m) => ({
                id: m.id,
                object: 'model',
                owned_by: m.section === 'defense' ? 'freepi-defense' : 'freepi',
                context_length: contextOf(m.id),
                max_output_tokens: MAX_OUTPUT_TOKENS,
              }));
          }
        }
      } catch {}
      if (!list) list = [{ id: 'particle', object: 'model', owned_by: 'freepi', context_length: contextOf('particle'), max_output_tokens: MAX_OUTPUT_TOKENS }];
      return Response.json({ object: 'list', data: list }, { headers: cors });
    }

    // usage passthrough from /me; every account in the pool reports its own
    // row, so one hitting its hourly ceiling stays visible
    if (url.pathname === '/v1/usage') {
      const tokens = poolOf(env);
      const rows = await Promise.all(tokens.map(async (token) => {
        try {
          const me = await fetch('https://api.freepi.ai/me', { headers: freepiHeaders(token) });
          const data = await me.json().catch(() => ({}));
          return {
            handle: data.handle,
            remaining_credits_today: data.remaining_credits_today,
            remaining_usd_today: data.remaining_usd_today,
            cap_usd_today: data.cap_usd_today,
            refill_at: data.refill_at,
            tier: data.tier,
            raw_status: me.status,
          };
        } catch {
          return { error: 'upstream unreachable' };
        }
      }));
      if (!rows.length) {
        return Response.json({ error: { message: 'no token configured', code: 'upstream_error' } }, { status: 502, headers: cors });
      }
      // primary keeps the top-level shape; every account rides in accounts[]
      const [primary, ...rest] = rows;
      return Response.json({
        ...primary,
        accounts: rows,
        primary: rows[0],
        pool_size: rows.length,
        ...(rest.length ? { alt: rest[0] } : {}),
      }, { headers: cors });
    }

    // chat completions → upstream
    if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: { message: 'invalid JSON body', code: 'bad_request' } }, { status: 400, headers: cors });
      }
      // forward requested model id (catalog: particle, deepseek-v4.1-flash, glm-5.3-flash,
      // gpt-6-luna, deepseek-v4-pro, gpt-oss-120b-speed, solar-pro-4, defense models, ...).
      // An id the upstream does not know is answered with its pool default
      // (particle-ai/particle-1). Keep requested id for response display.
      const requestedModel = body.model || 'particle';
      // a client that names the model "<provider>/<model>" (magpie does:
      // freepi/savant-1.4) would reach the upstream as an unknown id, and the
      // upstream answers unknown ids with its pool default instead of an
      // error — so the request silently becomes particle-ai/particle-1.
      // Strip the prefix for the upstream call; requestedModel keeps the
      // caller's name for the response display.
      if (typeof requestedModel === 'string' && requestedModel.startsWith(MODEL_PREFIX)) {
        body.model = requestedModel.slice(MODEL_PREFIX.length);
      }

      // token pool: walk the accounts in order — each one serves an ad
      // impression before its chat, answers the session gate in place, and
      // an account-level gate (ads paused, hourly ceiling, credits gone)
      // hands the request to the next account instead of ending it
      let upstream;
      const tokens = poolOf(env);
      try {
        upstream = await chatAcrossPool(tokens, body);
      } catch (err) {
        return Response.json({ error: { message: 'upstream unreachable', code: 'upstream_error' } }, { status: 502, headers: cors });
      }

      // stream: pipe SSE through verbatim
      if (body.stream) {
        return new Response(upstream.body, {
          status: upstream.status,
          headers: { ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        });
      }

      const text = await upstream.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2000) }; }
      // keep caller's requested model name in the response for client display
      if (data && data.model && data.model !== 'particle') {
        // upstream already echoes the real served model id (e.g. deepseek-v4-pro); leave it
      } else if (data && data.model) {
        data.model = requestedModel;
      }
      return new Response(JSON.stringify(data), {
        status: upstream.status,
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    return Response.json({ error: { message: 'not found', code: 'not_found' } }, { status: 404, headers: cors });
  },
};

function freepiHeaders(token) {
  if (!token) throw new Error('no free-pi token in the pool');
  return {
    'Authorization': 'Bearer ' + token,
    // one session per worker lifetime, like one CLI session; the ads gate
    // tracks impressions per session, so ads and chat must share this id
    'x-session-id': sessionId(),
    'x-client-version': clientVersion(),
    // 0.6.19: one uuid per turn on the provider request; without it the
    // upstream answers with a fake "out of date" completion instead of 426
    'x-turn-id': turnId(),
    // The relay appends a promo tail to the assistant text when it thinks
    // the caller is an advertising surface: measured 2026-12-23 through
    // this worker, a plain chat answered "...江南历史文化名城。" followed by
    // "Using free-pi from another tool? Get your own API key at
    // https://freepi.ai/dashboard/api". The CLI's own opt-out value for the
    // same header (AD_CONTEXT_OPT_OUT in 0.6.44) made it come back clean,
    // which is why every upstream request now carries it.
    'x-ad-context': 'none',
  };
}

// what the 0.6.18 CLI sends on its ads requests: os / arch / locale /
// timezone fingerprint headers (only /ads/next carries them upstream)
function fingerprintHeaders(extra) {
  let tz = 'UTC', locale = 'en-US';
  try {
    const o = Intl.DateTimeFormat().resolvedOptions();
    if (o.timeZone) tz = o.timeZone;
    if (o.locale) locale = o.locale;
  } catch {}
  return { ...extra, 'x-client-os': 'linux', 'x-client-arch': 'x64', 'x-client-locale': locale, 'x-client-timezone': tz, 'x-session-id': sessionId(), 'x-turn-id': turnId() };
}

// The account pool. FREEPI_TOKENS is the list form — one secret holding
// every account, newline/comma/space separated, or a JSON array — so
// growing the pool never means touching this file again. FREEPI_TOKEN and
// FREEPI_TOKEN_ALT stay supported as the two-account shape.
function poolOf(env) {
  const out = [];
  const add = (value) => {
    if (!value) return;
    const text = String(value).trim();
    if (!text) return;
    let parts;
    if (text.startsWith('[')) {
      try {
        parts = JSON.parse(text);
        if (!Array.isArray(parts)) parts = [text];
      } catch {
        parts = text.split(/[\s,]+/);
      }
    } else {
      parts = text.split(/[\s,]+/);
    }
    for (const part of parts) {
      const token = String(part).trim().replace(/^["']|["']$/g, '');
      if (token && !out.includes(token)) out.push(token);
    }
  };
  add(env.FREEPI_TOKENS);
  add(env.FREEPI_TOKEN);
  add(env.FREEPI_TOKEN_ALT);
  return out;
}

function chatFetch(token, body) {
  return fetch('https://api.freepi.ai/v1/chat/completions', {
    method: 'POST',
    headers: { ...freepiHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// The upstream forces updates with 426 and advertises the window in
// /client-version, so a hardcoded version silently expires (the plugin hit
// exactly that). Pin a known-good floor, then adopt min/latest when they are
// ahead of it; 426 clears the cache and re-reads once.
const VERSION_FLOOR = '0.6.35';
let CLIENT_VERSION = VERSION_FLOOR
let versionGate = null
let versionFetchedAt = 0
const VERSION_TTL = 12 * 60 * 60 * 1000

function clientVersion() {
  return CLIENT_VERSION
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

async function readVersionGate(force = false) {
  if (!force && versionGate && Date.now() - versionFetchedAt < VERSION_TTL) return versionGate
  try {
    const res = await fetch('https://api.freepi.ai/client-version', {
      headers: { 'user-agent': 'freepi-cli-watch/1.0' },
    })
    if (!res.ok) return versionGate
    const data = await res.json()
    versionGate = data
    versionFetchedAt = Date.now()
    // the CLI always runs the latest build; min is only a lower bound
    for (const candidate of [data.min, data.latest]) {
      if (candidate && compareVersions(candidate, CLIENT_VERSION) > 0) CLIENT_VERSION = candidate
    }
  } catch {}
  return versionGate
}

// per-isolate session id, generated lazily inside handler scope (global-scope crypto.randomUUID is disallowed).
// Workers are single-threaded per isolate, so the lazily-minted id is safe
// to share across concurrent callers; the ads gate keys on it.
let SESSION_ID = null;
function sessionId() {
  if (!SESSION_ID) SESSION_ID = crypto.randomUUID();
  return SESSION_ID;
}
// The relay blacklists a session id outright: once one answers 426 with
// "You are using an unofficial Freepi client", every later request that
// names it is refused too, whatever the model, while a fresh uuid answers
// 200 for the same body (measured 2026-12-23 on the sponsor host: two ids
// were dead for deepseek-v4.1-flash and particle alike, new ones fine for
// all four models tried). A per-isolate id that gets poisoned would take
// the whole isolate down with it, so a 426 mints a new one and retries.
function resetSessionId() {
  SESSION_ID = crypto.randomUUID();
  return SESSION_ID;
}
// one uuid per turn. sendWithGates mints a fresh one at the start of every
// attempt so the ads requests and that attempt's chat request share it;
// other callers (e.g. /v1/usage) just get a per-call uuid.
function turnId() {
  return TURN_ID || crypto.randomUUID();
}
let TURN_ID = null;

// ads gate: upstream pauses an account whose ad impressions went stale
// ("ads aren't showing for this account"). Serving one impression pair
// unpauses it at once, and the account then stays unpaused for a while
// (verified 2026-11-10: pause -> one warm -> 200, and the next chats kept
// answering without another warm). The CLI shows an ad before every
// foreground chat, so this worker does the same: one impression pair per
// request per account — that is what keeps the gate from ever tripping.
async function warmAds(token) {
  try {
    const next = await fetch('https://api.freepi.ai/ads/next?slot=banner', {
      headers: fingerprintHeaders({ 'Authorization': 'Bearer ' + token }),
    });
    if (!next.ok) return;
    const ad = await next.json();
    if (!ad || !ad.ad_id) return;
    // the CLI fires the gravity impression pixel before POSTing; the 0.6.19
    // gate checks that the session actually loaded the ad
    if (ad.imp_url && ad.imp_url.includes('trygravity.')) {
      await fetch(ad.imp_url, { method: 'GET' }).catch(() => {});
    }
    await fetch('https://api.freepi.ai/ads/impression', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'x-session-id': sessionId() },
      body: JSON.stringify({ ad_id: ad.ad_id, click_token: ad.click_token, imp_fired: true }),
    });
  } catch {}
}

// one account's chat with every gate answered in place: an ad impression
// before the request, the ads gate re-warming and asking once more, and
// the session gate resetting and asking once more
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendWithGates(token, body) {
  await readVersionGate();
  TURN_ID = crypto.randomUUID();
  await warmAds(token);
  // the upstream records impressions asynchronously: a chat fired the same
  // instant still reads the session as ad-less, so give the record a beat
  await sleep(400);
  let res = await chatFetch(token, body);
  // A 426 has two causes with the same status and different fixes: the
  // version we sent is below the upstream minimum, or the x-session-id
  // itself was blacklisted. Recalibrate the gate and, since a poisoned
  // session refuses every model, mint a new id before asking once more.
  if (res.status === 426) {
    await readVersionGate(true);
    resetSessionId();
    TURN_ID = crypto.randomUUID();
    res = await chatFetch(token, body);
  }
  if (res.status === 403) {
    const probe = await res.text();
    if (probe.includes('ads_required')) {
      TURN_ID = crypto.randomUUID();
      await warmAds(token);
      await sleep(400);
      res = await chatFetch(token, body);
    } else {
      res = new Response(probe, { status: res.status, headers: res.headers });
    }
  }
  // 0.6.19+: a tripped ads gate can answer 200 with a fake "out of
  // date" completion (prompt_tokens 0). JSON-only check — never read a
  // streaming body. Rewarm, wait, ask once more.
  if (res.status === 200 && !(res.headers.get('content-type') || '').includes('text/event-stream')) {
    const probe = await res.clone().text();
    if (probe.includes('"prompt_tokens":0') && probe.includes('shows ads')) {
      TURN_ID = crypto.randomUUID();
      await warmAds(token);
      await sleep(800);
      res = await chatFetch(token, body);
    } else if (probe.includes('out of date')) {
      // same gate, version flavour: re-read the window before retrying
      await readVersionGate(true);
      TURN_ID = crypto.randomUUID();
      res = await chatFetch(token, body);
    }
  }
  if (res.status === 409 || res.status === 429) {
    const probe = await res.text();
    if (probe.includes('concurrent_session')) {
      await fetch('https://api.freepi.ai/session/reset', {
        method: 'POST', headers: { 'Authorization': 'Bearer ' + token },
      }).catch(() => {});
      TURN_ID = crypto.randomUUID();
      await warmAds(token);
      await sleep(400);
      res = await chatFetch(token, body);
    } else {
      res = new Response(probe, { status: res.status, headers: res.headers });
    }
  }
  return res;
}

// the account-level gates that only another account can answer
const ACCOUNT_GATES = ['ads_required', 'hourly_ceiling', 'credits_exhausted', 'daily_ceiling', 'quota_exhausted'];
function isAccountGate(text) {
  return ACCOUNT_GATES.some((gate) => text.includes(gate));
}

// walk the pool in order: each account gets a warm + chat + in-place gate
// handling, and an account-level gate passes the request to the next one
// instead of ending the request
async function chatAcrossPool(tokens, body) {
  let last = null;
  for (const token of tokens) {
    let res;
    try {
      res = await sendWithGates(token, body);
    } catch {
      continue; // this account is unreachable; the pool may still answer
    }
    if (res.status !== 403 && res.status !== 429) return res;
    const text = await res.text().catch(() => '');
    if (!isAccountGate(text)) {
      return new Response(text, { status: res.status, headers: res.headers });
    }
    last = new Response(text, { status: res.status, headers: res.headers });
  }
  return last ?? Response.json({ error: { message: 'no token configured', code: 'upstream_error' } }, { status: 502, headers: { ...cors } });
}
