import crypto from 'node:crypto';

/** Time-based one-time codes (RFC 6238: HMAC-SHA1, 6 digits, 30 seconds), the kind every authenticator app makes. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const STEP_SECONDS = 30;

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = ((value << 8) | b) & 0x1fff; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const ch of s.toUpperCase().replace(/[\s=-]/g, '')) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('Not a base32 key');
    value = ((value << 5) | i) & 0x1fff; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** The code for one 30-second step. */
export function totp(key: Buffer, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS);

/**
 * The step a code belongs to, or null. Accepts the current 30 seconds and one either side (a phone's clock may be a
 * little off), and never a step at or before the last one used, so a code that was seen cannot be used again.
 */
export function matchStep(secret: string, code: string, lastStep: number | null, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const key = base32Decode(secret);
  const s = currentStep(now);
  for (const step of [s, s - 1, s + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    if (crypto.timingSafeEqual(Buffer.from(totp(key, step)), Buffer.from(code))) return step;
  }
  return null;
}

/** A new 160-bit key, as the base32 text the apps take. */
export const newSecret = () => base32Encode(crypto.randomBytes(20));

/** What the QR code holds: apps read the account name, key and issuer from it. */
export function otpauthUri(email: string, secret: string): string {
  return `otpauth://totp/${encodeURIComponent(`Kannaku AI:${email}`)}?secret=${secret}&issuer=${encodeURIComponent('Kannaku AI')}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
}
