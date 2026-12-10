-- Per-domain company branding (logo + company name) for Booking pages, confirmation emails,
-- E-Signature invites, public signing portals, and generated/sealed PDFs.
CREATE TABLE IF NOT EXISTS domain_branding (
  domain_id INTEGER PRIMARY KEY REFERENCES domains (id) ON DELETE CASCADE,
  company_name TEXT NOT NULL DEFAULT '',
  logo_mime TEXT,
  logo_data TEXT,
  updated_at INTEGER NOT NULL
);
