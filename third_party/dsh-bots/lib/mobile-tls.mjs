/**
 * Self-signed X.509 v3 TLS certificate for the LAN phone port (zero external dependencies).
 *
 * The certificate is generated once with an ECDSA P-256 key pair and kept in Bots' cache folder
 * (`mobile-key.pem` and `mobile-cert.pem`, mode 0600) so paired phones keep trusting the same
 * computer across Harness restarts. The phone pins the SHA-256 fingerprint (43-char base64url)
 * of the raw DER certificate learned out-of-band from the pairing QR code.
 */

import { X509Certificate, createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VALID_DAYS = 3650;
const RENEW_BEFORE_MS = 30 * 86_400_000;
const CLOCK_SKEW_MS = 86_400_000;

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

const derSeq = (...items) => derTag(0x30, Buffer.concat(items));
const derSet = (...items) => derTag(0x31, Buffer.concat(items));
const derOctet = (buf) => derTag(0x04, buf);
const derUtf8 = (text) => derTag(0x0c, Buffer.from(String(text), 'utf8'));
const derBool = (v) => derTag(0x01, Buffer.from([v ? 0xff : 0x00]));
const derBitString = (buf, unused = 0) => derTag(0x03, Buffer.concat([Buffer.from([unused]), buf]));
const derContext = (num, content, constructed = true) => derTag((constructed ? 0xa0 : 0x80) | num, content);

function derInt(input) {
  let buf = Buffer.isBuffer(input) ? input : Buffer.from([input]);
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  buf = buf.subarray(i);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return derTag(0x02, buf);
}

function derOid(oid) {
  const parts = oid.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let n = parts[i];
    const tmp = [n & 0x7f];
    while ((n >>>= 7) > 0) tmp.unshift((n & 0x7f) | 0x80);
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const y = d.getUTCFullYear();
  const rest = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  if (y >= 1950 && y <= 2049) return derTag(0x17, Buffer.from(`${pad(y % 100)}${rest}`, 'ascii'));
  return derTag(0x18, Buffer.from(`${pad(y, 4)}${rest}`, 'ascii'));
}

function toPem(label, der) {
  const b64 = der.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function derExtension(oid, valueDer, critical = false) {
  return derSeq(...(critical ? [derOid(oid), derBool(true), derOctet(valueDer)] : [derOid(oid), derOctet(valueDer)]));
}

/** SHA-256 of the certificate's raw DER bytes, base64url without padding (43 characters). */
export function fingerprintOfCert(cert) {
  const raw = Buffer.isBuffer(cert) ? cert : new X509Certificate(cert).raw;
  return createHash('sha256').update(raw).digest('base64url');
}

/** Generates a fresh ECDSA P-256 key pair and a self-signed X.509 v3 certificate. */
export function generateSelfSignedCert({ commonName = 'DSH Bots', now = Date.now, validDays = VALID_DAYS } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });

  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) || 0x01; // positive, non-zero high byte

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2), no parameters per RFC 5758
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2'));
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(commonName))));
  const ts = now();
  const validity = derSeq(derTime(ts - CLOCK_SKEW_MS), derTime(ts + validDays * 86_400_000));

  const extensions = derSeq(
    // BasicConstraints (2.5.29.19), critical, cA = FALSE (omitted per DER DEFAULT rule)
    derExtension('2.5.29.19', derSeq(), true),
    // KeyUsage (2.5.29.15), critical, digitalSignature (bit 0)
    derExtension('2.5.29.15', derBitString(Buffer.from([0x80]), 7), true),
    // ExtendedKeyUsage (2.5.29.37), id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
    derExtension('2.5.29.37', derSeq(derOid('1.3.6.1.5.5.7.3.1')), false),
    // SubjectAltName (2.5.29.17), dNSName: dsh-bots.local
    derExtension('2.5.29.17', derSeq(derContext(2, Buffer.from('dsh-bots.local', 'ascii'), false)), false),
  );

  const tbs = derSeq(
    derContext(0, derInt(2)), // version v3 (2)
    derInt(serial),
    sigAlg,
    name, // issuer
    validity,
    name, // subject
    spkiDer,
    derContext(3, extensions),
  );

  const signature = sign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature, 0));
  const certPem = toPem('CERTIFICATE', certDer);
  return { keyPem, certPem, fingerprint: fingerprintOfCert(certDer) };
}

function writePrivateText(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * Loads the persisted TLS key and certificate from `dir`, or generates and stores a new pair if
 * missing, corrupt, mismatched, or close to expiry.
 */
export function ensureTlsCert(dir, { now = Date.now, logger } = {}) {
  const keyPath = join(dir, 'mobile-key.pem');
  const certPath = join(dir, 'mobile-cert.pem');
  try {
    const keyPem = readFileSync(keyPath, 'utf8');
    const certPem = readFileSync(certPath, 'utf8');
    const cert = new X509Certificate(certPem);
    const key = createPrivateKey(keyPem);
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    const ts = now();
    if (cert.checkPrivateKey(key) && Number.isFinite(validFrom) && Number.isFinite(validTo) && validFrom <= ts + CLOCK_SKEW_MS && validTo > ts + RENEW_BEFORE_MS) {
      return { keyPem, certPem, fingerprint: fingerprintOfCert(cert.raw) };
    }
  } catch {
    // Missing or unreadable: generate fresh below.
  }
  const fresh = generateSelfSignedCert({ now });
  writePrivateText(keyPath, fresh.keyPem);
  writePrivateText(certPath, fresh.certPem);
  logger?.info?.(`bots: generated TLS certificate for LAN phone port (${fresh.fingerprint.slice(0, 12)}…)`);
  return fresh;
}
