-- Payroll: employees with their monthly salary structure, a payroll run per month, and a payslip per employee in it.
CREATE TABLE IF NOT EXISTS employees (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  name             text NOT NULL,
  code             text,
  designation      text,
  pan              text,
  uan              text,
  esic_no          text,
  bank_account     text,
  ifsc             text,
  joined_on        date,
  left_on          date,
  active           boolean NOT NULL DEFAULT true,
  basic_minor      bigint NOT NULL DEFAULT 0 CHECK (basic_minor >= 0),
  hra_minor        bigint NOT NULL DEFAULT 0 CHECK (hra_minor >= 0),
  special_minor    bigint NOT NULL DEFAULT 0 CHECK (special_minor >= 0),
  other_minor      bigint NOT NULL DEFAULT 0 CHECK (other_minor >= 0),
  pf_on            boolean NOT NULL DEFAULT true,
  pf_full_basic    boolean NOT NULL DEFAULT false,   -- PF on the whole basic, not just up to the Rs 15,000 ceiling
  esi_on           boolean NOT NULL DEFAULT true,    -- applies only while the monthly gross is Rs 21,000 or less
  pt_mode          text NOT NULL DEFAULT 'AUTO' CHECK (pt_mode IN ('AUTO','FIXED','NONE')),
  pt_fixed_minor   bigint NOT NULL DEFAULT 0,
  tds_minor        bigint NOT NULL DEFAULT 0,        -- TDS on salary each month, as worked out for the employee
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS employees_company_idx ON employees (company_id, active);

CREATE TABLE IF NOT EXISTS payroll_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  month_start    date NOT NULL CHECK (extract(day FROM month_start) = 1),
  status         text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED')),
  voucher_id     uuid REFERENCES vouchers(id),
  payment_id     uuid REFERENCES vouchers(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, month_start)
);

CREATE TABLE IF NOT EXISTS payslips (
  run_id            uuid NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id       uuid NOT NULL REFERENCES employees(id),
  paid_days         numeric(5,2) NOT NULL,
  days_in_month     smallint NOT NULL,
  other_ded_minor   bigint NOT NULL DEFAULT 0,       -- advance recovered, canteen …
  figures           jsonb NOT NULL,                  -- the worked-out payslip (see payroll/service.ts)
  PRIMARY KEY (run_id, employee_id)
);
