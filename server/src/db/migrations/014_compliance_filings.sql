-- Filed returns and challans kept as proof against the compliance calendar: the GSTR-1 / GSTR-3B filed copy, ITR-V or
-- acknowledgement, a TDS or advance-tax challan. The file itself is kept here (so it travels with the books and their
-- backups), with what the AI read from it. record_key is the calendar item it proves (compliance_records.key), or
-- null until matched. Safe to re-run.
CREATE TABLE IF NOT EXISTS compliance_filings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  record_key   text,
  file_name    text NOT NULL,
  mime         text NOT NULL,
  size_bytes   int NOT NULL,
  sha256       text NOT NULL,
  data         bytea NOT NULL,
  extracted    jsonb,
  uploaded_by  uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sha256)
);
CREATE INDEX IF NOT EXISTS compliance_filings_key_idx ON compliance_filings (company_id, record_key);
