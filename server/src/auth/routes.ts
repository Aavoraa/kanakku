import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../lib/errors';
import type { Database } from '../db/client';
import {
  addCompany, addDemo, changePassword, clearCookie, createSession, endSession, isAdmin, isDemoLogin, listSessions, login, memberships, readCookie,
  SESSION_COOKIE, sessionCookie, signOutOthers, signup, updateProfile, type User,
} from './auth';
import { beginSetup, confirmSetup, disableTwoStep, finishChallenge, hasTwoStep, renewBackupCodes, startChallenge, twoStepStatus } from './two-step';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = (req: FastifyRequest): any => (req.body as any) ?? {};
const isHttps = (req: FastifyRequest) => req.protocol === 'https';

export function requireUser(req: FastifyRequest): User {
  if (!req.user) throw new AppError('UNAUTHENTICATED', 401, 'Please log in.');
  return req.user;
}

export function registerAuthRoutes(app: FastifyInstance, db: Database) {
  const startSession = async (req: FastifyRequest, reply: FastifyReply, user: User) => {
    const { token, expires } = await createSession(db, user.id, req.headers['user-agent'] ?? null);
    reply.header('Set-Cookie', sessionCookie(token, expires, isHttps(req)));
    return { user, companies: await memberships(db, user.id), isAdmin: await isAdmin(db, user.id) };
  };

  app.get('/api/v1/auth/me', async (req) => {
    if (!req.user) throw new AppError('UNAUTHENTICATED', 401, 'Please log in.');
    return { user: req.user, companies: await memberships(db, req.user.id), isAdmin: await isAdmin(db, req.user.id) };
  });

  // ---------- Own account (signed in) ----------
  const token = (req: FastifyRequest) => readCookie(req.headers.cookie, SESSION_COOKIE);
  // Everyone shares the demo login, so nobody may change it or sign the others out.
  const ownAccount = (req: FastifyRequest): User => {
    const user = requireUser(req);
    if (isDemoLogin(user.email)) throw new AppError('DEMO', 403, 'The shared demo login cannot be changed. Create your own account to try this.');
    return user;
  };
  app.patch('/api/v1/account/profile', async (req) => ({ user: await updateProfile(db, ownAccount(req).id, body(req)) }));
  app.post('/api/v1/account/password', async (req) => {
    const b = body(req);
    return changePassword(db, ownAccount(req).id, b.currentPassword, b.newPassword, token(req));
  });
  app.get('/api/v1/account/sessions', async (req) => listSessions(db, requireUser(req).id, token(req)));
  app.post('/api/v1/account/sessions/sign-out-others', async (req) => signOutOthers(db, ownAccount(req).id, token(req)));

  app.post('/api/v1/auth/signup', async (req, reply) => {
    const { user, companyId } = await signup(db, body(req));
    return { ...(await startSession(req, reply, user)), companyId };
  });

  app.post('/api/v1/auth/login', async (req, reply) => {
    const b = body(req);
    const user = await login(db, b.email, b.password);
    // With two-step sign-in on, a correct password only earns a short-lived ticket: the session waits for the code.
    if (await hasTwoStep(db, user.id)) return { twoStep: true, ticket: await startChallenge(db, user.id) };
    return startSession(req, reply, user);
  });

  app.post('/api/v1/auth/login/code', async (req, reply) => {
    const b = body(req);
    const done = await finishChallenge(db, b.ticket, b.code);
    return { ...(await startSession(req, reply, done.user)), usedBackup: done.usedBackup, backupCodesLeft: done.backupCodesLeft };
  });

  // ---------- Two-step sign-in (My profile) ----------
  app.get('/api/v1/account/two-step', async (req) => twoStepStatus(db, requireUser(req).id));
  app.post('/api/v1/account/two-step/setup', async (req) => beginSetup(db, ownAccount(req).id, body(req).password));
  app.post('/api/v1/account/two-step/confirm', async (req) => confirmSetup(db, ownAccount(req).id, body(req).code, token(req)));
  app.post('/api/v1/account/two-step/backup-codes', async (req) => renewBackupCodes(db, ownAccount(req).id, body(req).password));
  app.post('/api/v1/account/two-step/disable', async (req) => {
    const b = body(req);
    return disableTwoStep(db, ownAccount(req).id, b.password, b.code);
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    await endSession(db, readCookie(req.headers.cookie, SESSION_COOKIE));
    reply.header('Set-Cookie', clearCookie);
    return { ok: true };
  });

  // Companies are listed and created per user.
  app.get('/api/v1/companies', async (req) => {
    const user = requireUser(req);
    return (await db.query(
      `SELECT c.id, c.name, c.gstin, c.state_code AS "stateCode", c.books_from::text AS "booksFrom", c.lock_date::text AS "lockDate",
              c.fy_start_month AS "fyStartMonth", c.voice_limit_minor AS "voiceLimitMinor", c.round_invoice AS "roundInvoice", m.role,
              c.auto_post AS "autoPost", c.auto_post_limit_minor AS "autoPostLimitMinor", c.fy_numbering_from::text AS "fyNumberingFrom"
         FROM company_members m JOIN companies c ON c.id = m.company_id
        WHERE m.user_id = $1 ORDER BY c.created_at`, [user.id])).rows;
  });

  app.post('/api/v1/companies', async (req) => {
    const user = requireUser(req);
    const b = body(req);
    if (b.demo) { await addDemo(db, user.id); return { ok: true }; }
    return addCompany(db, user.id, b);
  });
}
