-- Deleted and edited vouchers. Posted rows are never changed or removed (the hash chain and the audit-trail rule):
-- deleting posts an exact reversal on the same date and records both here, and editing does the same before posting
-- the new version. The pair then disappears from the Day Book and statements; this table is the "Deleted entries"
-- list of who removed what, when and why. Safe to re-run.
CREATE TABLE IF NOT EXISTS voucher_removals (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   uuid NOT NULL REFERENCES companies(id),
  voucher_id   uuid NOT NULL UNIQUE REFERENCES vouchers(id),
  reversal_id  uuid NOT NULL REFERENCES vouchers(id),
  replaced_by  uuid REFERENCES vouchers(id),
  kind         text NOT NULL CHECK (kind IN ('DELETED', 'EDITED')),
  reason       text,
  removed_by   uuid NOT NULL,
  removed_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voucher_removals_company_idx ON voucher_removals (company_id, removed_at DESC);
