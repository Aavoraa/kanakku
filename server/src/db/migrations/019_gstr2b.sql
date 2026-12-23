-- GSTR-2B files downloaded from the GST portal, one per return period, kept for matching against purchases.
CREATE TABLE IF NOT EXISTS gstr2b_uploads (
  company_id   uuid NOT NULL REFERENCES companies(id),
  rtnprd       char(6) NOT NULL,                 -- MMYYYY
  data         jsonb NOT NULL,                   -- the "data" part of the file (docdata, itcsumm…)
  file_name    text,
  uploaded_by  uuid NOT NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, rtnprd)
);
