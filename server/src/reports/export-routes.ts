import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { bodyOf, memberCompany, P, type Req } from '../api/scope';
import { reportXlsx } from './export';

export function registerExportRoutes(app: FastifyInstance, db: Database) {
  app.post(`${P}/export/xlsx`, { bodyLimit: 8 * 1024 * 1024 }, async (req: Req, reply) => {
    await memberCompany(db, req);
    const { file, name } = await reportXlsx(bodyOf(req));
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('content-disposition', `attachment; filename="${name.replace(/"/g, '')}"`);
    return reply.send(file);
  });
}
