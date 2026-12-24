-- Two-step sign-in backup codes. Additive; run once per database, before deploying the code that uses it.
ALTER TABLE users ADD COLUMN totp_backup TEXT;
