import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PGlite } from '@electric-sql/pglite';
import { openDb } from '../src/db/client';
import { buildApp } from '../src/app';
import { base32Decode, base32Encode, currentStep, matchStep, otpauthUri, totp } from '../src/auth/totp';
import { clearTwoStep, resetCodeLocks } from '../src/auth/two-step';
import { alignmentPositions, codewords, formatBits, qrMatrix, rsDivisor, rsRemainder, versionBits } from '../../web/src/qr';

describe('authenticator codes (RFC 6238)', () => {
  // The RFC's SHA-1 test key and times; its 8-digit answers end in these 6 digits.
  const key = Buffer.from('12345678901234567890');
  it('matches the published test values', () => {
    expect(totp(key, Math.floor(59 / 30))).toBe('287082');
    expect(totp(key, Math.floor(1111111109 / 30))).toBe('081804');
    expect(totp(key, Math.floor(1234567890 / 30))).toBe('005924');
    expect(totp(key, Math.floor(2000000000 / 30))).toBe('279037');
  });
  it('reads and writes the base32 keys apps use', () => {
    expect(base32Encode(key)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').equals(key)).toBe(true);
  });
  it('accepts the code a step either side, but never one at or before the last used', () => {
    const secret = base32Encode(key), now = 1_800_000_015_000, s = currentStep(now);
    expect(matchStep(secret, totp(key, s), null, now)).toBe(s);
    expect(matchStep(secret, totp(key, s - 1), null, now)).toBe(s - 1);
    expect(matchStep(secret, totp(key, s + 1), null, now)).toBe(s + 1);
    expect(matchStep(secret, totp(key, s - 2), null, now)).toBeNull();
    expect(matchStep(secret, totp(key, s), s, now)).toBeNull();
    expect(matchStep(secret, 'abcdef', null, now)).toBeNull();
  });
  it('builds the link the QR code holds', () => {
    expect(otpauthUri('a@b.in', 'ABC')).toBe('otpauth://totp/Kannaku%20AI%3Aa%40b.in?secret=ABC&issuer=Kannaku%20AI&algorithm=SHA1&digits=6&period=30');
  });
});

describe('QR code maker', () => {
  it('computes the standard format and version information', () => {
    // From the QR standard's tables: level + mask 0, and version 7.
    expect(formatBits(0, 0).toString(2).padStart(15, '0')).toBe('101010000010010'); // M
    expect(formatBits(0, 1).toString(2).padStart(15, '0')).toBe('111011111000100'); // L
    expect(formatBits(0, 3).toString(2).padStart(15, '0')).toBe('011010101011111'); // Q
    expect(formatBits(0, 2).toString(2).padStart(15, '0')).toBe('001011010001001'); // H
    expect(versionBits(7).toString(2).padStart(18, '0')).toBe('000111110010010100');
    expect(alignmentPositions(7)).toEqual([6, 22, 38]);
    expect(alignmentPositions(10)).toEqual([6, 28, 50]);
  });
  it('computes Reed-Solomon error correction like the worked example', () => {
    // "HELLO WORLD" at 1-M, the well-known worked example.
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(rsRemainder(data, rsDivisor(10))).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  /** Reads a matrix back the way a scanner does, and returns the text it holds. */
  function read(m: boolean[][]): string {
    const size = m.length, ver = (size - 17) / 4;
    // Format bits (first copy) must match the second copy and carry level M.
    let f1 = 0, f2 = 0;
    const at = (x: number, y: number) => (m[y][x] ? 1 : 0);
    const first = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
    first.forEach(([x, y], i) => { f1 |= at(x, y) << i; });
    for (let i = 0; i < 8; i++) f2 |= at(size - 1 - i, 8) << i;
    for (let i = 8; i < 15; i++) f2 |= at(8, size - 15 + i) << i;
    expect(f1).toBe(f2);
    const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((k) => formatBits(k, 0) === f1);
    expect(mask).toBeDefined();
    // Which modules are fixed patterns.
    const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    const box = (x0: number, y0: number, w: number, h: number) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) fixed[y][x] = true; };
    box(0, 0, 9, 9); box(size - 8, 0, 8, 9); box(0, size - 8, 9, 8);
    for (let i = 0; i < size; i++) { fixed[6][i] = true; fixed[i][6] = true; }
    const al = alignmentPositions(ver), last = al.length - 1;
    al.forEach((ay, i) => al.forEach((ax, j) => { if (!((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0))) box(ax - 2, ay - 2, 5, 5); }));
    if (ver >= 7) { box(size - 11, 0, 3, 6); box(0, size - 11, 6, 3); }
    const masks = [(x: number, y: number) => (x + y) % 2 === 0, (_: number, y: number) => y % 2 === 0, (x: number) => x % 3 === 0,
      (x: number, y: number) => (x + y) % 3 === 0, (x: number, y: number) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
      (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0, (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
      (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0];
    const bits: number[] = [];
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let v = 0; v < size; v++) for (let j = 0; j < 2; j++) {
        const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
        if (!fixed[y][x]) bits.push((m[y][x] !== masks[mask!](x, y)) ? 1 : 0);
      }
    }
    const bytes: number[] = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8).join(''), 2));
    // Undo the interleaving; each block's data + error correction must divide evenly (zero remainder).
    const eccPer = { 1: 10, 2: 16, 3: 26, 4: 18, 5: 24, 6: 16, 7: 18, 8: 22, 9: 22, 10: 26 }[ver]!;
    const blocks = { 1: 1, 2: 1, 3: 1, 4: 2, 5: 2, 6: 4, 7: 4, 8: 4, 9: 5, 10: 5 }[ver]!;
    const total = bytes.length, shortLen = Math.floor(total / blocks), shortBlocks = blocks - (total % blocks);
    const parts: number[][] = Array.from({ length: blocks }, () => []);
    let k = 0;
    for (let i = 0; i < shortLen + 1; i++) for (let j = 0; j < blocks; j++) {
      // Short blocks are one byte shorter: they have no byte in the last data column.
      if (i === shortLen - eccPer && j < shortBlocks) continue;
      parts[j].push(bytes[k++]);
    }
    const gen = rsDivisor(eccPer);
    for (const p of parts) expect(rsRemainder(p.slice(0, p.length - eccPer).concat(p.slice(-eccPer)), [...gen]).length).toBe(eccPer);
    for (const p of parts) expect(rsRemainder(p.slice(0, p.length - eccPer), gen)).toEqual(p.slice(-eccPer));
    const data = parts.flatMap((p) => p.slice(0, p.length - eccPer));
    const stream = data.map((b) => b.toString(2).padStart(8, '0')).join('');
    expect(stream.slice(0, 4)).toBe('0100');
    const lenBits = ver <= 9 ? 8 : 16, len = parseInt(stream.slice(4, 4 + lenBits), 2);
    const out: number[] = [];
    for (let i = 0; i < len; i++) out.push(parseInt(stream.slice(4 + lenBits + i * 8, 12 + lenBits + i * 8), 2));
    return new TextDecoder().decode(new Uint8Array(out));
  }

  it('makes codes a scanner reads back exactly, small and setup-link sized', () => {
    for (const text of ['HELLO', 'https://books.example-site.test/', otpauthUri('accounts.team@company.example', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP')]) {
      const m = qrMatrix(text);
      expect(read(m)).toBe(text);
    }
    expect(codewords([72, 105], 1)).toHaveLength(26);
  });
});

// ---------- the sign-in flow ----------
let db: PGlite;
let app: FastifyInstance;
const me = { name: 'Two Step', email: 'two.step@example.test', password: 'two-step-pass-1', company: { name: 'TS Traders', gstin: null, stateCode: '33', booksFrom: '2026-04-01' } };
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie'] ?? '').split(';')[0];
const post = (url: string, payload: unknown, cookie?: string) => app.inject({ method: 'POST', url, payload: payload as object, headers: cookie ? { cookie } : {} });
const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const T0 = 1_800_000_010_000; // 10 s into a 30-second step

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  db = await openDb();
  app = await buildApp(db);
}, 60_000);
afterAll(() => { vi.useRealTimers(); });

describe('two-step sign-in', () => {
  let cookie = '', secret = '', backup: string[] = [];
  const code = (stepOffset = 0) => totp(base32Decode(secret), currentStep() + stepOffset);

  it('is off for a new account, and the password alone signs in', async () => {
    const s = await post('/api/v1/auth/signup', me);
    expect(s.statusCode).toBe(200);
    cookie = cookieOf(s);
    expect((await get('/api/v1/account/two-step', cookie)).json()).toEqual({ enabled: false, enabledAt: null, backupCodesLeft: 0 });
  });

  it('turns on only with the password and a correct first code, then gives ten backup codes', async () => {
    expect((await post('/api/v1/account/two-step/setup', { password: 'wrong-password' }, cookie)).statusCode).toBe(403);
    const other = cookieOf(await post('/api/v1/auth/login', { email: me.email, password: me.password }));
    const setup = await post('/api/v1/account/two-step/setup', { password: me.password }, cookie);
    expect(setup.statusCode).toBe(200);
    secret = setup.json().secret;
    expect(setup.json().uri).toContain(`secret=${secret}`);
    expect((await post('/api/v1/account/two-step/confirm', { code: '000000' === code() ? '111111' : '000000' }, cookie)).statusCode).toBe(422);
    const ok = await post('/api/v1/account/two-step/confirm', { code: code() }, cookie);
    expect(ok.statusCode).toBe(200);
    backup = ok.json().backupCodes;
    expect(backup).toHaveLength(10);
    expect(new Set(backup).size).toBe(10);
    expect(ok.json().signedOut).toBe(1);                                     // the other browser must sign in again
    expect((await get('/api/v1/auth/me', other)).statusCode).toBe(401);
    expect((await get('/api/v1/auth/me', cookie)).statusCode).toBe(200);     // this one stays in
    expect((await get('/api/v1/account/two-step', cookie)).json()).toMatchObject({ enabled: true, backupCodesLeft: 10 });
  });

  it('after the password asks for the code, with no session until it is right; a code works once', async () => {
    resetCodeLocks();
    const step1 = await post('/api/v1/auth/login', { email: me.email, password: me.password });
    expect(step1.json()).toMatchObject({ twoStep: true });
    expect(step1.headers['set-cookie']).toBeUndefined();
    const ticket = step1.json().ticket as string;
    // The code used to turn it on (this 30-second step) cannot be used again.
    expect((await post('/api/v1/auth/login/code', { ticket, code: code() })).json().code).toBe('BAD_CODE');
    const ok = await post('/api/v1/auth/login/code', { ticket, code: code(1) });     // the next step's code (clock drift)
    expect(ok.statusCode).toBe(200);
    expect(cookieOf(ok)).toMatch(/^kannaku_session=/);
    expect(ok.json()).toMatchObject({ user: { email: me.email }, usedBackup: false });
    // The ticket is spent.
    expect((await post('/api/v1/auth/login/code', { ticket, code: code(1) })).json().code).toBe('SIGN_IN_EXPIRED');
  });

  it('takes a backup code once, in any case and with or without the dash', async () => {
    const t1 = (await post('/api/v1/auth/login', { email: me.email, password: me.password })).json().ticket;
    const r = await post('/api/v1/auth/login/code', { ticket: t1, code: ` ${backup[0].toUpperCase().replace('-', '')} ` });
    expect(r.json()).toMatchObject({ usedBackup: true, backupCodesLeft: 9 });
    const t2 = (await post('/api/v1/auth/login', { email: me.email, password: me.password })).json().ticket;
    expect((await post('/api/v1/auth/login/code', { ticket: t2, code: backup[0] })).json().code).toBe('BAD_CODE');
  });

  it('ends a sign-in after five wrong codes and locks the account to codes for 15 minutes, password or not', async () => {
    resetCodeLocks();
    const t = (await post('/api/v1/auth/login', { email: me.email, password: me.password })).json().ticket;
    for (let i = 0; i < 4; i++) expect((await post('/api/v1/auth/login/code', { ticket: t, code: '12345x' })).json().code).toBe('BAD_CODE');
    expect((await post('/api/v1/auth/login/code', { ticket: t, code: '12345x' })).json().code).toBe('SIGN_IN_EXPIRED');
    // A correct password does not reset the count: a new sign-in is refused until the lock ends.
    expect((await post('/api/v1/auth/login', { email: me.email, password: me.password })).statusCode).toBe(429);
    vi.setSystemTime(T0 + 16 * 60_000);
    const t2 = (await post('/api/v1/auth/login', { email: me.email, password: me.password })).json().ticket;
    expect((await post('/api/v1/auth/login/code', { ticket: t2, code: code() })).statusCode).toBe(200);
  });

  it('does not let an expired or made-up ticket through', async () => {
    expect((await post('/api/v1/auth/login/code', { ticket: 'made-up', code: code() })).json().code).toBe('SIGN_IN_EXPIRED');
    expect((await post('/api/v1/auth/login/code', {})).statusCode).toBe(401);
  });

  it('new backup codes need the password, and the old ones stop working', async () => {
    expect((await post('/api/v1/account/two-step/backup-codes', { password: 'nope-nope-nope' }, cookie)).statusCode).toBe(403);
    const r = await post('/api/v1/account/two-step/backup-codes', { password: me.password }, cookie);
    const fresh: string[] = r.json().backupCodes;
    expect(fresh).toHaveLength(10);
    const t = (await post('/api/v1/auth/login', { email: me.email, password: me.password })).json().ticket;
    expect((await post('/api/v1/auth/login/code', { ticket: t, code: backup[1] })).json().code).toBe('BAD_CODE');
    expect((await post('/api/v1/auth/login/code', { ticket: t, code: fresh[0] })).statusCode).toBe(200);
    backup = fresh.slice(1);
  });

  it('turns off only with the password and a code; then the password alone signs in again', async () => {
    resetCodeLocks();
    expect((await post('/api/v1/account/two-step/disable', { password: me.password, code: '999999' }, cookie)).statusCode).toBe(422);
    expect((await post('/api/v1/account/two-step/disable', { password: 'bad-password', code: backup[0] }, cookie)).statusCode).toBe(403);
    expect((await post('/api/v1/account/two-step/disable', { password: me.password, code: backup[0] }, cookie)).statusCode).toBe(200);
    const plain = await post('/api/v1/auth/login', { email: me.email, password: me.password });
    expect(plain.json().twoStep).toBeUndefined();
    expect(cookieOf(plain)).toMatch(/^kannaku_session=/);
  });

  it('the administrator reset clears it', async () => {
    const setup = await post('/api/v1/account/two-step/setup', { password: me.password }, cookie);
    secret = setup.json().secret;
    vi.setSystemTime(T0 + 40 * 60_000);
    expect((await post('/api/v1/account/two-step/confirm', { code: code() }, cookie)).statusCode).toBe(200);
    const id = (await get('/api/v1/auth/me', cookie)).json().user.id;
    await clearTwoStep(db, id);
    expect((await get('/api/v1/account/two-step', cookie)).json().enabled).toBe(false);
    expect((await post('/api/v1/auth/login', { email: me.email, password: me.password })).json().twoStep).toBeUndefined();
  });
});
