-- Payment reminders sent to customers about overdue invoices: one row per channel and recipient.
CREATE TABLE IF NOT EXISTS payment_reminders (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id       uuid NOT NULL REFERENCES companies(id),
  counterparty_id  uuid NOT NULL REFERENCES counterparties(id),
  channel          text NOT NULL CHECK (channel IN ('EMAIL','WHATSAPP')),
  recipient        text NOT NULL,
  status           text NOT NULL CHECK (status IN ('SENT','FAILED')),
  error            text,
  amount_minor     bigint NOT NULL,
  bills            jsonb NOT NULL,
  auto             boolean NOT NULL DEFAULT false,
  sent_by          uuid,
  sent_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_reminders_party_idx ON payment_reminders (company_id, counterparty_id, sent_at DESC);
