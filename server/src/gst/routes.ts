import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { todayIST } from '../lib/dates';
import { bodyOf, dateParam, memberCompany, P, type Req } from '../api/scope';
import { list2b, match2b, upload2b } from './gstr2b';
import { gstr1, gstr3b } from './returns';

/** Portal files: ?download=1 sends the JSON as a file named the way the portal tools name theirs. */
export function registerGstReturnRoutes(app: FastifyInstance, db: Database) {
  const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
  for (const [name, build] of [['gstr1', gstr1], ['gstr3b', gstr3b]] as const) {
    app.get(`${P}/gst/${name}`, async (req: Req, reply) => {
      const c = await memberCompany(db, req);
      const to = dateParam(req.query.to, todayIST());
      const r = await build(db, c.id, dateParam(req.query.from, monthStart(to)), to);
      if (req.query.download) {
        reply.header('content-type', 'application/json');
        reply.header('content-disposition', `attachment; filename="${r.fp}_${name.toUpperCase()}_${r.gstin}.json"`);
        return reply.send(JSON.stringify(r.json));
      }
      const { json, ...rest } = r as typeof r & { docs?: unknown };
      delete (rest as { docs?: unknown }).docs;
      return { ...rest, json };
    });
  }
}

export function registerGstr2bRoutes(app: FastifyInstance, db: Database) {
  const R = `${P}/gst/gstr2b`;
  app.get(R, async (req: Req) => list2b(db, (await memberCompany(db, req)).id));
  // The JSON file as downloaded from the portal (sent as JSON by the browser; files can be a few MB).
  app.post(R, { bodyLimit: 25 * 1024 * 1024 }, async (req: Req) => {
    const c = await memberCompany(db, req);
    const b = bodyOf(req);
    return upload2b(db, c.id, b.file, typeof b.fileName === 'string' ? b.fileName : null, c.userId);
  });
  app.get(`${R}/:rtnprd`, async (req: Req) => match2b(db, (await memberCompany(db, req)).id, req.params.rtnprd));
}
