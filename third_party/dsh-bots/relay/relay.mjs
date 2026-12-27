/**
 * The push relay for the DSH Bots app (Bots 0.24). A computer running Bots cannot hold Apple's or Google's push
 * keys, so notifications go through here: to the computer, a phone is a Web Push endpoint (`/w/<id>`) on this relay;
 * what arrives is passed on to APNs (iOS), FCM (Android) or Getui (Android phones without Google services, when the
 * person chose it) as it is, encrypted for the phone (RFC 8291). The relay never sees what a notification says, keeps
 * no access log, and only checks that the computer posting is the one the phone registered (VAPID, RFC 8292). The same
 * protocol as open-super-agent's relay, plus FCM and Getui.
 *
 *   POST   /v1/endpoints          { platform: 'ios' | 'android' | 'getui', token, env?, vapid } → 201 { id, secret, endpoint }
 *   PUT    /v1/endpoints/<id>     (Authorization: Bearer <secret>) { token?, env?, vapid? }: a new device token, say
 *   DELETE /v1/endpoints/<id>     (Authorization: Bearer <secret>)
 *   POST   /w/<id>                a Web Push message (aes128gcm, VAPID, TTL, Urgency, Topic) → 201
 *   GET    /healthz
 *   GET    /, /privacy             what DSH Bots is; its privacy policy (pages.mjs)
 *
 * Zero dependencies: node:http2 for APNs, fetch for FCM's HTTP v1 API and Getui's REST API V2, node:sqlite for the
 * endpoints.
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, timingSafeEqual, verify } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import http2 from 'node:http2';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { homePage, privacyPage } from './pages.mjs';

export const MAX_BODY = 2900;
export const MAX_TTL = 28 * 86400;
export const PER_MINUTE = 60;
export const PER_DAY = 2000;
export const IP_PER_MINUTE = 600;
export const REG_PER_MINUTE = 10;
export const REG_PER_DAY = 100;
export const MAX_PER_TOKEN = 20;
export const STALE_MS = 90 * 86400_000;

const APNS_HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const PLATFORMS = ['ios', 'android', 'getui'];
/** Who delivers to each platform, as errors and `/healthz` name it. */
const VIA = { ios: 'apns', android: 'fcm', getui: 'getui' };
/** Getui's limits: characters in a pass-through message, and how long it waits for a phone that is offline. */
export const GETUI_MAX = 3072;
const GETUI_MAX_TTL = 3 * 86400;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => (typeof s === 'string' && /^[A-Za-z0-9_-]+={0,2}$/.test(s) ? Buffer.from(s, 'base64url') : null);
const hash = (secret) => createHash('sha256').update(String(secret)).digest('hex');

/** An uncompressed P-256 point as a public key, or null. */
function p256(raw) {
  if (!raw || raw.length !== 65 || raw[0] !== 4) return null;
  try {
    return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' });
  } catch {
    return null;
  }
}

/** Requests per key per minute, and per day. */
export function createLimiter(now) {
  const minute = new Map();
  const day = new Map();
  return (key, perMinute, perDay = 0) => {
    const t = now();
    if (minute.size > 50_000) for (const [k, v] of minute) if (!v.length || t - v.at(-1) >= 60_000) minute.delete(k);
    const recent = (minute.get(key) ?? []).filter((x) => t - x < 60_000);
    if (recent.length >= perMinute) {
      minute.set(key, recent);
      return false;
    }
    if (perDay > 0) {
      const today = Math.floor(t / 86400_000);
      const [d, n] = day.get(key) ?? [today, 0];
      const count = d === today ? n : 0;
      if (count >= perDay) return false;
      day.set(key, [today, count + 1]);
      if (day.size > 50_000) for (const [k, v] of day) if (v[0] !== today) day.delete(k);
    }
    recent.push(t);
    minute.set(key, recent);
    return true;
  };
}

/**
 * Checks `Authorization: vapid t=<jwt>, k=<key>` (RFC 8292) against the key the endpoint was registered with.
 * Returns null when it is good, else [status, reason].
 */
export function checkVapid(header, wantKey, { origin, now = Date.now() }) {
  const m = /^\s*vapid\s+(.+)$/is.exec(String(header ?? ''));
  if (!m) return [401, 'missing vapid authorization'];
  const params = Object.fromEntries([...m[1].matchAll(/(\w+)\s*=\s*([^,\s]+)/g)].map((x) => [x[1], x[2]]));
  const raw = unb64u(params.k);
  const key = p256(raw);
  const parts = String(params.t ?? '').split('.');
  if (!key || parts.length !== 3) return [401, 'malformed vapid token'];
  let head;
  let claims;
  try {
    head = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return [401, 'malformed vapid token'];
  }
  const want = unb64u(wantKey);
  if (!want || want.length !== raw.length || !timingSafeEqual(want, raw)) return [403, 'key does not match this endpoint'];
  const sig = unb64u(parts[2]);
  if (head?.alg !== 'ES256' || !sig || sig.length !== 64) return [401, 'vapid token must be ES256'];
  if (!verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, sig)) return [401, 'bad vapid signature'];
  if (claims?.aud !== origin) return [401, 'wrong audience'];
  const t = now / 1000;
  if (typeof claims.exp !== 'number' || !(t < claims.exp && claims.exp <= t + 86400)) return [401, 'vapid token expired or too long-lived'];
  if (!claims.sub) return [401, 'vapid token has no subject'];
  return null;
}

/** APNs over HTTP/2 with a token (ES256 JWT from the team's .p8 key), one connection per host. */
function createApns({ keyFile, keyId, teamId, topic, hosts = APNS_HOSTS, now }) {
  let key = null;
  try {
    if (keyFile && keyId) key = createPrivateKey(readFileSync(keyFile, 'utf8'));
  } catch {
    key = null;
  }
  let jwt = { value: '', at: 0 };
  const token = (fresh) => {
    if (fresh || !jwt.value || now() - jwt.at > 40 * 60_000) {
      const head = b64u(JSON.stringify({ alg: 'ES256', kid: keyId }));
      const claims = b64u(JSON.stringify({ iss: teamId, iat: Math.floor(now() / 1000) }));
      jwt = { value: `${head}.${claims}.${b64u(sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }))}`, at: now() };
    }
    return jwt.value;
  };
  const sessions = new Map();
  const session = (host) => {
    const s = sessions.get(host);
    if (s && !s.closed && !s.destroyed) return s;
    const next = http2.connect(host);
    next.on('error', () => sessions.delete(host));
    next.on('goaway', () => sessions.delete(host));
    next.on('close', () => sessions.delete(host));
    next.setTimeout(10 * 60_000, () => next.close());
    sessions.set(host, next);
    return next;
  };
  const post = (host, device, payload, headers) =>
    new Promise((resolve) => {
      let req;
      try {
        req = session(host).request({ ':method': 'POST', ':path': `/3/device/${device}`, ...headers });
      } catch {
        return resolve({ status: 502, reason: 'ConnectError' });
      }
      let status = 0;
      const chunks = [];
      const timer = setTimeout(() => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        resolve({ status: 502, reason: 'ReadTimeout' });
      }, 15_000);
      req.on('response', (h) => (status = Number(h[':status']) || 0));
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        clearTimeout(timer);
        let reason = '';
        try {
          reason = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').reason ?? '';
        } catch {}
        resolve({ status, reason });
      });
      req.on('error', () => {
        clearTimeout(timer);
        resolve({ status: 502, reason: 'ConnectError' });
      });
      req.end(payload);
    });
  return {
    ready: Boolean(key),
    async send(device, env, payload, headers) {
      if (!key) return { status: 502, reason: 'apns key not configured' };
      const host = hosts[env];
      if (!host) return { status: 502, reason: 'bad env' };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const r = await post(host, device, payload, { ...headers, authorization: `bearer ${token(attempt > 0)}` });
        if (r.status === 403 && (r.reason === 'ExpiredProviderToken' || r.reason === 'InvalidProviderToken') && attempt === 0) continue;
        return r;
      }
      return { status: 502, reason: 'provider token rejected' };
    },
    close() {
      for (const s of sessions.values()) s.close();
      sessions.clear();
    },
  };
}

/** FCM's HTTP v1 API with a service account (an OAuth token from an RS256 JWT, kept until shortly before it ends). */
function createFcm({ serviceAccountFile, sendUrl, tokenUrl, fetch, now }) {
  let account = null;
  try {
    if (serviceAccountFile) account = JSON.parse(readFileSync(serviceAccountFile, 'utf8'));
    if (!account?.client_email || !account?.private_key || !account?.project_id) account = null;
  } catch {
    account = null;
  }
  const url = sendUrl ?? (account ? `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send` : '');
  const oauth = tokenUrl ?? account?.token_uri ?? 'https://oauth2.googleapis.com/token';
  let access = { value: '', until: 0 };
  async function token(fresh) {
    if (!fresh && access.value && now() < access.until) return access.value;
    const iat = Math.floor(now() / 1000);
    const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64u(JSON.stringify({ iss: account.client_email, scope: FCM_SCOPE, aud: oauth, iat, exp: iat + 3600 }));
    const assertion = `${head}.${claims}.${b64u(sign('sha256', Buffer.from(`${head}.${claims}`), account.private_key))}`;
    const r = await fetch(oauth, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`oauth ${r.status}`);
    access = { value: j.access_token, until: now() + Math.max(60, (Number(j.expires_in) || 3600) - 300) * 1000 };
    return access.value;
  }
  return {
    ready: Boolean(account),
    async send(device, data, { ttl, high, collapse }) {
      if (!account) return { status: 502, reason: 'fcm not configured' };
      const message = { token: device, data, android: { priority: high ? 'HIGH' : 'NORMAL', ttl: `${ttl}s`, ...(collapse ? { collapse_key: collapse } : {}) } };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let r;
        try {
          r = await fetch(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${await token(attempt > 0)}`, 'content-type': 'application/json' },
            body: JSON.stringify({ message }),
            signal: AbortSignal.timeout(15_000),
          });
        } catch (error) {
          return { status: 502, reason: String(error?.message ?? error).slice(0, 80) };
        }
        if (r.status === 401 && attempt === 0) continue;
        if (r.ok) return { status: 200, reason: '' };
        const j = await r.json().catch(() => ({}));
        const code = (j?.error?.details ?? []).map((d) => d?.errorCode).find(Boolean) ?? j?.error?.status ?? '';
        const gone = r.status === 404 || code === 'UNREGISTERED' || (code === 'INVALID_ARGUMENT' && /registration token/i.test(j?.error?.message ?? ''));
        return { status: gone ? 410 : r.status, reason: code || String(r.status) };
      }
      return { status: 502, reason: 'oauth token rejected' };
    },
  };
}

/**
 * Getui's REST API V2 (docs.getui.com/getui/server/rest_v2): a token from the app's key and master secret, kept until
 * shortly before it ends (at most 100 logins a minute, so pushes at the same time share one), and one
 * pass-through message per push, which the app decrypts and shows.
 */
function createGetui({ appId, appKey, masterSecret, baseUrl = 'https://restapi.getui.com/v2', fetch, now }) {
  const ready = Boolean(appId && appKey && masterSecret);
  const base = `${baseUrl}/${appId}`;
  let access = { value: '', until: 0 };
  let refreshing = null;
  const post = async (path, body, headers = {}) => {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=utf-8', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) ?? {} };
  };
  async function login() {
    const timestamp = String(now());
    const sign = createHash('sha256').update(`${appKey}${timestamp}${masterSecret}`).digest('hex');
    const { status, body } = await post('/auth', { sign, timestamp, appkey: appKey });
    if (body.code !== 0 || !body.data?.token) throw new Error(`auth ${body.code ?? status}`);
    access = { value: body.data.token, until: Math.max(now() + 60_000, (Number(body.data.expire_time) || now() + 3600_000) - 10 * 60_000) };
    return access.value;
  }
  /** `stale`: a token Getui just refused; one that is newer already is used as it is. */
  const token = (stale) => {
    if (access.value && access.value !== stale && now() < access.until) return access.value;
    return (refreshing ??= login().finally(() => (refreshing = null)));
  };
  return {
    ready,
    async send(cid, data, { ttl }) {
      if (!ready) return { status: 502, reason: 'not configured' };
      const transmission = JSON.stringify(data);
      if (transmission.length > GETUI_MAX) return { status: 413, reason: 'payload too large for getui' };
      const message = {
        request_id: randomBytes(16).toString('hex'),
        audience: { cid: [cid] },
        settings: { ttl: ttl > 0 ? Math.min(ttl, GETUI_MAX_TTL) * 1000 : -1 },
        push_message: { transmission },
      };
      let stale;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let r;
        try {
          const t = await token(stale);
          r = await post('/push/single/cid', message, { token: t });
          if (r.body.code === 10001 && attempt === 0) {
            stale = t;
            continue;
          }
        } catch (error) {
          return { status: 502, reason: String(error?.message ?? error).slice(0, 80) };
        }
        const { code, msg = '', data: tasks } = r.body;
        if (code === 0) {
          // `successed_ignore`: not seen for 90 days, so Getui did not send it. Its id still works once it is back.
          const result = Object.values(tasks ?? {})[0]?.[cid] ?? '';
          return result === 'successed_ignore' ? { status: 502, reason: 'the phone has been away for 90 days' } : { status: 200, reason: '' };
        }
        // An id that is not (or no longer) one of this app's; other bad parameters have the same code.
        if (code === 20001 && /target user is invalid/i.test(msg)) return { status: 410, reason: 'target user is invalid' };
        const busy = code === 10003 || code === 10005 || code === 30009 || r.status === 429;
        return { status: busy ? 429 : 502, reason: `${code ?? r.status} ${String(msg).slice(0, 80)}`.trim() };
      }
      return { status: 502, reason: 'token rejected' };
    },
  };
}

function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => resolve(size > limit ? null : Buffer.concat(chunks)));
    req.on('error', () => resolve(null));
  });
}

/**
 * The relay's request handler. `origin`: its public address (the VAPID audience, and the endpoints it hands out);
 * `db`: the SQLite file (or ':memory:'); `apns`, `fcm` and `getui`: their keys. Without APNs' or FCM's, that platform
 * answers 502; without Getui's, a phone that asks for it is refused when it registers (the app then says so). Tests
 * pass `apns.hosts`, `fcm.sendUrl`, `fcm.tokenUrl` and `getui.baseUrl` pointing at fakes.
 */
export function createRelay({ origin, db = ':memory:', apns = {}, fcm = {}, getui = {}, now = () => Date.now(), fetch = globalThis.fetch, logger = console } = {}) {
  origin = String(origin ?? '').replace(/\/+$/, '');
  if (db !== ':memory:') mkdirSync(dirname(db), { recursive: true });
  const sql = new DatabaseSync(db);
  sql.exec(`create table if not exists endpoints(id text primary key, secret_hash text not null, platform text not null default 'ios',
    token text not null, env text not null, vapid text not null, created integer not null, last_ok integer not null default 0, fails integer not null default 0);
    create index if not exists endpoints_token on endpoints(token);`);
  const q = {
    insert: sql.prepare('insert into endpoints(id, secret_hash, platform, token, env, vapid, created) values(?,?,?,?,?,?,?)'),
    get: sql.prepare('select * from endpoints where id = ?'),
    count: sql.prepare('select count(*) as n from endpoints where token = ?'),
    del: sql.prepare('delete from endpoints where id = ?'),
    ok: sql.prepare('update endpoints set last_ok = ?, fails = 0 where id = ?'),
    fail: sql.prepare('update endpoints set fails = fails + 1 where id = ?'),
    env: sql.prepare('update endpoints set env = ? where id = ?'),
    stale: sql.prepare('delete from endpoints where max(created, last_ok) < ?'),
  };
  const limit = createLimiter(now);
  const apnsClient = createApns({ ...apns, topic: apns.topic ?? 'com.kadaliao.dshbots', now });
  const fcmClient = createFcm({ ...fcm, fetch, now });
  const getuiClient = createGetui({ ...getui, fetch, now });
  const topic = apns.topic ?? 'com.kadaliao.dshbots';

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const err = (res, status, detail, headers) => send(res, status, { detail }, headers);
  const ipOf = (req) =>
    String(req.headers['x-forwarded-for'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .find(Boolean) ?? req.socket?.remoteAddress ?? '?';

  /** The device fields of a registration or an update; `need` lists the required ones. */
  function fields(d, platform, need) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return 'expected a JSON object';
    const out = {};
    if ('token' in d || need.includes('token')) {
      const t = String(d.token ?? '').trim();
      const shape = { ios: /^[0-9a-f]{64,200}$/i, android: /^[A-Za-z0-9_:-]{20,4096}$/, getui: /^[A-Za-z0-9]{16,64}$/ }[platform];
      if (!shape.test(t)) return 'bad device token';
      out.token = platform === 'ios' ? t.toLowerCase() : t;
    }
    if (platform === 'ios' && ('env' in d || need.includes('env'))) {
      if (!APNS_HOSTS[d.env]) return 'env must be production or sandbox';
      out.env = d.env;
    }
    if ('vapid' in d || need.includes('vapid')) {
      const raw = unb64u(String(d.vapid ?? ''));
      if (!p256(raw)) return 'bad vapid key';
      out.vapid = b64u(raw);
    }
    return out;
  }
  const owned = (row, req) => {
    const given = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
    if (!given) return false;
    const a = Buffer.from(hash(given));
    const b = Buffer.from(row.secret_hash);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const json = (buf) => {
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      return undefined;
    }
  };

  async function register(req, res) {
    if (!limit(`reg:${ipOf(req)}`, REG_PER_MINUTE, REG_PER_DAY)) return err(res, 429, 'too many registrations');
    const d = json((await readBody(req, 8192)) ?? Buffer.alloc(0));
    const platform = d?.platform === undefined ? 'ios' : d.platform;
    if (!PLATFORMS.includes(platform)) return err(res, 400, 'platform must be ios, android or getui');
    if (platform === 'getui' && !getuiClient.ready) return err(res, 400, 'this relay has no getui');
    const f = fields(d, platform, platform === 'ios' ? ['token', 'env', 'vapid'] : ['token', 'vapid']);
    if (typeof f === 'string') return err(res, 400, f);
    if (q.count.get(f.token).n >= MAX_PER_TOKEN) return err(res, 429, 'too many endpoints for this device');
    q.stale.run(now() - STALE_MS);
    const id = b64u(randomBytes(16));
    const secret = b64u(randomBytes(32));
    q.insert.run(id, hash(secret), platform, f.token, f.env ?? VIA[platform], f.vapid, now());
    send(res, 201, { id, secret, endpoint: `${origin}/w/${id}` });
  }

  async function update(req, res, id) {
    const row = q.get.get(id);
    if (!row) return err(res, 404, 'unknown endpoint');
    if (!owned(row, req)) return err(res, 401, 'wrong secret');
    const d = json((await readBody(req, 8192)) ?? Buffer.alloc(0));
    const f = fields(d, row.platform, []);
    if (typeof f === 'string') return err(res, 400, f);
    for (const [k, v] of Object.entries(f)) sql.prepare(`update endpoints set ${k} = ?, fails = 0 where id = ?`).run(v, id);
    send(res, 200, { id, endpoint: `${origin}/w/${id}` });
  }

  function remove(req, res, id) {
    const row = q.get.get(id);
    if (!row) return send(res, 204);
    if (!owned(row, req)) return err(res, 401, 'wrong secret');
    q.del.run(id);
    send(res, 204);
  }

  async function push(req, res, id) {
    const row = q.get.get(id);
    if (!row) return err(res, 404, 'unknown endpoint');
    const bad = checkVapid(req.headers.authorization, row.vapid, { origin, now: now() });
    if (bad) return err(res, bad[0], bad[1]);
    if (String(req.headers['content-encoding'] ?? '').toLowerCase() !== 'aes128gcm') return err(res, 400, 'content-encoding must be aes128gcm');
    const ttlHeader = String(req.headers.ttl ?? '').trim();
    if (!/^\d+$/.test(ttlHeader)) return err(res, 400, 'missing or bad TTL');
    const ttl = Math.min(Number(ttlHeader), MAX_TTL);
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return err(res, 413, 'payload too large');
    const body = await readBody(req, MAX_BODY);
    if (!body) return err(res, 413, 'payload too large');
    if (body.length < 21 + 65 + 17 || body[20] !== 65) return err(res, 400, 'not an aes128gcm message');
    if (!limit(`ip:${ipOf(req)}`, IP_PER_MINUTE) || !limit(`ep:${id}`, PER_MINUTE, PER_DAY)) return err(res, 429, 'too many pushes', { 'retry-after': '60' });
    const urgency = String(req.headers.urgency ?? 'normal').toLowerCase();
    const low = urgency === 'low' || urgency === 'very-low';
    const collapse = /^[A-Za-z0-9_-]{1,32}$/.test(String(req.headers.topic ?? '')) ? String(req.headers.topic) : '';
    let r;
    if (row.platform === 'android') {
      r = await fcmClient.send(row.token, { e: body.toString('base64'), s: id }, { ttl, high: !low, collapse });
    } else if (row.platform === 'getui') {
      r = await getuiClient.send(row.token, { e: body.toString('base64'), s: id }, { ttl });
    } else {
      const payload = JSON.stringify({ aps: { alert: { 'loc-key': 'PUSH_PLACEHOLDER' }, 'mutable-content': 1, sound: 'default' }, e: body.toString('base64'), s: id });
      const headers = {
        'apns-push-type': 'alert',
        'apns-topic': topic,
        'apns-priority': low ? '5' : '10',
        'apns-expiration': String(ttl > 0 ? Math.floor(now() / 1000) + ttl : 0),
        ...(collapse ? { 'apns-collapse-id': collapse } : {}),
      };
      r = await apnsClient.send(row.token, row.env, payload, headers);
      if (r.status === 400 && r.reason === 'BadDeviceToken') {
        // A development build's token sent to production, or the other way round.
        const other = row.env === 'production' ? 'sandbox' : 'production';
        const again = await apnsClient.send(row.token, other, payload, headers);
        if (again.status === 200) q.env.run(other, id);
        if (again.status === 200 || again.reason !== 'BadDeviceToken') r = again;
      }
    }
    if (r.status === 200) {
      q.ok.run(now(), id);
      return send(res, 201, undefined, { location: `${origin}/m/${b64u(randomBytes(12))}` });
    }
    if (r.status === 410 || ['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered'].includes(r.reason)) {
      q.del.run(id);
      return err(res, 410, r.reason || 'device gone');
    }
    q.fail.run(id);
    if (r.status === 413 || r.status === 429) return err(res, r.status, r.reason);
    logger?.warn?.(`relay: ${row.platform} ${r.status} ${r.reason}`);
    return err(res, 502, `${VIA[row.platform]} ${r.status} ${r.reason}`.trim());
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://relay');
      const path = url.pathname;
      const m = /^\/(v1\/endpoints|w)\/([A-Za-z0-9_-]{1,64})$/.exec(path);
      if (path === '/healthz' && req.method === 'GET') return send(res, 200, { ok: true, apns: apnsClient.ready, fcm: fcmClient.ready, getui: getuiClient.ready });
      if ((path === '/' || path === '/privacy') && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=3600',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
        return res.end(req.method === 'HEAD' ? undefined : path === '/' ? homePage() : privacyPage());
      }
      if (path === '/v1/endpoints' && req.method === 'POST') return await register(req, res);
      if (m && m[1] === 'v1/endpoints' && req.method === 'PUT') return await update(req, res, m[2]);
      if (m && m[1] === 'v1/endpoints' && req.method === 'DELETE') return remove(req, res, m[2]);
      if (m && m[1] === 'w' && req.method === 'POST') return await push(req, res, m[2]);
      return err(res, 404, 'not found');
    } catch (error) {
      logger?.error?.(`relay: ${error?.stack ?? error}`);
      if (!res.headersSent) err(res, 500, 'internal error');
    }
  }

  return {
    handler,
    close() {
      apnsClient.close();
      sql.close();
    },
  };
}
