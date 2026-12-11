import { DurableObject } from 'cloudflare:workers';

const APP_ORIGIN = 'https://focus.mishabhi.workers.dev';
const REDIRECT_URI = `${APP_ORIGIN}/auth/callback`;
const SCOPE = 'openid email profile';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/auth/login') return handleLogin(env);
    if (url.pathname === '/auth/callback') return handleCallback(request, env);
    if (url.pathname === '/auth/logout') return handleLogout();
    if (url.pathname === '/api/logout-cleanup') return handleLogoutCleanup(request, env);
    if (url.pathname === '/api/me') return handleMe(request, env);
    if (url.pathname === '/api/sessions') return handleSessions(request, env);
    if (url.pathname === '/api/profiles') return handleProfiles(request, env);
    if (url.pathname === '/api/active') return handleActive(request, env);
    if (url.pathname === '/api/heartbeat') return handleHeartbeat(request, env);
    if (url.pathname === '/api/return-ping') return handleReturnPing(request, env, ctx);
    if (url.pathname === '/api/log') return handleLog(request, env);
    if (url.pathname === '/api/audit') return handleAudit(request, env);
    if (url.pathname === '/api/push/key') return Response.json({ key: env.VAPID_PUBLIC_KEY });
    if (url.pathname === '/api/push/subscribe') return handlePushSubscribe(request, env);
    if (url.pathname === '/api/push/test') return handlePushTest(request, env);
    if (url.pathname === '/api/push/log') return handlePushLog(request, env);

    return env.ASSETS.fetch(request);
  }
};

// ── AUTH ──

function handleLogin(env) {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPE,
    prompt: 'select_account'
  });
  return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`, 302);
}

async function handleCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (!code) return new Response('Missing code', { status: 400 });

  // Exchange code for tokens
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: REDIRECT_URI,
      grant_type: 'authorization_code'
    })
  });
  const tokens = await tokenRes.json();
  if (!tokens.access_token) return new Response('Auth failed', { status: 401 });

  // Get user info
  const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` }
  });
  const user = await userRes.json();

  // Create session
  const sessionId = crypto.randomUUID();
  await env.SESSIONS.put(`session:${sessionId}`, JSON.stringify({
    userId: user.sub,
    name: user.name,
    email: user.email,
    picture: user.picture
  }), { expirationTtl: 60 * 60 * 24 * 30 }); // 30 days

  return new Response(null, {
    status: 302,
    headers: {
      Location: '/',
      'Set-Cookie': `session=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`
    }
  });
}

function handleLogout() {
  return new Response(null, {
    status: 302,
    headers: {
      Location: '/',
      'Set-Cookie': 'session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'
    }
  });
}

async function getSession(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/session=([^;]+)/);
  if (!match) return null;
  const data = await env.SESSIONS.get(`session:${match[1]}`);
  return data ? JSON.parse(data) : null;
}

// ── API ──

async function handleMe(request, env) {
  const session = await getSession(request, env);
  if (!session) return Response.json(null);
  return Response.json(session);
}

// The user's profile list (labels, colours, active/archived), stored whole. Sessions reference a
// profile only by id, so this is pure presentation: nothing here can lose or move a session.
const PROFILE_COLOR = /^#[0-9a-f]{6}$/i;
const MAX_PROFILES = 30;

async function handleProfiles(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });
  const key = `profiles:${session.userId}`;

  if (request.method === 'GET') {
    const data = await env.SESSIONS.get(key);
    return Response.json(data ? JSON.parse(data) : null);
  }

  if (request.method === 'PUT') {
    let list;
    try { list = await request.json(); } catch (e) { list = null; }
    const valid = Array.isArray(list) && list.length > 0 && list.length <= MAX_PROFILES &&
      list.some(p => p && p.active) &&
      list.every(p => p && typeof p.id === 'string' && p.id.length <= 40 &&
        typeof p.label === 'string' && p.label.trim() && p.label.length <= 24 &&
        PROFILE_COLOR.test(p.accent) && PROFILE_COLOR.test(p.accent2) &&
        typeof p.active === 'boolean' &&
        (p.minStep === undefined || [5, 10, 15].includes(p.minStep)));
    if (!valid) return new Response('Invalid profile list', { status: 400 });
    const clean = list.map(({ id, label, accent, accent2, active, minStep }) =>
      ({ id, label, accent, accent2, active, ...(minStep ? { minStep } : {}) }));
    await env.SESSIONS.put(key, JSON.stringify(clean));
    return Response.json({ ok: true });
  }

  return new Response('Method not allowed', { status: 405 });
}

async function handleSessions(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });

  const key = `sessions:${session.userId}`;

  if (request.method === 'GET') {
    const data = await env.SESSIONS.get(key);
    return Response.json(data ? JSON.parse(data) : []);
  }

  if (request.method === 'POST') {
    const newSession = await request.json();
    const data = await env.SESSIONS.get(key);
    const sessions = data ? JSON.parse(data) : [];
    // Idempotent by id so the client's offline-retry queue can't duplicate a session
    if (!sessions.some(s => s.id === newSession.id)) {
      sessions.unshift(newSession);
      await env.SESSIONS.put(key, JSON.stringify(sessions));
    }
    return Response.json({ ok: true });
  }

  return new Response('Method not allowed', { status: 405 });
}

// Stores the client's rolling diagnostic log so it can be inspected remotely.
async function handleLog(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });

  // GET lets you read back the client log from a desktop browser that shares the session.
  if (request.method === 'GET') {
    const raw = await env.SESSIONS.get(`log:${session.userId}`);
    return new Response(raw || '[]', { headers: { 'Content-Type': 'application/json' } });
  }

  if (request.method === 'POST') {
    const body = await request.text();
    await env.SESSIONS.put(`log:${session.userId}`, body, { expirationTtl: 60 * 60 * 24 * 14 });
    return Response.json({ ok: true });
  }

  return new Response('Method not allowed', { status: 405 });
}

// Durable audit trail of session-lifecycle events (saves, completions, recovery outcomes).
// Unlike the diagnostic log this has NO expiry — it's the long-term record for telling a
// legit long session apart from an abandoned-timer cap, so it must outlive the 14-day log.
async function handleAudit(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });

  if (request.method === 'GET') {
    const raw = await env.SESSIONS.get(`audit:${session.userId}`);
    return new Response(raw || '[]', { headers: { 'Content-Type': 'application/json' } });
  }

  if (request.method === 'POST') {
    const body = await request.text();
    await env.SESSIONS.put(`audit:${session.userId}`, body); // no TTL: durable
    return Response.json({ ok: true });
  }

  return new Response('Method not allowed', { status: 405 });
}

async function handleActive(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });

  const key = `active:${session.userId}`;

  if (request.method === 'GET') {
    const data = await env.SESSIONS.get(key);
    return Response.json(data ? JSON.parse(data) : null);
  }

  if (request.method === 'POST') {
    const body = await request.json();
    await env.SESSIONS.put(key, JSON.stringify(body));
    // Schedule (or refresh) the server-side completion notification. Reschedule is idempotent.
    await scheduleCompletion(env, session.userId, body);
    return Response.json({ ok: true });
  }

  if (request.method === 'DELETE') {
    await env.SESSIONS.delete(key);
    await cancelCompletion(env, session.userId); // stop/complete/pause clears the pending alarm
    return Response.json({ ok: true });
  }

  return new Response('Method not allowed', { status: 405 });
}

// ── PUSH SUBSCRIPTIONS ──

// Signing out has to unwire this device from the departing account. A push subscription belongs to
// the *device*, not the user, so without this it stays stored under the old userId and that user's
// Durable Object keeps pushing at whoever signs in next. Called just before /auth/logout, while the
// cookie still identifies who is leaving.
async function handleLogoutCleanup(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  await env.SESSIONS.delete(`push:${session.userId}`);
  // Stop any armed completion/check-in alarm. The `active:` record is deliberately left intact, so
  // signing back in still recovers an in-progress session (which re-arms the alarm).
  try { await timerStub(env, session.userId).cancel(); } catch (e) {}
  await pushLog(env, session.userId, 'logout-cleanup');
  return Response.json({ ok: true });
}

async function handlePushSubscribe(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const sub = await request.json();
  await env.SESSIONS.put(`push:${session.userId}`, JSON.stringify(sub));
  await pushLog(env, session.userId, 'subscribe', { host: hostOf(sub.endpoint) });
  return Response.json({ ok: true });
}

// The client raises a local "tap to return" notification on its way out to a Shortcut, but the
// Clock's Live Activity claims the Dynamic Island a moment later and buries the banner. The page
// is frozen by then and can't re-raise it — a setTimeout there won't run until the user is already
// back — so the delay has to live here. Same tag as the local one, so this *replaces* it rather
// than stacking, re-showing the banner once the Live Activity has settled.
// Tunable without a code change: RETURN_PING_DELAY_MS in wrangler.toml [vars].
const DEFAULT_RETURN_PING_DELAY_MS = 2500;
function returnPingDelayMs(env) {
  const v = Number(env.RETURN_PING_DELAY_MS);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_RETURN_PING_DELAY_MS;
}
const RETURN_TAG = 'focus-return';

// The single "a session is live — tap to get back" notification, sent from two places: once when
// a shortcut steals the screen, then periodically while a count-up runs (see the DO alarm). Both
// send this exact payload, byte for byte.
//
// Deliberately NOT declarative (no `web_push: 8030`): iOS renders declarative pushes natively and
// skips sw.js's push handler, which is the only place `tag` is applied.
//
// And deliberately constant — the elapsed minutes that used to be in the body are gone. They were
// redundant (the Live Activity shows elapsed) and varying text can only hurt: it's a candidate
// explanation for iOS refusing to collapse these, and there's nothing to weigh against dropping it.
// Silent, because during a long count-up this repeats on a timer and must not interrupt the
// session it exists to protect.
function returnPayload() {
  return JSON.stringify({
    notification: {
      title: 'focus',
      body: 'Tap to return',
      navigate: `${APP_ORIGIN}/`,
      icon: '/icon-192.png',
      tag: RETURN_TAG,
      silent: true
    }
  });
}

async function handleReturnPing(request, env, ctx) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const raw = await env.SESSIONS.get(`push:${session.userId}`);
  if (!raw) return Response.json({ ok: false, error: 'no subscription' }, { status: 404 });

  const payload = returnPayload();

  // Respond immediately; the wait happens after the response, on the way to the push service.
  ctx.waitUntil((async () => {
    await new Promise(r => setTimeout(r, returnPingDelayMs(env)));
    try {
      // Short TTL: a "tap to return" that arrives minutes later is noise, not help.
      const res = await sendWebPush(env, JSON.parse(raw), payload, 60);
      if (res.status === 404 || res.status === 410) {
        await env.SESSIONS.delete(`push:${session.userId}`);
      }
      await pushLog(env, session.userId, 'return-ping', { status: res.status });
    } catch (e) {
      await pushLog(env, session.userId, 'return-ping-err', { error: String((e && e.message) || e) });
    }
  })());

  return Response.json({ ok: true });
}

// Fire a one-off push on demand to verify delivery without waiting out a countdown.
// Returns the push service's HTTP status (201 = accepted; 403 VAPID; 400 encryption; 410 gone).
async function handlePushTest(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });

  const raw = await env.SESSIONS.get(`push:${session.userId}`);
  if (!raw) {
    await pushLog(env, session.userId, 'test-no-subscription');
    return Response.json({ ok: false, error: 'no subscription stored' }, { status: 404 });
  }

  // Non-declarative and byte-identical every time, on purpose: firing this twice is the control
  // experiment for whether iOS honours `tag` replacement at all. Same tag + same content — if two
  // taps still leave two notifications, tag is simply not respected and no payload tweak fixes it.
  const payload = JSON.stringify({
    notification: {
      title: 'Focus',
      body: 'Test notification ✅',
      navigate: `${APP_ORIGIN}/`,
      icon: '/icon-192.png',
      tag: 'focus-test'
    }
  });

  let status = 0, error = null;
  try {
    const res = await sendWebPush(env, JSON.parse(raw), payload);
    status = res.status;
    if (res.status === 404 || res.status === 410) await env.SESSIONS.delete(`push:${session.userId}`);
  } catch (e) {
    error = String((e && e.message) || e);
  }
  await pushLog(env, session.userId, 'test-send', { status, error });
  return Response.json({ ok: status >= 200 && status < 300, status, error });
}

// Read back the server-side push event log (separate key from the client log so neither clobbers
// the other). Viewable from a desktop browser that shares the session.
async function handlePushLog(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });
  const raw = await env.SESSIONS.get(`pushlog:${session.userId}`);
  return new Response(raw || '[]', { headers: { 'Content-Type': 'application/json' } });
}

// Rolling diagnostic buffer for the server push flow, mirrored to KV under pushlog:{userId}.
async function pushLog(env, userId, event, data) {
  try {
    const key = `pushlog:${userId}`;
    const raw = await env.SESSIONS.get(key);
    const log = raw ? JSON.parse(raw) : [];
    const entry = { t: new Date().toISOString(), e: event };
    if (data !== undefined) entry.d = data;
    log.push(entry);
    while (log.length > 50) log.shift();
    await env.SESSIONS.put(key, JSON.stringify(log), { expirationTtl: 60 * 60 * 24 * 14 });
  } catch (e) {}
}

// Log the push endpoint's host only — the full endpoint is a capability URL we don't want in logs.
function hostOf(url) {
  try { return new URL(url).host; } catch (e) { return null; }
}

// ── ALARM SCHEDULING (Durable Object alarm per user) ──
// Countdown → one alarm at the completion instant (completion push). Nothing periodic: the Timer
//   rings by itself at the end, and its Live Activity ✕ is a safe way to dismiss a finished timer.
// Count-up  → a recurring "tap to return" notification, re-sent under a constant tag so it
//   replaces itself rather than stacking.
//
// It exists because the Stopwatch Live Activity's ✕ ends the session in the Clock without the app
// ever knowing, and it's the most tempting thing on the Lock Screen. The notification sits beside
// it as the safe target: tapping it reopens focus, where stopping is recorded properly. It has to
// be re-sent because a Lock Screen notification decays — other apps push it down, and unlocking
// clears it from the Lock Screen altogether.
//
// Still suppressed while the app is actually on screen: client heartbeats keep `lastSeen` fresh,
// and nothing is sent until it's been dark for the grace window.

const CHECKIN_FLOOR_MS = 10 * 60 * 1000;    // nothing in the opening minutes of a session
const CHECKIN_INTERVAL_MS = 20 * 60 * 1000; // then refresh this often, so it stays near the top
const HEARTBEAT_GRACE_MS = 10 * 60 * 1000;  // screen dark (no heartbeat) this long → eligible
const CHECKIN_MAX_MS = 6 * 60 * 60 * 1000;  // stop pinging past 6h (assume abandoned)
const TTL_COMPLETE = 6 * 60 * 60;           // completion push held up to 6h if device offline
const TTL_CHECKIN = 20 * 60;                 // a refresh is stale once the next one is due

// The earliest instant the next check-in may fire, honouring all three gates (floor, grace since
// last heartbeat, spacing since last check-in). null once past the 6h cap. If this is <= now, a
// check-in is due right now; if it's in the future, that's when to re-poll.
function nextCheckin(start, lastSeen, lastCheckin) {
  const t = Math.max(
    start + CHECKIN_FLOOR_MS,
    lastSeen + HEARTBEAT_GRACE_MS,
    lastCheckin ? lastCheckin + CHECKIN_INTERVAL_MS : 0
  );
  return t <= start + CHECKIN_MAX_MS ? t : null;
}

function timerStub(env, userId) {
  return env.FOCUS_TIMER.get(env.FOCUS_TIMER.idFromName(userId));
}

// Hand the active session to the DO, which arms the right alarm; non-timer states clear it.
async function scheduleCompletion(env, userId, active) {
  try {
    const stub = timerStub(env, userId);
    if (active && (active.mode === 'countdown' || active.mode === 'countup') && active.startTime) {
      await stub.schedule(userId, active);
      return;
    }
    await stub.cancel();
    await pushLog(env, userId, 'schedule-skip', { mode: active && active.mode });
  } catch (e) {
    await pushLog(env, userId, 'schedule-error', { msg: String((e && e.message) || e) });
  }
}

async function cancelCompletion(env, userId) {
  try {
    await timerStub(env, userId).cancel();
    await pushLog(env, userId, 'cancel');
  } catch (e) {}
}

// Client "screen is on" ping for a running count-up. Refreshes lastSeen in the DO so check-ins
// stay suppressed while the app is in front; when these stop (app backgrounded/killed), the DO's
// grace window lapses and check-ins begin.
async function handleHeartbeat(request, env) {
  const session = await getSession(request, env);
  if (!session) return new Response('Unauthorized', { status: 401 });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  try { await timerStub(env, session.userId).heartbeat(); } catch (e) {}
  return Response.json({ ok: true });
}

// ── DURABLE OBJECT: one per user. Fires completion (countdown) or check-in (count-up) pushes. ──

export class FocusTimerDO extends DurableObject {
  // Persist the active session and arm the next alarm for it. lastSeen starts at now (the session
  // just started with the app on screen); the client refreshes it via heartbeat().
  async schedule(userId, active) {
    await this.ctx.storage.put({
      userId,
      mode: active.mode,
      startTime: active.startTime,
      duration: active.duration || null,
      lastSeen: Date.now(),
      lastCheckin: 0
    });
    await pushLog(this.env, userId, 'schedule', { mode: active.mode });
    await this.#arm();
  }

  // Count-up only: the app is on screen, so push `lastSeen` forward. Cheap (no alarm churn) — the
  // next alarm re-reads lastSeen when it fires and re-evaluates eligibility.
  async heartbeat() {
    if (await this.ctx.storage.get('mode') !== 'countup') return;
    await this.ctx.storage.put('lastSeen', Date.now());
  }

  async cancel() {
    await this.ctx.storage.deleteAlarm();
    await this.#clear();
  }

  async #clear() {
    await this.ctx.storage.delete(['userId', 'mode', 'startTime', 'duration', 'kind', 'lastSeen', 'lastCheckin']);
  }

  // Compute the next alarm from stored state and set it; clears everything once nothing is due.
  async #arm() {
    const s = await this.ctx.storage.get(['userId', 'mode', 'startTime', 'duration', 'lastSeen', 'lastCheckin']);
    const userId = s.get('userId'), mode = s.get('mode');
    const start = Date.parse(s.get('startTime'));
    const now = Date.now();

    let fireAt = null, kind = null;
    if (mode === 'countdown') {
      const dur = s.get('duration');
      const t = dur ? start + dur * 1000 : 0;
      if (t > now) { fireAt = t; kind = 'complete'; }
    } else if (mode === 'countup') {
      fireAt = nextCheckin(start, s.get('lastSeen') || start, s.get('lastCheckin') || 0);
      kind = 'checkin';
    }

    if (fireAt) {
      await this.ctx.storage.put('kind', kind);
      await this.ctx.storage.setAlarm(fireAt);
    } else {
      await this.ctx.storage.deleteAlarm();
      await pushLog(this.env, userId, 'schedule-skip', { mode });
      await this.#clear();
    }
  }

  async alarm(alarmInfo) {
    const s = await this.ctx.storage.get(['userId', 'startTime', 'kind', 'lastSeen', 'lastCheckin']);
    const userId = s.get('userId');
    if (!userId) return;
    const kind = s.get('kind');
    const now = Date.now();
    const start = Date.parse(s.get('startTime'));

    // Count-up: the alarm doubles as a poll. If we're not eligible yet (screen seen recently, still
    // inside the floor, or too soon since the last check-in), re-arm to the next candidate and send
    // nothing. This is the hot path while the app is on screen, so it stays cheap and unlogged.
    if (kind === 'checkin') {
      const next = nextCheckin(start, s.get('lastSeen') || start, s.get('lastCheckin') || 0);
      if (next === null) { await this.#clear(); return; }             // past the 6h cap — give up
      if (next > now) { await this.ctx.storage.setAlarm(next); return; } // not due yet; poll later
    }

    await pushLog(this.env, userId, 'alarm-fire', { kind, retry: alarmInfo && alarmInfo.retryCount });

    const raw = await this.env.SESSIONS.get(`push:${userId}`);
    if (!raw) { // never subscribed
      await pushLog(this.env, userId, 'alarm-no-subscription');
      await this.#clear();
      return;
    }
    const sub = JSON.parse(raw);

    let payload, ttl;
    if (kind === 'checkin') {
      payload = returnPayload(); // identical to the one sent when a shortcut steals the screen
      ttl = TTL_CHECKIN;
    } else {
      payload = JSON.stringify({
        web_push: 8030,
        notification: {
          title: 'Focus',
          body: 'Session complete 🎉',
          navigate: `${APP_ORIGIN}/`,
          icon: '/icon-192.png',
          tag: 'focus-complete'
        }
      });
      ttl = TTL_COMPLETE;
    }

    let res;
    try {
      res = await sendWebPush(this.env, sub, payload, ttl);
    } catch (e) {
      await pushLog(this.env, userId, 'alarm-send-error', { kind, msg: String((e && e.message) || e) });
      if (alarmInfo && alarmInfo.retryCount >= 5) { await this.#clear(); return; }
      throw e; // let the alarm retry with backoff
    }

    await pushLog(this.env, userId, 'alarm-send', { kind, status: res.status });
    if (res.status === 404 || res.status === 410) {
      await this.env.SESSIONS.delete(`push:${userId}`); // subscription gone for good
      await this.#clear();
      return;
    } else if (!res.ok) {
      // Transient push-service error: let the alarm retry with backoff, then give up.
      if (alarmInfo && alarmInfo.retryCount >= 5) { await this.#clear(); return; }
      throw new Error(`push failed: ${res.status}`);
    }

    // Completion is one-shot; a check-in records the time it fired and re-arms the next one.
    if (kind === 'checkin') {
      await this.ctx.storage.put('lastCheckin', now);
      await this.#arm();
    } else {
      await this.#clear();
    }
  }
}

// ── WEB PUSH: RFC 8291 (aes128gcm payload) + RFC 8292 (VAPID) ──

// The encrypted body is delivered to the service worker's `push` handler, which renders it.
// (No application/notification+json content-type — that declarative path didn't render on iOS.)
// `ttl` is how long the push service holds the message if the device is offline (seconds).
async function sendWebPush(env, sub, payloadJson, ttl = 600) {
  const body = await encryptPayload(payloadJson, sub.keys.p256dh, sub.keys.auth);
  const authorization = await vapidAuthHeader(env, sub.endpoint);
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'TTL': String(ttl),
      'Content-Encoding': 'aes128gcm',
      'Urgency': 'high',
      'Authorization': authorization
    },
    body
  });
}

async function vapidAuthHeader(env, endpoint) {
  const header = { typ: 'JWT', alg: 'ES256' };
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, // < 24h per spec
    sub: 'mailto:mishabhi@gmail.com'
  };
  const enc = o => bytesToB64url(new TextEncoder().encode(JSON.stringify(o)));
  const signingInput = `${enc(header)}.${enc(claims)}`;

  const key = await crypto.subtle.importKey(
    'jwk', JSON.parse(env.VAPID_PRIVATE_JWK),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  // WebCrypto ECDSA returns raw r||s — already the JOSE signature format.
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(signingInput)
  );
  return `vapid t=${signingInput}.${bytesToB64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

async function encryptPayload(plaintext, p256dhB64, authB64) {
  const uaPublic = b64urlToBytes(p256dhB64);  // recipient public key, 65 bytes
  const authSecret = b64urlToBytes(authB64);  // 16 bytes

  // Ephemeral application-server ECDH keypair.
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey)); // 65 bytes

  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256)
  );

  // IKM = HKDF(salt=auth, ikm=ecdh, info="WebPush: info\0"||ua_public||as_public)
  const keyInfo = concatBytes(new TextEncoder().encode('WebPush: info\0'), uaPublic, asPublic);
  const ecdhKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo }, ecdhKey, 256)
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cek = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('Content-Encoding: aes128gcm\0') }, ikmKey, 128
  ));
  const nonce = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('Content-Encoding: nonce\0') }, ikmKey, 96
  ));

  // Single record: plaintext followed by the 0x02 last-record delimiter (RFC 8188).
  const record = concatBytes(new TextEncoder().encode(plaintext), new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, record));

  // aes128gcm header: salt(16) | rs(4, BE) | idlen(1) | keyid(as_public)
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  const header = concatBytes(salt, rs, new Uint8Array([asPublic.length]), asPublic);
  return concatBytes(header, ciphertext);
}

function concatBytes(...arrays) {
  let len = 0;
  for (const a of arrays) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4;
  if (pad) s += '='.repeat(4 - pad);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(buf) {
  const arr = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
