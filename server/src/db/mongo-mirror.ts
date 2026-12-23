import { MongoClient, type Document } from 'mongodb';
import type { Database } from './client';

/**
 * A read-only copy of every table in a local MongoDB, so the books can be browsed in MongoDB Compass.
 * PGlite stays the app's database: nothing reads from MongoDB, and a MongoDB outage never stops the app.
 * Each table becomes a collection of the same name, replaced as a whole on every sync (built in a
 * temporary collection, then renamed over the old one, so Compass never sees a half-written table).
 */

/**
 * Secrets never leave the app's own database: login sessions are not copied, password hashes are dropped from users,
 * two-step sign-in keys and backup codes stay out too, and the reminder settings lose their config (it holds the email
 * password and the WhatsApp/SMS tokens).
 */
const SKIP_TABLES = new Set(['user_sessions', 'user_backup_codes', 'login_challenges']);
const DROP_COLUMNS: Record<string, string[]> = { users: ['password_hash', 'totp_secret', 'totp_pending'], notification_settings: ['config'] };
/** MongoDB documents are limited to 16 MB; larger stored files are left out (their size is kept). */
const MAX_BYTES = 8 * 1024 * 1024;
/** Background jobs (backups, digests, AI reading) also write, so sync now and then even without requests. */
const PERIODIC_MS = 5 * 60 * 1000;
const DEBOUNCE_MS = 2000;

export interface MongoMirror {
  /** Ask for a sync soon (debounced). */
  schedule(): void;
  close(): Promise<void>;
}

export function startMongoMirror(db: Database, url: string, dbName: string): MongoMirror {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 3000 });
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let failing = false;

  const toDoc = (table: string, row: Record<string, unknown>): Document => {
    const doc: Document = {};
    for (const [k, v] of Object.entries(row)) {
      if (DROP_COLUMNS[table]?.includes(k)) continue;
      if (v instanceof Uint8Array && v.byteLength > MAX_BYTES) {
        doc[k] = null;
        doc[`${k}_omitted_bytes`] = v.byteLength;
        continue;
      }
      doc[k] = v;
    }
    if (typeof row.id === 'string' || typeof row.id === 'number' || typeof row.id === 'bigint') doc._id = row.id;
    return doc;
  };

  const syncOnce = async () => {
    // Reach MongoDB first: reading every table holds up the app's own queries, so it is not done for nothing.
    await client.connect();
    const mdb = client.db(dbName);
    await mdb.command({ ping: 1 });
    // One transaction = one consistent snapshot across all tables.
    const snapshot = await db.transaction(async (tx) => {
      const tables = await tx.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);
      const out: { table: string; rows: Record<string, unknown>[] }[] = [];
      for (const { table_name: table } of tables.rows) {
        if (SKIP_TABLES.has(table)) continue;
        const r = await tx.query<Record<string, unknown>>(`SELECT * FROM "${table.replace(/"/g, '""')}"`);
        out.push({ table, rows: r.rows });
      }
      return out;
    });

    for (const { table, rows } of snapshot) {
      const tmp = `${table}__sync`;
      await mdb.collection(tmp).drop().catch(() => {});
      await mdb.createCollection(tmp);
      if (rows.length) await mdb.collection(tmp).insertMany(rows.map((r) => toDoc(table, r)), { ordered: false });
      await mdb.collection(tmp).rename(table, { dropTarget: true });
    }
    await mdb.collection('_mirror_info').updateOne(
      { _id: 'status' as unknown as never },
      { $set: { lastSyncAt: new Date(), tables: snapshot.length, source: 'Kannaku AI (PGlite)' } },
      { upsert: true });
  };

  const run = async (): Promise<void> => {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try {
          await syncOnce();
          if (failing) console.log('MongoDB mirror: back in sync.');
          failing = false;
        } catch (e) {
          if (!failing) console.warn(`MongoDB mirror: sync failed (${(e as Error).message}). The app keeps working; will retry.`);
          failing = true;
        }
      } while (again);
    })().finally(() => { running = null; });
    return running;
  };

  const schedule = () => {
    // While MongoDB is unreachable only the periodic sync retries, so every save does not wait on it.
    if (failing) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void run(); }, DEBOUNCE_MS);
  };

  const periodic = setInterval(() => void run(), PERIODIC_MS);
  periodic.unref();
  void run().then(() => { if (!failing) console.log(`MongoDB mirror: copied the books to ${url.replace(/\/\/[^@]*@/, '//')}/${dbName}`); });

  return {
    schedule,
    async close() {
      clearInterval(periodic);
      if (timer) clearTimeout(timer);
      await running;
      await client.close();
    },
  };
}
