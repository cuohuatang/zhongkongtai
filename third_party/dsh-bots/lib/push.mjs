/**
 * Notifications on the phone (Bots 0.24), as Web Push: the app registers each phone with the push relay
 * (`relay/`), which gives it an endpoint, and hands that endpoint and its own encryption keys to this computer
 * (`mobile/push/subscribe`). A notification is encrypted here for that phone alone (RFC 8291, aes128gcm) and
 * signed with this computer's key (VAPID, RFC 8292); the relay passes the ciphertext on to Apple or Google and
 * never sees what it says. The phone decrypts it before showing it.
 *
 * `push.json` (readable by the account only) keeps the phones; `push-key.pem` this computer's signing key (a
 * new key means every phone subscribes again, which the app does when it next connects).
 */
import { createECDH, createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Where phones register, unless `DSH_BOTS_PUSH_RELAY` says otherwise (someone running their own relay). */
export const PUSH_RELAY = 'https://dshbots.cclsp.top';
export const PUSH_SUBJECT = 'https://github.com/kadaliao/dsh-bots';
export const MAX_PHONES = 20;
/** What a phone can choose to hear about. */
export const PUSH_KINDS = ['asks', 'tasks', 'messages'];
const RECORD_SIZE = 4096;
/** A phone whose pushes kept failing this long is dropped (its endpoint is gone and nobody said so). */
const GIVE_UP_MS = 14 * 86400_000;

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => (typeof s === 'string' && /^[A-Za-z0-9_-]*={0,2}$/.test(s) ? Buffer.from(s, 'base64url') : Buffer.alloc(0));

/** Whether `raw` is an uncompressed P-256 point (`0x04 ‖ x ‖ y`) on the curve. */
function onCurve(raw) {
  if (raw.length !== 65 || raw[0] !== 4) return false;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    ecdh.computeSecret(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * RFC 8291: `payload` encrypted for the subscription's key (`p256dh`) and secret (`auth`), both base64url, as an
 * aes128gcm body of one record. `salt` and `senderPrivate` are for tests (the RFC's example); otherwise random.
 */
export function encrypt(payload, p256dh, auth, { salt = randomBytes(16), senderPrivate } = {}) {
  const ua = unb64u(p256dh);
  const secret = unb64u(auth);
  if (!onCurve(ua)) throw new Error('bad p256dh');
  if (secret.length < 16) throw new Error('bad auth');
  const ecdh = createECDH('prime256v1');
  if (senderPrivate) ecdh.setPrivateKey(senderPrivate);
  else ecdh.generateKeys();
  const as = ecdh.getPublicKey();
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(ua), secret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
  if (plain.length + 16 > RECORD_SIZE) throw new Error('payload too large');
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  Buffer.from(salt).copy(head, 0);
  head.writeUInt32BE(RECORD_SIZE, 16);
  head[20] = as.length;
  return Buffer.concat([head, as, sealed]);
}

/** The other side of `encrypt` (what the phone does), for tests: `privateKey` is the phone's raw 32-byte key. */
export function decrypt(body, privateKey, auth) {
  const b = Buffer.from(body);
  if (b.length < 21 + 65 + 17 || b[20] !== 65) throw new Error('not an aes128gcm message');
  const salt = b.subarray(0, 16);
  const as = b.subarray(21, 86);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  const ua = ecdh.getPublicKey();
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(as), unb64u(auth), Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const sealed = b.subarray(86);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end -= 1;
  if (end < 0 || plain[end] !== 2) throw new Error('no padding delimiter');
  return plain.subarray(0, end);
}

/** This computer's signing key (P-256), made on first use and kept in `file`. */
export function loadVapid(file) {
  let key;
  try {
    key = createPrivateKey(readFileSync(file, 'utf8'));
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') key = null;
  } catch {
    key = null;
  }
  if (!key) {
    key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  return { privateKey: key, publicKey: b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])) };
}

/** RFC 8292: `Authorization: vapid t=<ES256 JWT for the endpoint's origin>, k=<public key>`. */
export function vapidAuthorization(endpoint, vapid, { now = Date.now(), subject = PUSH_SUBJECT } = {}) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key: vapid.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`;
}

/** RFC 8030's `Topic` (≤ 32 base64url characters): a later push with the same one replaces the earlier. */
export const topicOf = (tag) => b64u(createHash('sha256').update(String(tag)).digest()).slice(0, 32);

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * The phones of this computer and the sending. `allowHttp` lets tests use a plain-HTTP relay.
 * `send({ kind, tag, urgency, ttl, payload })`: `kind` is one of PUSH_KINDS, `payload(lang)` gives
 * `{ title, body, ...data }` in the phone's language; each phone that hears that kind gets its own copy.
 */
export function createPush({ dir, logger, now = () => Date.now(), fetch = globalThis.fetch, relay = process.env.DSH_BOTS_PUSH_RELAY || PUSH_RELAY, allowHttp = false } = {}) {
  const file = join(dir, 'push.json');
  const keyFile = join(dir, 'push-key.pem');
  const log = (level, text) => (logger?.[level] ?? logger?.info)?.call(logger, `bots: ${text}`);
  let vapid = null;
  const key = () => {
    if (!vapid) {
      mkdirSync(dir, { recursive: true });
      vapid = loadVapid(keyFile);
    }
    return vapid;
  };
  let phones = [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(parsed?.phones)) phones = parsed.phones.filter((p) => p && typeof p.endpoint === 'string');
  } catch {}
  const save = () => {
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify({ v: 1, phones }, null, 2)}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    } catch (error) {
      log('warn', `could not save the phones that get notifications: ${error?.message ?? error}`);
    }
  };
  const view = (p) => ({ id: p.id, name: p.name, lang: p.lang, kinds: p.kinds, createdAt: p.createdAt, ...(p.okAt ? { okAt: p.okAt } : {}), ...(p.failedAt ? { failedAt: p.failedAt, failure: p.failure } : {}) });

  /** `GET mobile/push`: the key a phone registers with the relay, the relay, and the phones that get notifications. */
  function info() {
    return { ok: true, vapid: key().publicKey, relay, phones: phones.map(view) };
  }

  /**
   * `mobile/push/subscribe { endpoint, keys: { p256dh, auth }, name?, lang?, kinds? }`: this phone gets
   * notifications (again: the same endpoint is updated). `kinds`: which of PUSH_KINDS it wants (all by default).
   */
  function subscribe(body) {
    const endpoint = str(body?.endpoint, 1000);
    let url;
    try {
      url = new URL(endpoint);
    } catch {
      return { ok: false, reason: 'endpoint must be a URL' };
    }
    if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) return { ok: false, reason: 'endpoint must be https' };
    const p256dh = str(body?.keys?.p256dh, 200);
    const auth = str(body?.keys?.auth, 100);
    if (!onCurve(unb64u(p256dh))) return { ok: false, reason: 'keys.p256dh must be a P-256 public key (base64url, uncompressed)' };
    if (unb64u(auth).length < 16) return { ok: false, reason: 'keys.auth must be 16 bytes (base64url)' };
    const kinds = Array.isArray(body?.kinds) ? PUSH_KINDS.filter((k) => body.kinds.includes(k)) : [...PUSH_KINDS];
    const prev = phones.find((p) => p.endpoint === endpoint);
    const phone = {
      id: prev?.id ?? `phone-${randomBytes(6).toString('hex')}`,
      endpoint,
      p256dh,
      auth,
      name: str(body?.name, 60) || prev?.name || 'Phone',
      lang: body?.lang === 'zh' || body?.lang === 'en' ? body.lang : (prev?.lang ?? 'en'),
      kinds,
      createdAt: prev?.createdAt ?? now(),
    };
    phones = [phone, ...phones.filter((p) => p.endpoint !== endpoint)].slice(0, MAX_PHONES);
    save();
    return { ok: true, phone: view(phone) };
  }

  /** `mobile/push/unsubscribe { endpoint }` (the app) or `{ id }` (the panel): no more notifications there. */
  function unsubscribe(body) {
    const before = phones.length;
    phones = phones.filter((p) => !(p.endpoint === body?.endpoint || (body?.id && p.id === body.id)));
    if (phones.length !== before) save();
    return { ok: true, removed: before - phones.length };
  }

  async function sendTo(phone, data, { tag, urgency, ttl }) {
    let res;
    try {
      const body = encrypt(Buffer.from(JSON.stringify(data)), phone.p256dh, phone.auth);
      res = await fetch(phone.endpoint, {
        method: 'POST',
        headers: {
          authorization: vapidAuthorization(phone.endpoint, key(), { now: now() }),
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: String(ttl),
          urgency,
          ...(tag ? { topic: topicOf(tag) } : {}),
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      return fail(phone, String(error?.message ?? error));
    }
    if (res.status === 404 || res.status === 410) {
      // The relay forgot this phone (the app was removed, or Apple or Google said the device is gone).
      phones = phones.filter((p) => p !== phone);
      save();
      log('info', `a phone (${phone.name}) no longer takes notifications: removed`);
      return 'gone';
    }
    if (res.ok) {
      phone.okAt = now();
      delete phone.failedAt;
      delete phone.failure;
      save();
      return 'ok';
    }
    let text = '';
    try {
      text = (await res.text()).slice(0, 200);
    } catch {}
    return fail(phone, `${res.status} ${text}`.trim());
  }
  function fail(phone, why) {
    const first = !phone.failedAt;
    phone.failedAt = phone.failedAt ?? now();
    phone.failure = why.slice(0, 200);
    if (now() - phone.failedAt > GIVE_UP_MS) phones = phones.filter((p) => p !== phone);
    save();
    if (first) log('info', `a notification to ${phone.name} failed: ${phone.failure}`);
    return 'failed';
  }

  /** Each phone that hears `kind` gets `payload(lang)`; resolves to how many got it. */
  async function send({ kind, tag = '', urgency = 'normal', ttl = 86400, payload }) {
    const to = phones.filter((p) => (p.kinds ?? PUSH_KINDS).includes(kind));
    if (to.length === 0) return 0;
    const results = await Promise.all(to.map((p) => sendTo(p, payload(p.lang), { tag, urgency, ttl })));
    return results.filter((r) => r === 'ok').length;
  }

  /** `mobile/push/test { endpoint? | id? }`: a notification to say it works, to one phone or to all. */
  async function test(body = {}) {
    const to = phones.filter((p) => (!body.endpoint && !body.id) || p.endpoint === body.endpoint || p.id === body.id);
    if (to.length === 0) return { ok: false, reason: 'no phone gets notifications from this computer yet' };
    const results = await Promise.all(
      to.map((p) =>
        sendTo(p, p.lang === 'zh' ? { title: 'DSH Bots', body: '能收到这条，说明这台电脑的通知是通的。', kind: 'test', tag: 'test' } : { title: 'DSH Bots', body: 'If you see this, notifications from this computer work.', kind: 'test', tag: 'test' }, { tag: 'test', urgency: 'normal', ttl: 600 }),
      ),
    );
    return { ok: results.some((r) => r === 'ok'), results: to.map((p, i) => ({ id: p.id, name: p.name, result: results[i], ...(p.failure && results[i] === 'failed' ? { failure: p.failure } : {}) })) };
  }

  return { info, subscribe, unsubscribe, send, test, get count() { return phones.length; } };
}

// --- what a notification says (Bots builds them; the phone shows them as they are) -------------------

/** Text as a notification shows it: one line, markdown marks and links' addresses left out, at most `max` characters. */
export function plainLine(text, max = 200) {
  const t = String(text ?? '')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~`|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** A message that is worth a notification: a bot's answer in the panel's chat (not one sent to a chat app, which says it there). */
export const notifiesOf = (m) => Boolean(m) && m.kind === 'reply' && m.to === 'user' && !m.via && !m.hidden && !m.notSent && !m.failed;

const zh = (lang) => lang === 'zh';

/** A question or an approval waiting for the person. `name`: the bot's name. */
export function askNote(ask, name, lang) {
  const q = ask.questions ?? [];
  if (ask.approval) {
    const what = ask.approval.display?.[lang] ?? ask.approval.display?.en ?? q[0]?.question ?? ask.approval.tool ?? '';
    return { title: zh(lang) ? `${name} 需要你批准` : `${name} needs your approval`, body: plainLine(what) };
  }
  const first = plainLine(q[0]?.question ?? '', 180);
  const more = q.length > 1 ? (zh(lang) ? `（还有 ${q.length - 1} 个问题）` : ` (+${q.length - 1} more)`) : '';
  return { title: zh(lang) ? `${name} 在问你` : `${name} has a question`, body: `${first}${more}` };
}

/** A task that failed or stalled. */
export function taskNote(t, stage, name, lang) {
  const title = plainLine(t.title, 80);
  const last = t.reports?.at?.(-1);
  const detail = last && last.status !== 'progress' ? plainLine(last.text, 160) : '';
  const head = stage === 'failed' ? (zh(lang) ? `任务失败：${title}` : `Task failed: ${title}`) : zh(lang) ? `任务卡住了：${title}` : `Task stalled: ${title}`;
  return { title: head, body: detail ? `${name}${zh(lang) ? '：' : ': '}${detail}` : name };
}

/** A bot's answer. */
export function messageNote(m, name, lang) {
  let body = plainLine(m.text);
  if (!body && m.delivered?.length) body = zh(lang) ? `发来了 ${m.delivered.length} 个文件` : `sent ${m.delivered.length} file${m.delivered.length > 1 ? 's' : ''}`;
  if (!body && m.images?.length) body = zh(lang) ? '[图片]' : '[image]';
  return { title: name, body };
}

/** Seconds since the Mac's keyboard or mouse was last used (null elsewhere, or when it cannot be read). */
export async function idleSeconds() {
  if (process.platform !== 'darwin') return null;
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile('ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime'], { timeout: 2000 }, (error, out) => {
      const ns = error ? null : /"HIDIdleTime"\s*=\s*(\d+)/.exec(String(out))?.[1];
      resolve(ns ? Number(ns) / 1e9 : null);
    });
  });
}
