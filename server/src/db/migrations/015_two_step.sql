-- Two-step sign-in: a 6-digit code from an authenticator app after the password, with one-time backup codes.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret text;            -- base32; set once the first code is confirmed
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending text;           -- during setup, until the first code is confirmed
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step bigint;       -- the last 30-second step accepted: a code works once
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled_at timestamptz;

CREATE TABLE IF NOT EXISTS user_backup_codes (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,                                             -- sha256 of the code; the code itself is never stored
  used_at    timestamptz,
  PRIMARY KEY (user_id, code_hash)
);

-- A sign-in that passed the password and waits for the code. Short-lived; the token itself is never stored.
CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash  text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  attempts    integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS login_challenges_user_id_idx ON login_challenges (user_id);
