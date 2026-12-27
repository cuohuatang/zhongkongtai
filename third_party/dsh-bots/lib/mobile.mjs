/**
 * The phone port (Bots 0.24): where the DSH Bots app reaches the panel's routes.
 *
 * Harness's own web server signs in a browser (a launch token traded for a cookie bound to a host and a port
 * that change on every start), so the app comes here instead, with a token of its own:
 *
 * - On `127.0.0.1:<port>` (7878 unless set otherwise; a free one when that is taken), for a phone that reaches
 *   the computer over SSH and forwards to it. The port and a token made at every start are written to
 *   `mobile.json` (only the account can read it), which the app reads over that SSH connection. An SSH key the
 *   app made may do nothing else: its line in `authorized_keys` forwards only to this port and prints only
 *   that file, which is why the port stays the same from start to start.
 * - On the computer's LAN addresses (HTTPS, with a self-signed TLS certificate persisted in `mobile-cert.pem` /
 *   `mobile-key.pem` and pinned by SHA-256 fingerprint in the pairing QR code) and/or Tailscale addresses (HTTP
 *   inside Tailscale's WireGuard tunnel), same port number, when "Direct via QR" is switched on in the panel:
 *   a phone on the same Wi-Fi, behind a router running Tailscale subnet routing, on a custom host/IP/domain,
 *   or in the same tailnet pairs by scanning one QR code and gets a token of its own. Tokens are kept as
 *   SHA-256 hashes in `devices.json`; a phone removed in the panel is refused from then on.
 *
 * Each request needs the token (`Authorization: Bearer …`). A request a browser made (`Origin` or
 * `Sec-Fetch-Site`) and one for a host name that is not allowed for that listener (DNS rebinding) are refused
 * before that. No CORS header is ever sent. Routes are the panel's, registered here as they are on Harness's
 * web server (`createRegistry`).
 *
 * `hooks/<id>…` on `127.0.0.1` is for scripts (Bots 0.34, lib/hooks.mjs): a hook's own token opens it, never the
 * app's, and that token opens nothing else. It is no registered route, so a phone's listeners do not have it.
 */

import { createServer } from 'node:http';
import { createServer as createHttpsServerDefault } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ensureTlsCert } from './mobile-tls.mjs';

/** What the app checks in `mobile/hello`: raised whenever a route the app uses changes. */
export const API_VERSION = 1;
export const DEFAULT_PORT = 7878;
export const PAIR_TTL_MS = 5 * 60_000;
/** Wrong pairing codes in a minute before `mobile/claim` stops answering for the rest of it. */
export const CLAIM_TRIES = 10;
export const MAX_DEVICES = 20;
const NAME_MAX = 60;
/** How often addresses are looked for again (Tailscale or Wi-Fi may come up after Harness), and a taken port tried again. */
const RESCAN_MS = 60_000;
/** A Bots that is being reloaded may hold the port a moment longer: tries before taking a free one instead. */
const BUSY_TRIES = 5;
const BUSY_WAIT_MS = 400;
/** A device's last use is written at most this often. */
const SEEN_EVERY_MS = 10 * 60_000;
const ROUTE_PREFIX = '/__dsh_bots';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

const SKIP_LAN_IFACE = /^(lo\d*|utun\d*|tailscale\d*|awdl\d*|llw\d*|gif\d*|stf\d*|ap\d*|anpi\d*|bridge\d*|docker\d*|br-[0-9a-f]+|veth\S*|virbr\d*|cni\d*|flannel\S*|kube\S*|podman\d*|vmnet\d*|vboxnet\d*)$/i;
const SKIP_LAN_KEYWORD = /tailscale|loopback|vmware|virtualbox|wsl|hyper-v/i;
const PHYSICAL_LAN_IFACE = /^(en\d+|eth\d+|enp\S+|ens\S+|eno\S+|enx\S+|wlan\d+|wlp\S+|wlo\S+|wlx\S+|wi-fi|wlan|ethernet|以太网)/i;

/**
 * Routes registered the way Harness's web server takes them (`{ kind: 'exact' | 'prefix', path, handler }`),
 * found the same way: an exact path first, then the longest prefix (the path itself or below it).
 */
export function createRegistry() {
  const exact = new Map();
  const prefixes = [];
  return {
    register({ kind, path, handler }) {
      if (kind === 'exact') {
        exact.set(path, handler);
        return () => exact.get(path) === handler && exact.delete(path);
      }
      const entry = { path, handler };
      prefixes.push(entry);
      prefixes.sort((a, b) => b.path.length - a.path.length);
      return () => {
        const i = prefixes.indexOf(entry);
        if (i >= 0) prefixes.splice(i, 1);
      };
    },
    find(pathname) {
      const hit = exact.get(pathname);
      if (hit) return hit;
      return prefixes.find((p) => pathname === p.path || pathname.startsWith(`${p.path}/`))?.handler;
    },
  };
}

/**
 * The machine's Tailscale addresses: in Tailscale's ranges (100.64.0.0/10, fd7a:115c:a1e0::/48) and on
 * Tailscale's interface (`utun*` on macOS, `tailscale*` elsewhere, "Tailscale" on Windows). A carrier's
 * CGNAT hands out 100.64.0.0/10 too, on the Wi-Fi or cellular interface: the port is never opened there.
 */
export function tailscaleAddresses(ifaces = networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces ?? {})) {
    if (!/^(utun\d*|tailscale\d*)$/i.test(name) && !/tailscale/i.test(name)) continue;
    for (const a of list ?? []) {
      if (a.internal) continue;
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (v4) {
        const [x, y] = String(a.address).split('.').map(Number);
        if (x === 100 && y >= 64 && y <= 127) out.push(a.address);
      } else if (/^fd7a:115c:a1e0:/i.test(a.address)) out.push(a.address);
    }
  }
  return [...new Set(out)];
}

/**
 * The machine's private LAN addresses (RFC 1918 IPv4 and non-Tailscale ULA IPv6) on non-virtual interfaces,
 * ordered with physical IPv4 LAN adapters first so the default pairing address is the one a phone on the
 * same Wi-Fi or behind a Tailscale subnet router can reach. Never includes public IPs or link-local addresses.
 */
export function lanAddresses(ifaces = networkInterfaces()) {
  const found = [];
  for (const [name, list] of Object.entries(ifaces ?? {})) {
    if (SKIP_LAN_IFACE.test(name) || SKIP_LAN_KEYWORD.test(name)) continue;
    const ifaceRank = PHYSICAL_LAN_IFACE.test(name) ? 0 : 10;
    for (const a of list ?? []) {
      if (a.internal) continue;
      const addr = String(a.address ?? '').trim();
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (v4) {
        const [x, y] = addr.split('.').map(Number);
        if (x === 192 && y === 168) found.push({ addr, rank: ifaceRank + 0 });
        else if (x === 10) found.push({ addr, rank: ifaceRank + 1 });
        else if (x === 172 && y >= 16 && y <= 31) found.push({ addr, rank: ifaceRank + 2 });
      } else if (/^f[cd][0-9a-f]{2}:/i.test(addr) && !/^fd7a:115c:a1e0:/i.test(addr)) {
        found.push({ addr: addr.toLowerCase(), rank: ifaceRank + 20 });
      }
    }
  }
  found.sort((a, b) => a.rank - b.rank);
  return [...new Set(found.map((x) => x.addr))];
}

function nonInternalAddresses(ifaces = networkInterfaces()) {
  const out = new Set();
  for (const list of Object.values(ifaces ?? {})) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      const addr = String(a.address ?? '').trim();
      if (addr) out.add(addr.includes(':') ? addr.toLowerCase() : addr);
    }
  }
  return out;
}

/** Whether `host` is a syntactically valid DNS hostname (no scheme, path, port, or all-numeric fake IPv4). */
export function isValidHostname(host) {
  const clean = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!clean || clean.length > 253) return false;
  const labels = clean.split('.');
  if (labels.every((l) => /^\d+$/.test(l))) return false;
  return labels.every((l) => l.length >= 1 && l.length <= 63 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(l));
}

/**
 * Parses a manual pairing host/endpoint override (`host`, `host:port`, `[ipv6]`, `[ipv6]:port`, or empty to clear)
 * and an optional explicit `port` (1–65535). Returns `{ ok: true, host, port }` or `{ ok: false, reason }`.
 */
export function parseEndpointOverride(rawHost, rawPort) {
  const text = typeof rawHost === 'string' ? rawHost.trim() : '';
  let host = '';
  let embeddedPort = null;

  if (text) {
    if (/[\s/?#@\\]|^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      return { ok: false, reason: 'enter an IP address or hostname (no http:// or path)' };
    }
    if (text.startsWith('[')) {
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
      if (!m || !isIPv6(m[1])) return { ok: false, reason: 'invalid IPv6 address' };
      host = m[1].toLowerCase();
      if (m[2] !== undefined) embeddedPort = Number(m[2]);
    } else {
      const firstColon = text.indexOf(':');
      const lastColon = text.lastIndexOf(':');
      if (firstColon >= 0 && firstColon === lastColon) {
        host = text.slice(0, firstColon);
        const portText = text.slice(firstColon + 1);
        if (!/^\d+$/.test(portText)) return { ok: false, reason: 'the override port must be a number from 1 to 65535' };
        embeddedPort = Number(portText);
      } else {
        host = text;
      }
      if (!host) {
        // `:port` with no host keeps auto-detected host while overriding the advertised port
      } else if (isIPv4(host)) {
        // valid IPv4 as-is
      } else if (isIPv6(host)) {
        host = host.toLowerCase();
      } else if (isValidHostname(host)) {
        host = (host.endsWith('.') ? host.slice(0, -1) : host).toLowerCase();
      } else {
        return { ok: false, reason: 'invalid host: enter an IPv4, IPv6, or hostname' };
      }
    }
  }

  let port = embeddedPort;
  if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
    port = Number(rawPort);
  }
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return { ok: false, reason: 'the override port must be a number from 1 to 65535' };
  }
  return { ok: true, host, port };
}

/** The host part of a `Host` header, lowercased: `[v6]` keeps its brackets; a port is dropped. */
export function hostOf(header) {
  const h = String(header ?? '').trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(0, end + 1) : '';
  }
  const colon = h.indexOf(':');
  return colon >= 0 ? h.slice(0, colon) : h;
}

/**
 * The computer's name as its owner knows it: on macOS the one in System Settings (`scutil --get ComputerName`),
 * since `os.hostname()` there is often what the network called it ("bogon"); elsewhere the host name.
 */
export function computerName() {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (name) return name;
    } catch {}
  }
  return osHostname();
}

const literal = (address) => (address.includes(':') ? `[${address.toLowerCase()}]` : address.toLowerCase());

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Written whole (a temporary file renamed over it), readable by the account only. */
function writePrivate(path, value) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

/** A request's body as text; null when it is over `limit` bytes or did not arrive whole. */
function readText(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => resolve(size > limit ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

async function readBody(req, limit = 4096) {
  const text = await readText(req, limit);
  if (text === null) return null;
  try {
    const body = JSON.parse(text || '{}');
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

/**
 * The phone port. `dir` is Bots' folder (`mobile.json`, `devices.json`, and LAN TLS cert files live there);
 * `qr(text)` draws a pairing code as SVG; `hooks(request)` answers a script's (lib/hooks.mjs). Nothing listens
 * until `start()`; `stop()` closes everything and takes `mobile.json` away (only if it is still this process's:
 * another Harness on the same folder may have written its own since). Tests pass `defaultPort: 0` (any free
 * port) and their own address discovery functions.
 */
export function createMobileGateway({
  dir,
  version = '',
  logger,
  qr = null,
  hooks = null,
  now = Date.now,
  defaultPort = DEFAULT_PORT,
  tailnetAddresses = () => tailscaleAddresses(networkInterfaces()),
  lanAddresses: lanAddressList = () => lanAddresses(networkInterfaces()),
  allInterfaceAddresses = () => nonInternalAddresses(networkInterfaces()),
  hostname = computerName,
  createHttpServer = createServer,
  createHttpsServer = createHttpsServerDefault,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const registry = createRegistry();
  const configPath = join(dir, 'devices.json');
  const discoveryPath = join(dir, 'mobile.json');
  const log = (level, text) => (logger?.[level] ?? logger?.info)?.call(logger, `bots: ${text}`);
  let name = '';
  const nameOf = () => (name ||= hostname() || 'Computer');

  const loaded = readJson(configPath);
  const rawLoadedHost = typeof loaded?.directHost === 'string' ? loaded.directHost : typeof loaded?.lanHost === 'string' ? loaded.lanHost : '';
  const rawLoadedPort = loaded?.directPort !== undefined ? loaded.directPort : loaded?.lanPort;
  const loadedHost = rawLoadedHost ? parseEndpointOverride(rawLoadedHost, rawLoadedPort) : { ok: false };
  const loadedPort = Number.isInteger(rawLoadedPort) && rawLoadedPort >= 1 && rawLoadedPort <= 65535 ? rawLoadedPort : null;
  const directOn = typeof loaded?.direct === 'boolean' ? loaded.direct : loaded?.lan === true || loaded?.tailscale === true;
  const config = {
    local: loaded?.local !== false,
    direct: directOn,
    directHost: loadedHost.ok ? loadedHost.host : '',
    directPort: loadedHost.ok ? loadedHost.port : loadedPort,
    port: Number.isInteger(loaded?.port) && loaded.port >= 1024 && loaded.port <= 65535 ? loaded.port : defaultPort,
    devices: Array.isArray(loaded?.devices)
      ? loaded.devices
          .filter((d) => d && typeof d.id === 'string' && /^[0-9a-f]{64}$/.test(d.hash ?? ''))
          .map((d) => ({
            id: d.id,
            name: typeof d.name === 'string' ? d.name : 'Phone',
            hash: d.hash,
            via: d.via === 'lan' ? 'lan' : 'tailscale',
            ...(typeof d.host === 'string' && d.host ? { host: d.host.toLowerCase() } : {}),
            createdAt: Number(d.createdAt) || 0,
            lastSeenAt: Number(d.lastSeenAt) || 0,
          }))
          .slice(0, MAX_DEVICES)
      : [],
  };
  const save = () =>
    writePrivate(configPath, {
      version: 1,
      local: config.local,
      direct: config.direct,
      ...(config.directHost ? { directHost: config.directHost } : {}),
      ...(config.directPort ? { directPort: config.directPort } : {}),
      // Kept in sync so downgrading to a version before unified direct keeps Tailscale direct state.
      tailscale: config.direct,
      port: config.port,
      devices: config.devices,
    });

  let localToken = '';
  let local = null; // { server, port, error? }
  let tailnet = []; // [{ address, server }]
  let tailnetError = '';
  let lan = []; // [{ address, server }]
  let lanError = '';
  let tls = null; // { keyPem, certPem, fingerprint }
  let pairing = null; // { code, expiresAt, via, host }
  let claims = { minute: 0, count: 0 };
  let rescan = null;
  let running = false;

  const deviceFor = (hash, via) => config.devices.find((d) => d.hash === hash && (d.via === 'lan' ? 'lan' : 'tailscale') === via);
  const sameSecret = (a, b) => {
    const x = Buffer.from(sha256(a), 'hex');
    const y = Buffer.from(sha256(b), 'hex');
    return a !== '' && b !== '' && timingSafeEqual(x, y);
  };
  const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(String(req.headers?.authorization ?? ''))?.[1] ?? '';

  function hello(via) {
    return { ok: true, apiVersion: API_VERSION, botsVersion: version, host: { name: nameOf(), os: process.platform }, via };
  }

  /** `mobile/claim { code, name }`: a phone trades the pairing code for a token of its own. */
  function claim(body, via = 'tailscale') {
    const minute = Math.floor(now() / 60_000);
    if (claims.minute !== minute) claims = { minute, count: 0 };
    if (claims.count >= CLAIM_TRIES) return { ok: false, reason: 'too many tries' };
    const code = typeof body?.code === 'string' ? body.code : '';
    if (!pairing || pairing.via !== via || !sameSecret(code, pairing.code)) {
      claims.count += 1;
      return { ok: false, reason: 'invalid' };
    }
    if (now() > pairing.expiresAt) {
      pairing = null;
      return { ok: false, reason: 'expired' };
    }
    const pairedHost = pairing.host || '';
    pairing = null;
    const token = b64u(randomBytes(32));
    const deviceName = (typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '').slice(0, NAME_MAX) || 'Phone';
    const device = {
      id: `dev-${b64u(randomBytes(6))}`,
      name: deviceName,
      hash: sha256(token),
      via,
      ...(pairedHost ? { host: pairedHost } : {}),
      createdAt: now(),
      lastSeenAt: now(),
    };
    config.devices = [...config.devices, device].slice(-MAX_DEVICES);
    save();
    log('info', `phone "${deviceName}" paired over ${via === 'lan' ? 'LAN (TLS)' : 'Tailscale'}`);
    return { ok: true, token, deviceId: device.id };
  }

  /** Checks whether a `Host` header is allowed for a LAN TLS listener bound on `listenAddress`. */
  function isAllowedLanHost(listenAddress) {
    const own = literal(listenAddress);
    return (host) => {
      if (!host) return false;
      if (host === own) return true;
      if (config.directHost && host === literal(config.directHost)) return true;
      if (pairing?.via === 'lan' && pairing.host && host === literal(pairing.host)) return true;
      return config.devices.some((d) => d.via === 'lan' && d.host && host === literal(d.host));
    };
  }

  /** Answers one request on a listener: `via` is 'local', 'tailscale', or 'lan'; `hostOk` checks the Host header. */
  function handle(via, hostOk) {
    const checkHost = typeof hostOk === 'function' ? hostOk : (h) => hostOk.has(h);
    return async (req, res) => {
      try {
        if (req.headers?.origin !== undefined || req.headers?.['sec-fetch-site'] !== undefined) {
          return sendJson(res, 403, { ok: false, reason: 'forbidden' });
        }
        if (!checkHost(hostOf(req.headers?.host))) return sendJson(res, 403, { ok: false, reason: 'forbidden' });
        const url = new URL(req.url ?? '/', 'http://localhost');
        const path = url.pathname;
        if ((via === 'tailscale' || via === 'lan') && path === `${ROUTE_PREFIX}/mobile/claim`) {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, reason: 'method not allowed' });
          const body = await readBody(req);
          return sendJson(res, 200, body ? claim(body, via) : { ok: false, reason: 'bad-request' });
        }
        const token = bearer(req);
        if (via === 'local' && hooks && path.startsWith(`${ROUTE_PREFIX}/hooks/`)) {
          const answer = await hooks({ method: req.method, path: path.slice(`${ROUTE_PREFIX}/hooks/`.length), token, read: (limit) => readText(req, limit) });
          for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value);
          return sendJson(res, answer.status, answer.body);
        }
        let device = null;
        if (via === 'local') {
          if (!sameSecret(token, localToken)) return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
        } else {
          device = token ? deviceFor(sha256(token), via) : null;
          if (!device) return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
          if (now() - (device.lastSeenAt ?? 0) > SEEN_EVERY_MS) {
            device.lastSeenAt = now();
            try {
              save();
            } catch {}
          }
        }
        if (path === `${ROUTE_PREFIX}/mobile/hello` && req.method === 'GET') return sendJson(res, 200, hello(via));
        const handler = path.startsWith(`${ROUTE_PREFIX}/`) ? registry.find(path) : undefined;
        if (!handler) return sendJson(res, 404, { ok: false, reason: 'no such route' });
        return await handler(req, res);
      } catch (error) {
        if (!res.headersSent) sendJson(res, 500, { ok: false, reason: error?.message ?? 'error' });
        else res.destroy();
      }
    };
  }

  function listen(makeServer, handler, port, host, tlsOptions = null) {
    return new Promise((resolve) => {
      const server = tlsOptions ? makeServer(tlsOptions, handler) : makeServer(handler);
      const fail = (error) => resolve({ server: null, error });
      server.once('error', fail);
      server.listen({ port, host, exclusive: true }, () => {
        server.off('error', fail);
        server.on('error', (error) => log('warn', `the phone port on ${host}: ${error?.message ?? error}`));
        server.unref?.();
        resolve({ server, port: server.address().port });
      });
    });
  }
  const close = (server) => new Promise((resolve) => (server ? (server.close(() => resolve()), server.closeAllConnections?.()) : resolve()));

  function writeDiscovery() {
    try {
      writePrivate(discoveryPath, { v: 1, apiVersion: API_VERSION, port: local.port, token: localToken, botsVersion: version, pid: process.pid, startedAt: now() });
    } catch (error) {
      log('warn', `mobile.json could not be written: ${error?.message ?? error}`);
    }
  }

  /** Phone access switched off in the panel: the app reads that, instead of thinking Harness is not running. */
  function writeOff() {
    try {
      writePrivate(discoveryPath, { v: 1, off: true, apiVersion: API_VERSION, botsVersion: version, pid: process.pid });
    } catch (error) {
      log('warn', `mobile.json could not be written: ${error?.message ?? error}`);
    }
  }

  async function startLocal() {
    if (local) return;
    if (!config.local) return writeOff();
    localToken = b64u(randomBytes(32));
    const handler = handle('local', LOOPBACK);
    let opened = await listen(createHttpServer, handler, config.port, '127.0.0.1');
    for (let i = 1; i < BUSY_TRIES && !opened.server && opened.error?.code === 'EADDRINUSE'; i++) {
      await wait(BUSY_WAIT_MS);
      if (!running || !config.local) return;
      opened = await listen(createHttpServer, handler, config.port, '127.0.0.1');
    }
    let fallback = '';
    if (!opened.server) {
      fallback = opened.error?.code === 'EADDRINUSE' ? 'in use' : String(opened.error?.message ?? opened.error);
      opened = await listen(createHttpServer, handler, 0, '127.0.0.1');
    }
    if (!opened.server) {
      local = { server: null, port: 0, error: String(opened.error?.message ?? opened.error) };
      log('warn', `no phone port: ${local.error}`);
      return;
    }
    local = { server: opened.server, port: opened.port, handler, ...(fallback ? { fallback } : {}) };
    writeDiscovery();
    if (fallback) log('warn', `the phone port ${config.port} is ${fallback}; using 127.0.0.1:${local.port} (an SSH key limited to ${config.port} cannot reach it)`);
    else log('info', `phone port on 127.0.0.1:${local.port}`);
  }

  /** On a free port because ours was taken: take ours back once it is free (an SSH key limited to it works again). */
  async function reclaimLocal() {
    if (!running || !local?.fallback || !local.server) return;
    const opened = await listen(createHttpServer, local.handler, config.port, '127.0.0.1');
    if (!opened.server) return;
    if (!running || !local?.fallback) return void close(opened.server);
    const old = local.server;
    local = { server: opened.server, port: opened.port, handler: local.handler };
    writeDiscovery();
    log('info', `phone port back on 127.0.0.1:${local.port}`);
    await close(old);
  }

  /** Closes the local listener; `mobile.json` goes with it if it is this process's (another Harness may have written its own). */
  async function stopLocal() {
    const server = local?.server;
    local = null;
    localToken = '';
    if (readJson(discoveryPath)?.pid === process.pid) rmSync(discoveryPath, { force: true });
    await close(server);
  }

  /** Opens the port on every Tailscale address there is now, and closes it on ones that went away. */
  async function syncTailnet() {
    if (!running || !config.direct) return;
    const want = tailnetAddresses();
    tailnetError = '';
    for (const t of tailnet.filter((t) => !want.includes(t.address))) await close(t.server);
    tailnet = tailnet.filter((t) => want.includes(t.address) && t.server);
    for (const address of want) {
      if (tailnet.some((t) => t.address === address)) continue;
      const opened = await listen(createHttpServer, handle('tailscale', new Set([literal(address)])), config.port, address);
      if (opened.server) {
        tailnet.push({ address, server: opened.server });
        log('info', `phone port on Tailscale ${literal(address)}:${config.port}`);
      } else {
        tailnetError = opened.error?.code === 'EADDRINUSE' ? 'in use' : String(opened.error?.message ?? opened.error);
        log('warn', `the phone port on Tailscale ${literal(address)}:${config.port}: ${tailnetError}`);
      }
    }
  }

  async function stopTailnet() {
    const all = tailnet;
    tailnet = [];
    tailnetError = '';
    await Promise.all(all.map((t) => close(t.server)));
  }

  /**
   * Opens the HTTPS phone port on every detected LAN address (plus a custom `directHost` IP if it belongs to
   * a local non-loopback interface), skipping addresses already claimed by Tailscale on the same port.
   */
  async function syncLan() {
    if (!running || !config.direct) return;
    const tailnetSet = new Set(tailnet.map((t) => t.address.toLowerCase()));
    const want = [...lanAddressList()];
    if (config.directHost && (isIPv4(config.directHost) || isIPv6(config.directHost))) {
      const hostNorm = config.directHost.toLowerCase();
      const localIfaces = allInterfaceAddresses();
      if (localIfaces.has(hostNorm) && !want.some((a) => a.toLowerCase() === hostNorm)) {
        want.push(config.directHost);
      }
    }
    const filtered = want.filter((addr) => !tailnetSet.has(addr.toLowerCase()));
    lanError = '';
    for (const t of lan.filter((t) => !filtered.includes(t.address))) await close(t.server);
    lan = lan.filter((t) => filtered.includes(t.address) && t.server);
    if (!filtered.length) return;
    if (!tls) {
      try {
        tls = ensureTlsCert(dir, { now, logger });
      } catch (error) {
        lanError = String(error?.message ?? error);
        log('warn', `LAN TLS certificate could not be created: ${lanError}`);
        return;
      }
    }
    const tlsOptions = { key: tls.keyPem, cert: tls.certPem };
    for (const address of filtered) {
      if (lan.some((t) => t.address === address)) continue;
      const opened = await listen(createHttpsServer, handle('lan', isAllowedLanHost(address)), config.port, address, tlsOptions);
      if (opened.server) {
        lan.push({ address, server: opened.server });
        log('info', `phone port on LAN (HTTPS) ${literal(address)}:${config.port}`);
      } else {
        lanError = opened.error?.code === 'EADDRINUSE' ? 'in use' : String(opened.error?.message ?? opened.error);
        log('warn', `the phone port on LAN ${literal(address)}:${config.port}: ${lanError}`);
      }
    }
  }

  async function stopLan() {
    const all = lan;
    lan = [];
    lanError = '';
    await Promise.all(all.map((t) => close(t.server)));
  }

  async function start() {
    if (running) return;
    running = true;
    await startLocal();
    await syncTailnet();
    await syncLan();
    rescan = setInterval(() => void rescanNow(), RESCAN_MS);
    rescan.unref?.();
  }

  /** Once a minute: network addresses that came or went, and our port if we had to take another. */
  async function rescanNow() {
    await syncTailnet();
    await syncLan();
    await reclaimLocal();
  }

  async function stop() {
    running = false;
    if (rescan) clearInterval(rescan);
    rescan = null;
    pairing = null;
    // Close all listeners at once: a Bots reloading in this process wants the port back as soon as it can.
    await Promise.all([stopTailnet(), stopLan(), stopLocal()]);
  }

  /** The panel's view (`GET mobile`). */
  function view() {
    const directError = lanError || tailnetError || (!lan.length && !tailnet.length ? 'no direct address' : '');
    return {
      ok: true,
      apiVersion: API_VERSION,
      port: config.port,
      local: {
        on: config.local,
        running: Boolean(local?.server),
        ...(local?.server ? { port: local.port } : {}),
        ...(local?.fallback ? { fallback: local.fallback } : {}),
        ...(local?.error ? { error: local.error } : {}),
        file: discoveryPath,
      },
      direct: {
        on: config.direct,
        lan: lan.map((t) => t.address),
        tailscale: tailnet.map((t) => t.address),
        host: config.directHost,
        ...(config.directPort ? { port: config.directPort } : {}),
        ...(config.direct && tls && lan.length ? { fingerprint: tls.fingerprint } : {}),
        ...(config.direct && directError ? { error: directError } : {}),
      },
      devices: config.devices.map(({ id, name, via, host, createdAt, lastSeenAt }) => ({
        id,
        name,
        via: via === 'lan' ? 'lan' : 'tailscale',
        ...(host ? { host } : {}),
        createdAt,
        lastSeenAt,
      })),
      ...(pairing && now() <= pairing.expiresAt ? { pairing: { expiresAt: pairing.expiresAt, via: pairing.via } } : {}),
    };
  }

  /**
   * `mobile/settings { local?, direct?, directHost?, directPort?, port? }` (also accepting legacy
   * `lan`/`tailscale`/`lanHost`/`lanPort` aliases): switches and port; listeners follow at once.
   */
  async function configure(body) {
    const next = { ...config };
    if (typeof body?.local === 'boolean') next.local = body.local;
    if (typeof body?.direct === 'boolean') next.direct = body.direct;
    else if (typeof body?.lan === 'boolean' && typeof body?.tailscale === 'boolean') next.direct = body.lan || body.tailscale;
    else if (typeof body?.lan === 'boolean') next.direct = body.lan;
    else if (typeof body?.tailscale === 'boolean') next.direct = body.tailscale;

    const hasHostField = body?.directHost !== undefined || body?.lanHost !== undefined;
    const hasPortField = body?.directPort !== undefined || body?.lanPort !== undefined;
    if (hasHostField || hasPortField) {
      const rawHost = body?.directHost !== undefined ? body.directHost : body?.lanHost;
      const rawPort = body?.directPort !== undefined ? body.directPort : body?.lanPort;
      const hostInput = hasHostField ? rawHost : next.directHost;
      const portInput = hasPortField ? rawPort : hasHostField ? undefined : next.directPort;
      const parsed = parseEndpointOverride(hostInput, portInput);
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      next.directHost = parsed.host;
      next.directPort = parsed.port;
    }
    if (body?.port !== undefined) {
      const port = Number(body.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, reason: 'the port must be a number from 1024 to 65535' };
      next.port = port;
    }
    const portChanged = next.port !== config.port;
    const localChanged = next.local !== config.local || portChanged;
    const directChanged = next.direct !== config.direct || portChanged;
    const endpointChanged = next.directHost !== config.directHost || next.directPort !== config.directPort;
    Object.assign(config, next);
    save();
    if (!config.direct || portChanged || endpointChanged) pairing = null;
    if (running) {
      if (localChanged) {
        await stopLocal();
        await startLocal();
      }
      if (directChanged) {
        await stopTailnet();
        await syncTailnet();
      }
      if (directChanged || endpointChanged) {
        if (!config.direct || portChanged) await stopLan();
        await syncLan();
      }
    }
    return view();
  }

  /**
   * `mobile/pair { via?, host?, port? }`: a one-time pairing code (valid for 5 minutes) and QR link.
   *
   * When `via` is omitted, picks the transport matching the target address automatically:
   * - If a custom/selected `host` matches a detected Tailscale address, pairs over Tailscale (HTTP inside
   *   Tailscale's tunnel, keeping backward compatibility with existing apps).
   * - If a custom/selected `host` is any other IP or hostname (LAN IP, subnet-routed address, DNS name),
   *   pairs over LAN HTTPS with the pinned TLS certificate (`fp=`).
   * - When no host override is set, prefers Tailscale when present (unless a custom port override points
   *   at a LAN forward), otherwise falls back automatically to LAN HTTPS without requiring local Tailscale.
   */
  function pair(body = {}) {
    if (!config.direct) return { ok: false, reason: 'direct connection is switched off' };
    let via = typeof body?.via === 'string' ? body.via.trim() : '';
    if (via && via !== 'tailscale' && via !== 'lan') return { ok: false, reason: 'invalid pairing mode' };

    const hasOverride = body?.host !== undefined || body?.port !== undefined;
    let host = config.directHost;
    let pairPort = config.directPort ?? config.port;
    if (hasOverride) {
      const parsed = parseEndpointOverride(body?.host ?? config.directHost, body?.port);
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      host = parsed.host;
      pairPort = parsed.port ?? (body?.host !== undefined ? config.port : config.directPort ?? config.port);
    }

    const matchedTailnet = host ? tailnet.find((t) => t.address.toLowerCase() === host.toLowerCase()) : null;
    if (!via) {
      if (host) {
        via = matchedTailnet ? 'tailscale' : 'lan';
      } else if (pairPort !== config.port && lan.length > 0 && tls) {
        via = 'lan';
      } else if (tailnet.length > 0) {
        via = 'tailscale';
      } else if (lan.length > 0 && tls) {
        via = 'lan';
      } else {
        return { ok: false, reason: lanError || tailnetError || 'no direct address' };
      }
    }

    if (via === 'lan') {
      if (!lan.length || !tls) return { ok: false, reason: lanError || 'no LAN address' };
      const detected = lan.find((t) => !t.address.includes(':'))?.address ?? lan[0]?.address;
      const address = host || detected;
      if (!address) return { ok: false, reason: lanError || 'no LAN address' };
      const customHost = host && !lan.some((t) => t.address.toLowerCase() === host.toLowerCase()) ? host : '';
      pairing = { code: b64u(randomBytes(16)), expiresAt: now() + PAIR_TTL_MS, via: 'lan', host: customHost };
      const q = new URLSearchParams({ h: address, p: String(pairPort), c: pairing.code, fp: tls.fingerprint, n: nameOf() });
      const link = `dshbots://pair?${q.toString()}`;
      return { ok: true, via: 'lan', link, expiresAt: pairing.expiresAt, address, port: pairPort, fingerprint: tls.fingerprint, ...(qr ? { svg: qr(link) } : {}) };
    }

    const address = matchedTailnet?.address ?? tailnet.find((t) => !t.address.includes(':'))?.address ?? tailnet[0]?.address;
    if (!address) return { ok: false, reason: tailnetError || 'no Tailscale address' };
    pairing = { code: b64u(randomBytes(16)), expiresAt: now() + PAIR_TTL_MS, via: 'tailscale', host: '' };
    const q = new URLSearchParams({ h: address, p: String(pairPort), c: pairing.code, n: nameOf() });
    const link = `dshbots://pair?${q.toString()}`;
    return { ok: true, via: 'tailscale', link, expiresAt: pairing.expiresAt, address, port: pairPort, ...(qr ? { svg: qr(link) } : {}) };
  }

  /** `mobile/revoke { id }`: that phone's token stops working now. */
  function revoke(body) {
    const id = typeof body?.id === 'string' ? body.id : '';
    if (!config.devices.some((d) => d.id === id)) return { ok: false, reason: 'no such phone' };
    config.devices = config.devices.filter((d) => d.id !== id);
    save();
    return view();
  }

  return { registry, start, stop, rescan: rescanNow, view, configure, pair, revoke, claim, hello, get localPort() { return local?.port ?? 0; } };
}
