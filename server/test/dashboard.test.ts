import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { openDb, one } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { cashBalance, dashboard } from '../src/reports/dashboard';
import { createBox, recordExpense } from '../src/pettycash/service';
import { todayIST } from '../src/lib/dates';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
const user = config.localUserId;
const today = todayIST();

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
}, 60_000);

describe('Home dashboard: cash in hand and petty cash', () => {
  it('shows petty cash apart from the main cash, and the two still add up to all cash', async () => {
    const before = await dashboard(db, companyId);
    expect(before.pettyCash).toEqual({ totalMinor: 0n, boxes: 0, low: 0 });

    const bank = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'HDFC Bank'`, [companyId])).id;
    const box = await createBox(db, companyId, { name: 'Office Petty Cash', floatAmount: '10000', voucherLimit: '5000', fundFromLedgerId: bank, date: today }, user);
    const office = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Electricity'`, [companyId])).id;
    // Two payments within the ₹5,000 limit per payment: ₹8,000 out of the ₹10,000 float.
    await recordExpense(db, companyId, box.id, { date: today, expenseLedgerId: office, amount: '4000' }, { idempotencyKey: 'dash-1', userId: user });
    await recordExpense(db, companyId, box.id, { date: today, expenseLedgerId: office, amount: '4000' }, { idempotencyKey: 'dash-2', userId: user });

    const d = await dashboard(db, companyId);
    expect(d.pettyCash).toEqual({ totalMinor: 200000n, boxes: 1, low: 1 });   // ₹2,000 left of ₹10,000: under a quarter
    expect(d.cashMinor).toBe(before.cashMinor);                                // the main cash did not move
    expect(d.cashMinor + d.pettyCash.totalMinor).toBe(await cashBalance(db, companyId, today));
  });
});

describe('graceful stop for restarts', () => {
  it('stops only with the one-time key, and needs no login', async () => {
    const { buildApp } = await import('../src/app');
    let stopped = 0;
    const app = await buildApp(db, { shutdown: { key: 'k'.repeat(48), run: () => { stopped++; } } });
    const post = (key?: string) => app.inject({ method: 'POST', url: '/api/v1/internal/shutdown', headers: key ? { 'x-kannaku-shutdown': key } : {} });
    expect((await post()).statusCode).toBe(403);
    expect((await post('k'.repeat(47) + 'x')).statusCode).toBe(403);
    expect(stopped).toBe(0);
    expect((await post('k'.repeat(48))).statusCode).toBe(202);
    await new Promise((r) => setImmediate(r));
    expect(stopped).toBe(1);
    // A server started without a key (tests, Vercel) never stops this way.
    const plain = await buildApp(db);
    expect((await plain.inject({ method: 'POST', url: '/api/v1/internal/shutdown', headers: { 'x-kannaku-shutdown': '' } })).statusCode).toBe(403);
  }, 60_000);   // builds the whole app twice: slow when the full suite runs alongside
});
