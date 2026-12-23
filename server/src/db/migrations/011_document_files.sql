-- Uploaded bills and statements on Vercel, whose disk is emptied between requests (a local install keeps them in
-- data/uploads instead). One row per file content; documents point here by storage_key. Safe to re-run.
CREATE TABLE IF NOT EXISTS document_files (
  storage_key  text PRIMARY KEY,
  data         bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
