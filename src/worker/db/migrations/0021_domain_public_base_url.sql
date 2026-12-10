-- Add per-domain custom Public Link Base URL (e.g. https://company.com) so Booking pages,
-- cancellation links, and E-Signature invite links use each company's direct domain instead of
-- the default mail.* webmail hostname.
ALTER TABLE domain_branding ADD COLUMN public_base_url TEXT NOT NULL DEFAULT '';
