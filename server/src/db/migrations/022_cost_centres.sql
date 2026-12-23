-- Cost centres (projects, branches, sites): a tag on an entry, kept beside the books (not in the voucher row, so
-- tagging or re-tagging never touches posted entries or their hash chain).
CREATE TABLE IF NOT EXISTS cost_centres (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  name        text NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS voucher_cost_centres (
  voucher_id      uuid PRIMARY KEY REFERENCES vouchers(id),
  company_id      uuid NOT NULL REFERENCES companies(id),
  cost_centre_id  uuid NOT NULL REFERENCES cost_centres(id),
  set_by          uuid NOT NULL,
  set_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voucher_cost_centres_cc_idx ON voucher_cost_centres (company_id, cost_centre_id);
