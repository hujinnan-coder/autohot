ALTER TABLE feedback ADD COLUMN IF NOT EXISTS screenshot_delete_pending boolean NOT NULL DEFAULT false;
