-- Support dismissing/archiving individual or all Activity Center items while preserving followup dedupe keys.
ALTER TABLE activity_logs ADD COLUMN is_dismissed INTEGER NOT NULL DEFAULT 0;
