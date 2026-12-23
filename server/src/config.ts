import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { providerById } from './ai/providers';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, '..', '..');

// Load .env from the repo root if present (Node >= 21). The app writes the API key here too.
const envFile = path.resolve(ROOT_DIR, process.env.ENV_FILE ?? '.env');
try {
  process.loadEnvFile(envFile);
} catch {
  /* no .env file — fine */
}

// On Vercel only /tmp is writable and nothing keeps running between requests.
const vercel = process.env.VERCEL === '1';

/**
 * Email addresses that may sign up and log in (KANNAKU_ALLOWED_EMAILS, separated by commas); the first is the
 * administrator. Set on Vercel, it makes the site a private installation with kept data and a working AI key;
 * left unset there, the site is the public demo (shared login, wiped nightly, no uploads or AI key).
 */
const allowedEmails = (process.env.KANNAKU_ALLOWED_EMAILS ?? '').split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
const hosted = vercel && allowedEmails.length > 0;
const demo = vercel && !hosted;

const dataDir = path.resolve(ROOT_DIR, process.env.DATA_DIR ?? (vercel ? '/tmp/kannaku' : 'data'));

// The shared Postgres on Vercel. Vercel's Neon connection sets DATABASE_URL, or PREFIX_DATABASE_URL when a custom
// prefix was chosen (the _UNPOOLED variants are skipped: the pooled address suits many short-lived servers).
const demoDatabaseVar = vercel
  ? ['DATABASE_URL', 'POSTGRES_URL']
    .flatMap((n) => [n, ...Object.keys(process.env).filter((k) => k.endsWith(`_${n}`)).sort()])
    .find((k) => process.env[k])
  : undefined;

const aiProvider = providerById(process.env.LEDGERAI_PROVIDER) ?? providerById('anthropic')!;

/**
 * The key for the chosen AI service: ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) for Anthropic,
 * LEDGERAI_API_KEY for every other service.
 */
export function aiApiKey(provider: string = config.aiProvider): string {
  return provider === 'anthropic'
    ? (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || '')
    : (process.env.LEDGERAI_API_KEY || '');
}

export const config = {
  vercel,
  /** The private installation on Vercel (see allowedEmails). */
  hosted,
  demo,
  allowedEmails,
  demoDatabase: demoDatabaseVar ? { variable: demoDatabaseVar, url: process.env[demoDatabaseVar]! } : null,
  // The shared login on the demo, shown on the sign-in screen. Everyone who uses it sees the same books.
  demoLogin: demo ? { email: 'demo@example.com', password: 'demo1234' } : null,
  port: Number(process.env.PORT ?? 4000),
  dataDir,
  envFile,
  dbDir: path.join(dataDir, 'pg'),
  uploadDir: path.join(dataDir, 'uploads'),
  // Finished backup files are safe to keep in a synced folder (unlike the live database).
  backupDir: path.resolve(ROOT_DIR, process.env.BACKUP_DIR ?? path.join(dataDir, 'backups')),
  webDist: path.join(ROOT_DIR, 'web', 'dist'),
  /** Local MongoDB that receives a read-only copy of every table (unset = no copy). */
  mongoUrl: vercel ? '' : (process.env.MONGODB_URL ?? ''),
  mongoDb: process.env.MONGODB_DB ?? 'kanakku',
  /** The AI service (ai/providers.ts); Anthropic unless LEDGERAI_PROVIDER says otherwise. */
  aiProvider: aiProvider.id,
  /** Chat Completions address for LEDGERAI_PROVIDER=compatible (a local Ollama, LM Studio, …). */
  aiBaseUrl: process.env.LEDGERAI_BASE_URL ?? '',
  model: process.env.LEDGERAI_MODEL || aiProvider.prefer[0] || '',
  /** Models tried in turn when the main one is gone, out of quota or overloaded (LEDGERAI_FALLBACK_MODELS, commas). */
  aiFallbacks: (process.env.LEDGERAI_FALLBACK_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  aiEnabled: Boolean(aiApiKey(aiProvider.id)),
  // Single local user until auth lands (Phase 4).
  localUserId: '00000000-0000-4000-8000-000000000001',
};
