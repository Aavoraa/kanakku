-- Bank reconciliation: the date each bank entry in the books showed up in the bank statement, and the statement
-- balances typed in, so the books and the bank can be explained against each other.
CREATE TABLE IF NOT EXISTS bank_clearings (
  ledger_entry_id  bigint PRIMARY KEY REFERENCES ledger_entries(id),
  company_id       uuid NOT NULL REFERENCES companies(id),
  ledger_id        uuid NOT NULL REFERENCES ledgers(id),
  cleared_on       date NOT NULL,
  how              text NOT NULL CHECK (how IN ('MANUAL','STATEMENT')),
  cleared_by       uuid NOT NULL,
  cleared_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bank_clearings_ledger_idx ON bank_clearings (company_id, ledger_id, cleared_on);

CREATE TABLE IF NOT EXISTS bank_statement_balances (
  company_id     uuid NOT NULL REFERENCES companies(id),
  ledger_id      uuid NOT NULL REFERENCES ledgers(id),
  as_on          date NOT NULL,
  balance_minor  bigint NOT NULL,                  -- as the bank shows it: positive = money in the account
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, ledger_id, as_on)
);
