import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PGlite } from '@electric-sql/pglite';
import { makeGstin } from '../src/lib/gstin';
import { allowed } from '../src/auth/permissions';

// A private site: only the owner is on the list. Staff get in by invitation.
process.env.KANNAKU_ALLOWED_EMAILS = 'owner@example.test';

let db: PGlite;
let app: FastifyInstance;
let cid = '';
let ownerCookie = '';
const company = { name: 'Staffed Traders', gstin: makeGstin('33', 'AAPFS1234K'), booksFrom: '2026-04-01' };
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie'] ?? '').split(';')[0];
const req = (method: string, url: string, cookie: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url, headers: { cookie, 'idempotency-key': `t-${Math.random()}` }, payload: payload as object });

beforeAll(async () => {
  const client = await import('../src/db/client');
  const { buildApp } = await import('../src/app');
  db = await client.openDb();
  app = await buildApp(db);
  const s = await app.inject({ method: 'POST', url: '/api/v1/auth/signup', payload: { name: 'Owner', email: 'owner@example.test', password: 'owner-pass-1', company, demo: true } });
  ownerCookie = cookieOf(s);
  cid = (await req('GET', '/api/v1/companies', ownerCookie)).json().find((c: { name: string }) => c.name.includes('Sharma')).id;
}, 90_000);

describe('the permission table', () => {
  it('lets each role do only its part', () => {
    expect(allowed('ACCOUNTANT', 'DELETE', '/parties/x')).toBe(true);
    expect(allowed('ACCOUNTANT', 'GET', '/members')).toBe(false);
    expect(allowed('VIEWER', 'GET', '/reports/trial-balance')).toBe(true);
    expect(allowed('VIEWER', 'POST', '/export/xlsx')).toBe(true);
    expect(allowed('VIEWER', 'POST', '/vouchers')).toBe(false);
    expect(allowed('DATA_ENTRY', 'POST', '/vouchers')).toBe(true);
    expect(allowed('DATA_ENTRY', 'POST', '/vouchers/abc/delete')).toBe(false);
    expect(allowed('DATA_ENTRY', 'POST', '/vouchers/abc/alter')).toBe(false);
    expect(allowed('DATA_ENTRY', 'GET', '/reports/profit-loss')).toBe(false);
    expect(allowed('DATA_ENTRY', 'GET', '/dashboard')).toBe(false);
    expect(allowed('DATA_ENTRY', 'PATCH', '')).toBe(false);          // company settings
    expect(allowed('DATA_ENTRY', 'GET', '/parties')).toBe(true);
  });
});

describe('staff logins', () => {
  let deCookie = '', viewerCookie = '';
  it('a stranger cannot sign up on the private site, an invited email can, without a business of their own', async () => {
    const stranger = await app.inject({ method: 'POST', url: '/api/v1/auth/signup', payload: { name: 'X', email: 'clerk@example.test', password: 'clerk-pass-1' } });
    expect(stranger.statusCode).toBe(403);
    const inv = await req('POST', `/api/v1/companies/${cid}/members`, ownerCookie, { email: 'Clerk@Example.test', role: 'DATA_ENTRY' });
    expect(inv.json()).toMatchObject({ added: false, email: 'clerk@example.test', role: 'DATA_ENTRY' });
    const s = await app.inject({ method: 'POST', url: '/api/v1/auth/signup', payload: { name: 'Clerk', email: 'clerk@example.test', password: 'clerk-pass-1' } });
    expect(s.statusCode).toBe(200);
    expect(s.json().companyId).toBe(cid);
    deCookie = cookieOf(s);
    expect((await req('GET', '/api/v1/companies', deCookie)).json().map((c: { role: string }) => c.role)).toEqual(['DATA_ENTRY']);
  });

  it('data entry can post, but not see reports, delete, edit or change settings; balances are hidden', async () => {
    const ledgers = (await req('GET', `/api/v1/companies/${cid}/ledgers`, deCookie)).json();
    expect(ledgers.every((l: { balanceMinor: unknown }) => l.balanceMinor === null)).toBe(true);
    const id = (n: string) => ledgers.find((l: { name: string }) => l.name === n).id;
    const post = await req('POST', `/api/v1/companies/${cid}/vouchers`, deCookie, { voucherType: 'PAYMENT', date: '2026-11-20', entries: [{ ledgerId: id('Rent'), side: 'DR', amount: '100' }, { ledgerId: id('Cash'), side: 'CR', amount: '100' }] });
    expect(post.statusCode, post.body).toBe(200);
    const vid = post.json().id;
    expect((await req('POST', `/api/v1/companies/${cid}/vouchers/${vid}/delete`, deCookie, {})).statusCode).toBe(403);
    expect((await req('GET', `/api/v1/companies/${cid}/reports/trial-balance`, deCookie)).statusCode).toBe(403);
    expect((await req('GET', `/api/v1/companies/${cid}/dashboard`, deCookie)).statusCode).toBe(403);
    expect((await req('PATCH', `/api/v1/companies/${cid}`, deCookie, { name: 'Hacked' })).statusCode).toBe(403);
    expect((await req('GET', `/api/v1/companies/${cid}/members`, deCookie)).statusCode).toBe(403);
    const r = await req('GET', `/api/v1/companies/${cid}/reports/trial-balance`, deCookie);
    expect(r.json().message).toMatch(/Data entry/);
  });

  it('a viewer can read reports and export, but change nothing', async () => {
    await req('POST', `/api/v1/companies/${cid}/members`, ownerCookie, { email: 'auditor@example.test', role: 'VIEWER' });
    viewerCookie = cookieOf(await app.inject({ method: 'POST', url: '/api/v1/auth/signup', payload: { name: 'Auditor', email: 'auditor@example.test', password: 'audit-pass-1' } }));
    expect((await req('GET', `/api/v1/companies/${cid}/reports/trial-balance`, viewerCookie)).statusCode).toBe(200);
    expect((await req('POST', `/api/v1/companies/${cid}/export/xlsx`, viewerCookie, { title: 'TB', tables: [{ head: [], body: [['a', '1']], foot: [] }] })).statusCode).toBe(200);
    expect((await req('POST', `/api/v1/companies/${cid}/parties`, viewerCookie, { name: 'New', kind: 'CUSTOMER' })).statusCode).toBe(403);
  });

  it('the owner changes roles and removes people; a removed invitee loses access at once', async () => {
    const list = (await req('GET', `/api/v1/companies/${cid}/members`, ownerCookie)).json();
    const clerk = list.members.find((m: { email: string }) => m.email === 'clerk@example.test');
    expect((await req('PATCH', `/api/v1/companies/${cid}/members/${clerk.userId}`, ownerCookie, { role: 'ACCOUNTANT' })).statusCode).toBe(200);
    expect((await req('GET', `/api/v1/companies/${cid}/reports/trial-balance`, deCookie)).statusCode).toBe(200);
    const me = list.members.find((m: { you: boolean }) => m.you);
    expect((await req('DELETE', `/api/v1/companies/${cid}/members/${me.userId}`, ownerCookie)).statusCode).toBe(422);   // not yourself
    expect((await req('DELETE', `/api/v1/companies/${cid}/members/${clerk.userId}`, ownerCookie)).statusCode).toBe(200);
    expect((await req('GET', '/api/v1/auth/me', deCookie)).statusCode).toBe(401);                                     // off the private site
    const again = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'clerk@example.test', password: 'clerk-pass-1' } });
    expect(again.statusCode).toBe(403);
  });
});
