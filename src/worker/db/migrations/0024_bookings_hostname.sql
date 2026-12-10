-- Track automatically provisioned Cloudflare Custom Domain / Worker Route for bookings.<domain>
ALTER TABLE domains ADD COLUMN bookings_hostname TEXT;
