/**
 * Link previews for the bots chat: one URL in, one card description out.
 *
 * - YouTube (watch, youtu.be, shorts, live, embed): the video id plus oEmbed's
 *   title and channel, so the client can show the thumbnail and play inline.
 * - X / Twitter posts: the post through the public fxtwitter API (text,
 *   author, photos, video, counts); profiles the same way.
 * - Anything else: the page's OpenGraph / Twitter-card meta, `<title>` and icon.
 *
 * Arbitrary pages are only fetched from public addresses (no loopback, LAN or
 * link-local targets, re-checked on every redirect and again on the address the
 * connection actually uses), with a size and time cap.
 * Results are cached in memory.
 *
 * @module @kadaliao/dsh-bots/lib/unfurl
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36 dsh-bots-preview';
const MAX_HTML = 768 * 1024;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 8000;
const OK_TTL = 6 * 3600_000;
const FAIL_TTL = 10 * 60_000;
const CACHE_MAX = 500;

const clip = (v, n) => {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
/** Keep line breaks (post text), only trim and cap. */
const clipText = (v, n) => {
  const s = typeof v === 'string' ? v.replace(/\r/g, '').trim() : '';
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
/** X serves 48px `_normal` avatars by default; ask for 200px. */
const bigAvatar = (v) => (typeof v === 'string' ? v.replace(/_normal(\.\w+)$/, '_200x200$1') : '');
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : undefined);

// --- URL kinds -----------------------------------------------------------------------

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);
const X_HOSTS = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'mobile.x.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com']);
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const X_RESERVED = new Set(['home', 'explore', 'search', 'i', 'settings', 'notifications', 'messages', 'compose', 'intent', 'share', 'hashtag', 'login', 'signup', 'tos', 'privacy']);

/** `t=1m30s` / `t=90` / `start=90` → seconds. */
function startSeconds(v) {
  if (!v) return undefined;
  if (/^\d+$/.test(v)) return Number(v);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(v);
  if (!m || !m[0]) return undefined;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

/** A YouTube video id and start time, or null. */
export function youtubeOf(u) {
  const host = u.hostname.toLowerCase();
  let id = '';
  if (host === 'youtu.be') id = u.pathname.split('/')[1] ?? '';
  else if (YT_HOSTS.has(host)) {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = u.searchParams.get('v') ?? '';
    else if (['shorts', 'live', 'embed', 'v'].includes(parts[0])) id = parts[1] ?? '';
  }
  if (!YT_ID.test(id)) return null;
  const start = startSeconds(u.searchParams.get('t') ?? u.searchParams.get('start') ?? '');
  return { id, start, short: u.pathname.startsWith('/shorts/') };
}

/** `{user, id}` for a post, `{user}` for a profile, or null. */
export function xOf(u) {
  if (!X_HOSTS.has(u.hostname.toLowerCase())) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length >= 3 && (parts[1] === 'status' || parts[1] === 'statuses') && /^\d{1,25}$/.test(parts[2])) return { user: parts[0], id: parts[2] };
  if (parts[0] === 'i' && parts[1] === 'web' && parts[2] === 'status' && /^\d{1,25}$/.test(parts[3] ?? '')) return { user: 'i', id: parts[3] };
  if (parts.length === 1 && /^[A-Za-z0-9_]{1,15}$/.test(parts[0]) && !X_RESERVED.has(parts[0].toLowerCase())) return { user: parts[0] };
  return null;
}

// --- public-address guard -----------------------------------------------------------

const v4Int = (ip) => ip.split('.').reduce((n, p) => ((n << 8) | Number(p)) >>> 0, 0);
/**
 * IPv4 ranges a preview never fetches from. 198.18.0.0/15 is not one of them: fake-IP proxies
 * (Clash, Surge) resolve every public name into it. Pages there are fetched over HTTPS only (`isFakeIp`).
 */
const PRIVATE_V4 = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT; Alibaba Cloud metadata 100.100.100.200
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local; most cloud metadata services
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments; Oracle Cloud metadata 192.0.0.192
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 3], // multicast, reserved, broadcast
].map(([base, bits]) => [v4Int(base), bits]);
const privateV4 = (n) => PRIVATE_V4.some(([base, bits]) => (n ^ base) >>> (32 - bits) === 0);

/** The eight 16-bit groups of a valid IPv6 address (zone dropped, an IPv4 tail folded into two groups). */
function v6Groups(ip) {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    s = `${s.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const groups = (part) => (part ? part.split(':').map((h) => parseInt(h, 16)) : []);
  const [head, rest] = s.split('::');
  if (rest === undefined) return groups(head);
  const h = groups(head);
  const t = groups(rest);
  return [...h, ...Array(8 - h.length - t.length).fill(0), ...t];
}

/**
 * True unless `ip` is a public address. IPv6 is denied by default: only global unicast (2000::/3) passes,
 * minus its documentation, 6to4 and IETF protocol blocks (Teredo, ORCHID, benchmarking). IPv4-mapped
 * (::ffff:0:0/96) and NAT64 (64:ff9b::/96) addresses reach the IPv4 address inside them, which decides,
 * whatever way the address is written.
 */
export function isPrivateAddress(ip) {
  const v = isIP(ip);
  if (v === 4) return privateV4(v4Int(ip));
  if (v !== 6) return true;
  const g = v6Groups(ip);
  if (g.length !== 8 || g.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)) return true;
  const inner = v4Inside(g);
  if (inner !== null) return privateV4(inner);
  if ((g[0] & 0xe000) !== 0x2000) return true;
  return (g[0] === 0x2001 && g[1] < 0x200) || (g[0] === 0x2001 && g[1] === 0xdb8) || g[0] === 0x2002 || (g[0] === 0x3fff && g[1] < 0x1000);
}

/** The IPv4 address an IPv4-mapped (::ffff:0:0/96) or NAT64 (64:ff9b::/96) address reaches, or null. */
function v4Inside(g) {
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  const mapped = zeros(0, 5) && g[5] === 0xffff;
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6);
  return mapped || nat64 ? ((g[6] << 16) | g[7]) >>> 0 : null;
}

const FAKE_IP = v4Int('198.18.0.0') >>> 17;
/**
 * True for 198.18.0.0/15, where fake-IP proxies (Clash/mihomo, Surge, the same on a router) put every name:
 * behind one the address says nothing about where the proxy connects, a private address included.
 * Such pages are fetched over HTTPS only: whatever answers has to hold a certificate for the link's host,
 * which a service on the LAN or this computer cannot have for someone else's name.
 */
export function isFakeIp(ip) {
  const v = isIP(ip);
  const n = v === 4 ? v4Int(ip) : v === 6 ? v4Inside(v6Groups(ip)) : null;
  return n !== null && n >>> 17 === FAKE_IP;
}

const bare = (u) => u.hostname.replace(/^\[|\]$/g, '').toLowerCase();

/** Throws unless `u` is an http(s) link to a public host; `fake` says a fake-IP proxy answered for it. */
async function assertPublic(u, lookup) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s) links');
  if (u.port && !['80', '443', '8080', '8443'].includes(u.port)) throw new Error('unusual port');
  const host = bare(u);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !isIP(host)) throw new Error('not a public host');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('not a public address');
  return { fake: addrs.some((a) => isFakeIp(a.address)) };
}

/** `u` over HTTPS, for a host behind a fake-IP proxy; a plain-HTTP link on another port has no HTTPS twin. */
function overHttps(u) {
  if (u.port) throw new Error('only https behind a fake-IP proxy');
  const out = new URL(u.href);
  out.protocol = 'https:';
  return out;
}

/**
 * A `lookup` for `net.connect` that resolves with `lookup` (promise-style, like `dns/promises`) and fails
 * unless every address passes `allow`. The socket connects to the address checked here, so a name that
 * answers a public address to `assertPublic` and a private one to the connection (DNS rebinding) is refused.
 */
export function checkedLookup(lookup = dnsLookup, allow = (address) => !isPrivateAddress(address)) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') [callback, options] = [options, {}];
    const opts = typeof options === 'number' ? { family: options } : options ?? {};
    Promise.resolve()
      .then(() => lookup(hostname, { ...opts, all: true }))
      .then((found) => {
        const list = (Array.isArray(found) ? found : [found]).map((a) => ({ address: a.address, family: a.family || isIP(a.address) }));
        if (!list.length) throw Object.assign(new Error(`no address for ${hostname}`), { code: 'ENOTFOUND' });
        if (!list.every((a) => allow(a.address))) throw Object.assign(new Error('not a public address'), { code: 'EPRIVATE' });
        if (opts.all) callback(null, list);
        else callback(null, list[0].address, list[0].family);
      })
      .catch((error) => callback(error));
  };
}

const DECODERS = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

/**
 * A web stream over a Node one. Not `Readable.toWeb`: on older Node, cancelling its stream throws
 * "Controller is already closed" as an uncaught exception once the socket closes.
 */
function webStream(stream) {
  let settled = false;
  const settle = (fn) => {
    if (settled) return;
    settled = true;
    fn();
  };
  return new ReadableStream({
    start(controller) {
      stream.on('data', (chunk) => {
        if (settled) return;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if (controller.desiredSize <= 0) stream.pause();
      });
      stream.on('end', () => settle(() => controller.close()));
      stream.on('error', (error) => settle(() => controller.error(error)));
      stream.on('close', () => settle(() => controller.error(new Error('connection closed'))));
    },
    pull() {
      stream.resume();
    },
    cancel() {
      settled = true;
      stream.destroy();
    },
  });
}

/**
 * `fetch(href, {signal, headers})` for pages, as a `Response`, over node:http(s) with `checkedLookup`:
 * never follows redirects, never goes through a proxy, and connects only to addresses `allow` accepts;
 * over plain HTTP, never to a fake-IP proxy's (`isFakeIp`). Certificates are always verified.
 */
export function createPageFetch({ lookup = dnsLookup, allow = (address) => !isPrivateAddress(address) } = {}) {
  const allowHttp = (address) => allow(address) && !isFakeIp(address);
  return (href, { signal, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const u = new URL(href);
      const secure = u.protocol === 'https:';
      const ok = secure ? allow : allowHttp;
      if (isIP(bare(u)) && !ok(bare(u))) throw new Error('not a public address');
      const fail = (error) => reject(signal?.aborted ? signal.reason : error);
      const options = { headers: { 'accept-encoding': 'gzip, deflate, br', ...headers }, signal, agent: false, lookup: checkedLookup(lookup, ok), ...(secure ? { rejectUnauthorized: true } : {}) };
      const req = (secure ? https : http).request(u, options, (res) => {
        try {
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599) throw new Error(`HTTP ${status}`);
          const out = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (name !== 'content-encoding' && name !== 'content-length') for (const v of [].concat(value ?? [])) out.append(name, v);
          }
          if ([204, 205, 304].includes(status)) {
            res.resume();
            resolve(new Response(null, { status, headers: out }));
            return;
          }
          const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
          let stream = res;
          if (encoding && encoding !== 'identity') {
            if (!DECODERS[encoding]) throw new Error(`unsupported encoding ${encoding}`);
            stream = pipeline(res, DECODERS[encoding](), () => {});
          }
          resolve(new Response(webStream(stream), { status, headers: out }));
        } catch (error) {
          res.destroy();
          fail(error);
        }
      });
      req.on('error', fail);
      req.end();
    });
}

async function drop(res) {
  try {
    await res.body?.cancel?.();
  } catch {
    // Nothing to drain.
  }
}

// --- HTML meta ------------------------------------------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', middot: '·', copy: '©', reg: '®', trade: '™' };
export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return Number.isFinite(code) ? String.fromCodePoint(code) : all;
      } catch {
        return all;
      }
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

function attrsOf(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[m[1].toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? m[5] ?? '');
  return out;
}

/** OpenGraph / Twitter / plain meta of one HTML document, resolved against `base`. */
export function parseMeta(html, base) {
  const head = html.slice(0, MAX_HTML);
  const meta = {};
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrsOf(m[0]);
    const key = (a.property ?? a.name ?? a.itemprop ?? '').toLowerCase();
    if (key && a.content !== undefined && !(key in meta)) meta[key] = a.content;
  }
  let icon = '';
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrsOf(m[0]);
    const rel = (a.rel ?? '').toLowerCase();
    if (a.href && /(^|\s)(icon|shortcut icon|apple-touch-icon)(\s|$)/.test(rel) && (!icon || rel.includes('apple-touch-icon'))) icon = a.href;
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1] ?? '';
  const abs = (v) => {
    if (!v) return '';
    try {
      const u = new URL(v, base);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
    } catch {
      return '';
    }
  };
  const image = abs(meta['og:image:secure_url'] ?? meta['og:image'] ?? meta['og:image:url'] ?? meta['twitter:image'] ?? meta['twitter:image:src'] ?? meta.image);
  const w = num(meta['og:image:width']);
  const hgt = num(meta['og:image:height']);
  return {
    title: clip(meta['og:title'] ?? meta['twitter:title'] ?? decodeEntities(titleTag), 200),
    description: clip(meta['og:description'] ?? meta['twitter:description'] ?? meta.description, 400),
    site: clip(meta['og:site_name'] ?? meta['application-name'] ?? '', 80),
    image,
    large: Boolean(image) && (meta['twitter:card'] === 'summary_large_image' || (w !== undefined && hgt !== undefined && w >= 400 && w / hgt >= 1.3)),
    icon: abs(icon) || abs('/favicon.ico'),
    video: abs(meta['og:video:secure_url'] ?? meta['og:video:url'] ?? meta['og:video']),
    author: clip(meta.author ?? meta['article:author'] ?? meta['twitter:creator'] ?? '', 80),
    published: clip(meta['article:published_time'] ?? '', 40),
  };
}

function charsetOf(type, bytes) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(type ?? '')?.[1];
  if (fromHeader) return fromHeader;
  const sniff = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  return /<meta[^>]+charset=["']?([\w-]+)/i.exec(sniff)?.[1] ?? 'utf-8';
}

async function readCapped(res, cap) {
  if (!res.body?.getReader) return new Uint8Array(await res.arrayBuffer()).subarray(0, cap);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size >= cap) {
      try {
        await reader.cancel();
      } catch {
        // Already closed.
      }
      break;
    }
  }
  const out = new Uint8Array(Math.min(size, cap));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, out.length - at);
    out.set(part, at);
    at += part.length;
    if (at >= out.length) break;
  }
  return out;
}

// --- providers ------------------------------------------------------------------------

async function getJsonFrom(fetchImpl, url, signal) {
  const res = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'dsh-bots-preview/1.0' }, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function youtubeCard(u, yt, fetchImpl, signal) {
  const card = {
    ok: true,
    kind: 'youtube',
    url: u.href,
    videoId: yt.id,
    start: yt.start,
    short: yt.short,
    site: 'YouTube',
    image: `https://i.ytimg.com/vi/${yt.id}/hqdefault.jpg`,
    title: '',
    author: '',
  };
  try {
    const o = await getJsonFrom(fetchImpl, `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${yt.id}`)}`, signal);
    card.title = clip(o?.title, 200);
    card.author = clip(o?.author_name, 80);
    card.authorUrl = typeof o?.author_url === 'string' ? o.author_url : undefined;
  } catch {
    // The id alone still plays.
  }
  return card;
}

function mediaOf(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 4)
    .map((m) => {
      if (m?.type === 'photo') return { type: 'photo', url: m.url, width: num(m.width), height: num(m.height) };
      if (m?.type === 'video' || m?.type === 'gif') {
        const mp4 = (Array.isArray(m.variants) ? m.variants : []).filter((v) => v?.content_type === 'video/mp4').sort((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0));
        const pick = mp4.find((v) => (v.bitrate ?? 0) >= 800_000) ?? mp4[mp4.length - 1];
        return { type: m.type, url: pick?.url ?? m.url, thumb: m.thumbnail_url, width: num(m.width), height: num(m.height), duration: num(m.duration) };
      }
      return null;
    })
    .filter((m) => m && typeof m.url === 'string');
}

function postOf(t) {
  return {
    text: clipText(t?.text, 1200),
    author: { name: clip(t?.author?.name, 80), handle: clip(t?.author?.screen_name, 40), avatar: bigAvatar(t?.author?.avatar_url), verified: Boolean(t?.author?.verification?.verified) },
    createdAt: num(t?.created_timestamp) ? num(t.created_timestamp) * 1000 : undefined,
    media: mediaOf(t?.media?.all ?? [...(t?.media?.photos ?? []), ...(t?.media?.videos ?? [])]),
  };
}

async function xCard(u, x, fetchImpl, signal) {
  if (x.id) {
    const d = await getJsonFrom(fetchImpl, `https://api.fxtwitter.com/${encodeURIComponent(x.user)}/status/${x.id}`, signal);
    const t = d?.tweet;
    if (!t) throw new Error(d?.message || 'post not found');
    const post = postOf(t);
    return {
      ok: true,
      kind: 'x',
      url: typeof t.url === 'string' ? t.url : u.href,
      site: 'X',
      ...post,
      likes: num(t.likes),
      retweets: num(t.retweets),
      replies: num(t.replies),
      views: num(t.views),
      quote: t.quote ? { url: t.quote.url, ...postOf(t.quote) } : undefined,
    };
  }
  const d = await getJsonFrom(fetchImpl, `https://api.fxtwitter.com/${encodeURIComponent(x.user)}`, signal);
  const p = d?.user;
  if (!p) throw new Error(d?.message || 'profile not found');
  return {
    ok: true,
    kind: 'x-profile',
    url: typeof p.url === 'string' ? p.url : u.href,
    site: 'X',
    author: { name: clip(p.name, 80), handle: clip(p.screen_name, 40), avatar: bigAvatar(p.avatar_url), verified: Boolean(p.verification?.verified) },
    text: clipText(p.description, 400),
    banner: typeof p.banner_url === 'string' ? p.banner_url : '',
    followers: num(p.followers),
    following: num(p.following),
  };
}

async function pageCard(u, fetchPage, lookup, signal) {
  let url = u;
  let res;
  for (let hop = 0; ; hop += 1) {
    const { fake } = await assertPublic(url, lookup);
    if (fake && url.protocol === 'http:') url = overHttps(url);
    res = await fetchPage(url.href, { redirect: 'manual', signal, headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml;q=0.9,image/*;q=0.8,*/*;q=0.5', 'accept-language': 'en,zh;q=0.8' } });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) break;
    await drop(res);
    if (hop >= MAX_REDIRECTS) throw new Error('too many redirects');
    url = new URL(loc, url);
  }
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || /^image\//i.test(type) || (type && !/html|xml/i.test(type))) await drop(res);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (/^image\//i.test(type)) {
    return { ok: true, kind: 'image', url: u.href, image: url.href, site: url.hostname.replace(/^www\./, ''), title: decodeURIComponent(url.pathname.split('/').pop() || url.hostname) };
  }
  if (type && !/html|xml/i.test(type)) throw new Error(`not a page (${type.split(';')[0]})`);
  const bytes = await readCapped(res, MAX_HTML);
  let html;
  try {
    html = new TextDecoder(charsetOf(type, bytes)).decode(bytes);
  } catch {
    html = new TextDecoder('utf-8').decode(bytes);
  }
  const m = parseMeta(html, url.href);
  if (!m.title && !m.description && !m.image) throw new Error('no preview data');
  return { ok: true, kind: 'page', url: u.href, finalUrl: url.href !== u.href ? url.href : undefined, site: m.site || url.hostname.replace(/^www\./, ''), host: url.hostname.replace(/^www\./, ''), ...m };
}

// --- entry ------------------------------------------------------------------------------

/**
 * Describe one link for a preview card.
 * `fetchImpl` reaches the fixed YouTube and fxtwitter APIs; `fetchPage` fetches any other page, and by default
 * connects only to public addresses that `lookup` gives (`createPageFetch`).
 * @param {string} raw
 * @param {{fetchImpl?: typeof fetch, fetchPage?: typeof fetch, lookup?: Function, timeoutMs?: number}} [opts]
 * @returns {Promise<object>} `{ok: true, kind, url, ...}` or `{ok: false, url, reason}`.
 */
export async function unfurl(raw, { fetchImpl = fetch, lookup = dnsLookup, fetchPage = createPageFetch({ lookup }), timeoutMs = TIMEOUT_MS } = {}) {
  let u;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    return { ok: false, url: String(raw ?? ''), reason: 'not a URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, url: u.href, reason: 'only http(s) links' };
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const yt = youtubeOf(u);
    if (yt) return await youtubeCard(u, yt, fetchImpl, signal);
    const x = xOf(u);
    if (x) {
      try {
        return await xCard(u, x, fetchImpl, signal);
      } catch (error) {
        return { ok: false, kind: 'x', url: u.href, reason: error?.message ?? String(error) };
      }
    }
    return await pageCard(u, fetchPage, lookup, signal);
  } catch (error) {
    return { ok: false, url: u.href, reason: error?.name === 'TimeoutError' || signal.aborted ? 'timed out' : error?.message ?? String(error) };
  }
}

/** `unfurl` behind an in-memory cache that also merges concurrent requests for one URL. */
export function createUnfurler(opts = {}) {
  const cache = new Map();
  const now = opts.now ?? Date.now;
  return (raw) => {
    const key = String(raw ?? '').trim();
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.value;
    const value = unfurl(key, opts).then((card) => {
      cache.set(key, { value: Promise.resolve(card), until: now() + (card.ok ? OK_TTL : FAIL_TTL) });
      return card;
    });
    cache.delete(key);
    cache.set(key, { value, until: now() + TIMEOUT_MS * 2 });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return value;
  };
}
