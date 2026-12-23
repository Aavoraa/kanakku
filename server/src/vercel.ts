import type { IncomingMessage, ServerResponse } from 'node:http';
import { openDb, type Database } from './db/client';
import { openPostgres, ownDatabase } from './db/postgres';
import { wipeIfDue } from './db/demo-wipe';
import { buildApp } from './app';
import { config } from './config';
import { createDemoLogin } from './auth/auth';
import { setKeepAlive } from './lib/background';
import { waitUntil } from '@vercel/functions';

/**
 * Entry point on Vercel (built by scripts/vercel-build.mjs): the public demo, or, with KANNAKU_ALLOWED_EMAILS set, a
 * private installation whose data is kept (database KANNAKU_DATABASE, default "kannaku") and is never wiped.
 * The demo (below): Vercel runs several copies of this at once,
 * so they share one Postgres server (DATABASE_URL, e.g. Neon from Vercel's Storage tab), using a database of their
 * own there that is emptied every night. Without one, each copy keeps its own in-memory database and a login only works on the copy that made it.
 * Backups, reminder digests and document processing are left out: nothing stays running between requests.
 */
const url = config.demoDatabase?.url;
// The demo's own database on that server: it is emptied every night, so nothing else may live in it.
// KANNAKU_DEMO_DATABASE only serves local checks, whose stand-in server has a single database.
const DEMO_DATABASE = process.env.KANNAKU_DEMO_DATABASE || 'kannaku_demo';
const DATABASE = config.hosted ? process.env.KANNAKU_DATABASE || 'kannaku' : DEMO_DATABASE;
// Work started by a request (reading an uploaded bill) may outlive its response; Vercel keeps the function for it.
setKeepAlive((p) => waitUntil(p));

async function start() {
  let db: Database | null = null;
  try {
    if (url) {
      console.log(`Using the Postgres server in ${config.demoDatabase!.variable}, database ${DATABASE}.`);
      if (config.hosted && DATABASE === DEMO_DATABASE) throw new Error(`The private site cannot use ${DEMO_DATABASE}: it is emptied every night`);
      db = await openPostgres(await ownDatabase(url, DATABASE));
      if (config.demo) await wipeIfDue(db, DEMO_DATABASE);
    } else if (config.hosted) {
      // An in-memory database would lose the books on the next cold start.
      throw new Error('The private site needs a Postgres database: connect Neon in the Vercel project (Storage) and redeploy');
    } else {
      console.warn('No DATABASE_URL: using an in-memory database, so logins break when Vercel runs more than one copy. '
        + 'Connect a Neon database in the Vercel project (Storage) and redeploy.');
      db = await openDb();
    }
    if (config.demoLogin) await createDemoLogin(db, config.demoLogin);
    const app = await buildApp(db);
    await app.ready();
    return { app, db };
  } catch (e) {
    await db?.close().catch(() => {});
    throw e;
  }
}

let ready = start();
ready.catch(() => {}); // reported by the handler; an unhandled rejection would crash the function

/** A startup error for the visitor, without the database's address, user or password. */
function startError(e: unknown): string {
  const err = e as { message?: string; code?: string };
  let message = `${err.message ?? String(e)}${err.code ? ` (${err.code})` : ''}`;
  if (url) {
    try {
      const u = new URL(url);
      for (const secret of [url, u.password, u.username, u.host, u.hostname]) if (secret) message = message.split(secret).join('…');
    } catch { /* not a URL: nothing to hide */ }
  }
  return message.slice(0, 400);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  let started: Awaited<typeof ready>;
  try {
    started = await ready;
  } catch (e) {
    console.error('The demo could not start:', e);
    ready = start(); // try again on the next request
    ready.catch(() => {});
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'DEMO_START_FAILED', message: `The demo could not start: ${startError(e)}`, details: null }));
    return;
  }
  const { app, db } = started;
  if (url && config.demo) {
    try {
      if (await wipeIfDue(db, DEMO_DATABASE) && config.demoLogin) await createDemoLogin(db, config.demoLogin);
    } catch (e) {
      console.error('Nightly demo wipe failed:', e);
    }
  }
  app.server.emit('request', req, res);
}
