import crypto from 'node:crypto';
import fs from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { config } from './config';
import { AppError } from './lib/errors';
import { bigintJson } from './ledger/post';
import { registerRoutes } from './api/routes';
import { registerAuthRoutes } from './auth/routes';
import { registerBankRoutes } from './banking/routes';
import { registerExportRoutes } from './reports/export-routes';
import { registerRecurringRoutes } from './recurring/routes';
import { registerSalesDocRoutes } from './sales/routes';
import { registerGstReturnRoutes, registerGstr2bRoutes } from './gst/routes';
import { registerPaymentReminderRoutes } from './notify/payment-routes';
import { registerPlanningRoutes } from './reports/planning-routes';
import { registerCostCentreRoutes } from './costcentres/routes';
import { checkCompanyPermission, hidesBalances, type Role } from './auth/permissions';
import { registerMemberRoutes } from './auth/member-routes';
import { registerTallyRoutes } from './tally/routes';
import { registerPayrollRoutes } from './payroll/routes';
import { readCookie, SESSION_COOKIE, userForToken, type User } from './auth/auth';
import { maybeOne, type Database } from './db/client';

declare module 'fastify' {
  interface FastifyRequest { user: User | null }
}

/** Routes anyone may call without logging in. */
// The internal shutdown needs no login: it is guarded by the one-time key in the data folder instead.
const PUBLIC = [/^\/api\/v1\/status$/, /^\/api\/v1\/auth\/(signup|login|login\/code|logout|me)$/, /^\/api\/v1\/internal\/shutdown$/];

/** Postgres codes for text it could not convert: 22P02 bad uuid / number, 22007 bad date format, 22008 date out of range. */
const BAD_INPUT_PG = new Set(['22P02', '22007', '22008']);

export async function buildApp(db: Database, opts: {
  serveWeb?: boolean; onWrite?: () => void;
  /** A graceful stop for restarts (scripts/restart-server.ps1): called after a request that carries this key. */
  shutdown?: { key: string; run: () => void };
} = {}): Promise<FastifyInstance> {
  // Behind a proxy that serves HTTPS (Vercel's, or Tailscale on this computer), trust X-Forwarded-Proto so the session
  // cookie is marked Secure. Locally only a proxy on this computer (loopback) is trusted, never another machine.
  const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 5 * 1024 * 1024, trustProxy: config.vercel ? true : 'loopback' });
  // BigInt (paise) serialises as a string; the client never sees a float amount.
  app.setReplySerializer((payload) => JSON.stringify(payload, bigintJson));
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 20 } });

  app.decorateRequest('user', null);
  // Every API call except the public ones needs a valid session.
  app.addHook('onRequest', async (req: FastifyRequest) => {
    if (!req.url.startsWith('/api/')) return;
    // Changes may only come from this app's own pages. The session cookie is SameSite=Lax, but every other
    // port on localhost counts as the same site, so a page served by another local program could post here.
    const fetchSite = req.headers['sec-fetch-site'];
    if (req.method !== 'GET' && req.method !== 'HEAD' && (fetchSite === 'cross-site' || fetchSite === 'same-site')) {
      throw new AppError('CROSS_SITE', 403, 'Requests from other sites are not accepted.');
    }
    req.user = await userForToken(db, readCookie(req.headers.cookie, SESSION_COOKIE));
    const path = req.url.split('?')[0];
    if (!req.user && !PUBLIC.some((re) => re.test(path))) {
      throw new AppError('UNAUTHENTICATED', 401, 'Please log in.');
    }
    // What the person's role in this business allows (auth/permissions.ts).
    await checkCompanyPermission(db, req.user?.id, req.method, path);
  });
  // Data entry sees ledger and party lists without balances.
  app.addHook('preSerialization', async (req: FastifyRequest, _reply, payload) => {
    const path = req.url.split('?')[0];
    if (!req.user || !Array.isArray(payload) || !/^\/api\/v1\/companies\/[^/]+\/(ledgers|parties)$/.test(path)) return payload;
    const cid = path.split('/')[4];
    const m = await maybeOne<{ role: Role }>(db, `SELECT role FROM company_members WHERE company_id = $1 AND user_id = $2`, [cid, req.user.id]);
    if (!hidesBalances(m?.role, req.method, path)) return payload;
    return payload.map((x: Record<string, unknown>) => ({ ...x, balanceMinor: null }));
  });

  // Restarting without a hard kill (which can leave the database files half-written): the restart script reads the
  // key from the data folder, which only this computer can, and asks the server to close the database and exit.
  app.post('/api/v1/internal/shutdown', async (req, reply) => {
    const sent = String(req.headers['x-kannaku-shutdown'] ?? '');
    const key = opts.shutdown?.key ?? '';
    const ok = key.length > 0 && sent.length === key.length && crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(key));
    if (!ok) throw new AppError('FORBIDDEN', 403, 'Not allowed.');
    setImmediate(() => opts.shutdown!.run());
    return reply.code(202).send({ stopping: true });
  });

  // A change went through: let listeners (the MongoDB mirror) know.
  const { onWrite } = opts;
  if (onWrite) {
    app.addHook('onResponse', async (req, reply) => {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.url.startsWith('/api/') && reply.statusCode < 400) onWrite();
    });
  }

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ code: err.code, message: err.message, details: err.details ?? null });
    }
    const e = err as { statusCode?: number; message?: string; code?: string };
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ code: e.code ?? 'BAD_REQUEST', message: e.message ?? 'Bad request', details: null });
    }
    // Input Postgres cannot read (an id that is not a UUID, 2026-02-30) is the caller's mistake, not a crash.
    if (e.code && BAD_INPUT_PG.has(e.code)) {
      return reply.status(400).send({ code: 'BAD_REQUEST', message: 'Some of the input is not valid (an id, date or number).', details: null });
    }
    // Postgres-level guards (append-only, balance) surface here if code ever bypasses the posting engine.
    const msg = e.message ?? String(err);
    if (msg.startsWith('[DecimalError]')) return reply.status(400).send({ code: 'BAD_REQUEST', message: 'An amount is not a number.', details: null });
    if (/append-only|unbalanced/.test(msg)) return reply.status(409).send({ code: 'LEDGER_GUARD', message: msg, details: null });
    console.error(err);
    return reply.status(500).send({ code: 'INTERNAL', message: 'Something went wrong. Check the server log.', details: null });
  });

  registerAuthRoutes(app, db);
  registerRoutes(app, db);
  registerBankRoutes(app, db);
  registerExportRoutes(app, db);
  registerRecurringRoutes(app, db);
  registerSalesDocRoutes(app, db);
  registerGstReturnRoutes(app, db);
  registerGstr2bRoutes(app, db);
  registerPaymentReminderRoutes(app, db);
  registerPlanningRoutes(app, db);
  registerCostCentreRoutes(app, db);
  registerMemberRoutes(app, db);
  registerTallyRoutes(app, db);
  registerPayrollRoutes(app, db);

  if (opts.serveWeb && fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, { root: config.webDist });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ code: 'NOT_FOUND', message: 'No such endpoint', details: null });
      return reply.sendFile('index.html');
    });
  }
  return app;
}
