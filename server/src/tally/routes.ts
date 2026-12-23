import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { AppError, invalid } from '../lib/errors';
import { isIsoDate } from '../lib/dates';
import { memberCompany, P, type Req } from '../api/scope';
import { jobStatus, previewTally, startImport } from './import';

/** The Tally XML file and options, from a multipart upload. */
async function readUpload(req: Req) {
  let file: Buffer | null = null;
  const fields: Record<string, string> = {};
  for await (const part of req.parts()) {
    if (part.type === 'file') file = await part.toBuffer();
    else fields[part.fieldname] = String(part.value ?? '');
  }
  if (!file?.length) throw invalid('Choose the XML file exported from Tally');
  return { file, fields };
}

export function registerTallyRoutes(app: FastifyInstance, db: Database) {
  app.post(`${P}/tally/preview`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const { file } = await readUpload(req);
    return previewTally(db, c.id, file);
  });
  app.post(`${P}/tally/import`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const { file, fields } = await readUpload(req);
    const d = (v: string | undefined) => (v && isIsoDate(v) ? v : null);
    const r = startImport(db, c.id, file, { vouchers: fields.vouchers !== 'false', from: d(fields.from), to: d(fields.to) }, c.userId);
    if ('error' in r) throw new AppError('BUSY', 409, r.error!);
    return r;
  });
  app.get(`${P}/tally/jobs/:id`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const s = jobStatus(c.id, req.params.id);
    if (!s) throw new AppError('NOT_FOUND', 404, 'That import is not running any more.');
    return s;
  });
}
