-- Staff logins: a data-entry role, and invitations by email (an invited email may sign up on a private site).
ALTER TABLE company_members DROP CONSTRAINT IF EXISTS company_members_role_check;
ALTER TABLE company_members ADD CONSTRAINT company_members_role_check CHECK (role IN ('OWNER','ACCOUNTANT','DATA_ENTRY','VIEWER'));

CREATE TABLE IF NOT EXISTS company_invites (
  company_id   uuid NOT NULL REFERENCES companies(id),
  email        text NOT NULL,                      -- lower-case
  role         text NOT NULL CHECK (role IN ('ACCOUNTANT','DATA_ENTRY','VIEWER')),
  invited_by   uuid NOT NULL,
  invited_at   timestamptz NOT NULL DEFAULT now(),
  accepted_at  timestamptz,
  revoked_at   timestamptz,
  PRIMARY KEY (company_id, email)
);
CREATE INDEX IF NOT EXISTS company_invites_email_idx ON company_invites (email) WHERE revoked_at IS NULL;
