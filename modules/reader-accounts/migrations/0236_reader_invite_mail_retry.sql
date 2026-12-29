ALTER TABLE reader_invites ADD COLUMN IF NOT EXISTS mail_retryable boolean NOT NULL DEFAULT false;
