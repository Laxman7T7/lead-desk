-- Backfill notes.content for rows missed by 003_notes_content.sql.
UPDATE notes SET content = body WHERE content IS NULL;

-- Prevent duplicate enquiry submissions with the same submission_id.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;

-- Speed up leads listing and date-range queries.
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at);
