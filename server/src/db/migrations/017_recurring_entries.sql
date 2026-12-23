-- Repeating entries: a voucher posted again on a schedule (rent, retainer invoices, EMIs).
CREATE TABLE IF NOT EXISTS recurring_entries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  name             text NOT NULL,
  template         jsonb NOT NULL,                     -- the VoucherInput, posted with each due date
  frequency        text NOT NULL CHECK (frequency IN ('WEEKLY','MONTHLY','QUARTERLY','HALF_YEARLY','YEARLY')),
  anchor_day       smallint NOT NULL,                  -- day of the month it falls on (the last day when a month is shorter)
  next_date        date NOT NULL,
  end_date         date,
  active           boolean NOT NULL DEFAULT true,
  source_voucher_id uuid REFERENCES vouchers(id),
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS recurring_entries_due_idx ON recurring_entries (active, next_date);

CREATE TABLE IF NOT EXISTS recurring_runs (
  recurring_id  uuid NOT NULL REFERENCES recurring_entries(id) ON DELETE CASCADE,
  due_date      date NOT NULL,
  status        text NOT NULL CHECK (status IN ('POSTED','FAILED')),
  voucher_id    uuid REFERENCES vouchers(id),
  error         text,
  run_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (recurring_id, due_date)
);
