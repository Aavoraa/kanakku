-- Quotations and sales orders: offers and confirmed orders that are not in the books until they become a sales invoice.
CREATE TABLE IF NOT EXISTS sales_documents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  kind             text NOT NULL CHECK (kind IN ('QUOTATION','SALES_ORDER')),
  doc_no           text NOT NULL,
  fiscal_year      smallint NOT NULL,
  seq              integer NOT NULL,
  doc_date         date NOT NULL,
  valid_until      date,
  counterparty_id  uuid REFERENCES counterparties(id),
  input            jsonb NOT NULL,                  -- the sales VoucherInput it becomes
  total_minor      bigint NOT NULL,
  status           text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACCEPTED','CONVERTED','CANCELLED')),
  from_doc_id      uuid REFERENCES sales_documents(id),   -- an order made from a quotation
  voucher_id       uuid REFERENCES vouchers(id),          -- the sales invoice it became
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, kind, fiscal_year, seq)
);
CREATE INDEX IF NOT EXISTS sales_documents_list_idx ON sales_documents (company_id, kind, doc_date DESC);
