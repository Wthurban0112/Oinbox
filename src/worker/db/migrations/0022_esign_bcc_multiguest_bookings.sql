-- E-Signature BCC delivery (per-request + per-mailbox default) and multi-guest bookings.
ALTER TABLE signature_requests ADD COLUMN bcc_emails TEXT;
ALTER TABLE mailboxes ADD COLUMN default_document_bcc TEXT;
ALTER TABLE bookings ADD COLUMN additional_guests TEXT NOT NULL DEFAULT '[]';
