-- Monthly budgets for income and expense ledgers, compared with what was actually booked.
CREATE TABLE IF NOT EXISTS budgets (
  company_id    uuid NOT NULL REFERENCES companies(id),
  ledger_id     uuid NOT NULL REFERENCES ledgers(id),
  month_start   date NOT NULL CHECK (extract(day FROM month_start) = 1),
  amount_minor  bigint NOT NULL CHECK (amount_minor >= 0),
  updated_by    uuid NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, ledger_id, month_start)
);
