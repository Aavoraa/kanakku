import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { makeGstin } from '../src/lib/gstin';

// A private site on Vercel: only the listed emails may sign up, the first is the administrator, and uploaded files
// are kept in the database (Vercel's disk is emptied between requests). The config is read when first imported.
process.env.VERCEL = '1';
process.env.KANNAKU_ALLOWED_EMAILS = 'owner@example.test, Staff@Example.test';

let db: PGlite;
let auth: typeof import('../src/auth/auth');
let docs: typeof import('../src/ai/documents');
let config: typeof import('../src/config')['config'];

const company = { name: 'Private Traders', gstin: makeGstin('33', 'AAPFP1234K'), booksFrom: '2026-04-01' };
const person = (email: string) => ({ name: 'Someone', email, password: 'kanakku-2026', company });

beforeAll(async () => {
  ({ config } = await import('../src/config'));
  const client = await import('../src/db/client');
  auth = await import('../src/auth/auth');
  docs = await import('../src/ai/documents');
  db = await client.openDb();
}, 60_000);

describe('private site', () => {
  it('is a private installation, not the public demo', () => {
    expect(config.hosted).toBe(true);
    expect(config.demo).toBe(false);
    expect(config.demoLogin).toBeNull();
    expect(config.allowedEmails).toEqual(['owner@example.test', 'staff@example.test']);
  });

  it('lets only the listed emails sign up or log in, and makes the first one the administrator', async () => {
    await expect(auth.signup(db, person('stranger@example.test'))).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
    // The staff member signs up first; the administrator is still the first listed email.
    const staff = await auth.signup(db, person('staff@example.test'));
    const owner = await auth.signup(db, { ...person('OWNER@example.test'), company: { ...company, name: 'Owner Co' } });
    expect(await auth.isAdmin(db, staff.user.id)).toBe(false);
    expect(await auth.isAdmin(db, owner.user.id)).toBe(true);
    await expect(auth.login(db, 'stranger@example.test', 'kanakku-2026')).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
    expect((await auth.login(db, 'owner@example.test', 'kanakku-2026')).id).toBe(owner.user.id);
  });

  it('keeps uploaded files in the database and reads them back from there', async () => {
    // The owner's company from the test above.
    const companyId = (await db.query<{ id: string }>(`SELECT id FROM companies WHERE name = 'Owner Co'`)).rows[0].id;
    const user = (await db.query<{ id: string }>(`SELECT id FROM users WHERE email = 'owner@example.test'`)).rows[0].id;
    const data = Buffer.from('Date,Narration,Debit,Credit,Balance\n01-05-2026,Opening,,,1000\n');
    const doc = await docs.ingestDocument(db, companyId, { name: 'statement.csv', mime: 'text/csv', data }, user);
    const row = await db.query<{ storage_key: string }>(`SELECT storage_key FROM documents WHERE id = $1`, [doc.id]);
    const key = row.rows[0].storage_key;
    expect((await db.query(`SELECT 1 FROM document_files WHERE storage_key = $1`, [key])).rows).toHaveLength(1);
    expect((await docs.readDocumentFile(db, key)).equals(data)).toBe(true);
  });
});
