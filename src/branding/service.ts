// Per-domain company branding service: stores validated PNG/JPEG company logos per domain,
// resolves company logos & display names for Booking pages, E-Sign portals, HTML emails, and PDFs,
// and enforces multi-tenant permission checks.
import { Buffer } from 'node:buffer';
import { first, run } from '../worker/db/db';
import type { SessionUser } from '../worker/types';
import { badRequest, forbidden, notFound } from '../worker/lib/errors';
import { ensureBrandingTables } from './schema';
import { MAX_COMPANY_LOGO_BYTES, type CompanyLogoMime, type DomainBrandingInfo } from './shared/types';

export interface ResolvedDomainBrand {
  domainId: number;
  domainName: string;
  companyName: string;
  hasCustomBrand: boolean;
  hasCustomLogo: boolean;
  logoPath: string | null; // relative URL for public web views (PNG/JPEG, or BIMI SVG fallback)
  logoUrl: string | null; // absolute HTTP(S) PNG/JPEG URL safe for email clients
  logoBytes: Uint8Array | null; // PNG/JPEG bytes for pdf-lib embedding
  logoMime: CompanyLogoMime | null;
  updatedAt: number | null;
}

interface DomainBrandingRow {
  domain_id: number;
  domain_name: string;
  company_name: string | null;
  logo_mime: string | null;
  logo_data: string | null;
  updated_at: number | null;
}

interface MailboxBrandJoinedRow extends DomainBrandingRow {
  brand_label: string | null;
  bimi_updated_at: number | null;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPngBytes(b: Uint8Array): boolean {
  return (
    b.byteLength >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  );
}

function isJpegBytes(b: Uint8Array): boolean {
  return b.byteLength >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

export function publicBrandLogoPath(domainName: string, updatedAt: number): string {
  return `/api/public/brand/${encodeURIComponent(domainName.toLowerCase())}/logo?v=${updatedAt}`;
}

export function decodeAndValidateCompanyLogo(rawDataUrlOrBase64: string): {
  mime: CompanyLogoMime;
  base64: string;
  bytes: Uint8Array;
} {
  const trimmed = rawDataUrlOrBase64.trim();
  const dataUrlMatch = /^data:(image\/(?:png|jpeg|jpg));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  const cleanedBase64 = (dataUrlMatch ? dataUrlMatch[2] : trimmed).replace(/\s+/g, '');
  if (!cleanedBase64) throw badRequest('Logo image data is empty.');

  const bytes = new Uint8Array(Buffer.from(cleanedBase64, 'base64'));
  if (bytes.byteLength === 0) throw badRequest('Logo image could not be decoded.');
  if (bytes.byteLength > MAX_COMPANY_LOGO_BYTES) {
    throw badRequest(`Company logo must be ${Math.round(MAX_COMPANY_LOGO_BYTES / 1024)} KB or smaller.`);
  }

  let mime: CompanyLogoMime;
  if (isPngBytes(bytes)) {
    mime = 'image/png';
  } else if (isJpegBytes(bytes)) {
    mime = 'image/jpeg';
  } else {
    throw badRequest('Company logo must be a valid PNG or JPEG image.');
  }

  // Re-encode canonical base64 so stored payload is clean and strictly valid.
  return { mime, base64: Buffer.from(bytes).toString('base64'), bytes };
}

function normalizeHttpBase(appUrl?: string | null, originUrl?: string | null): string | null {
  const candidate = (appUrl ?? '').trim() || (originUrl ?? '').trim();
  if (!candidate) return null;
  if (!/^https?:\/\//i.test(candidate)) return null;
  return candidate.replace(/\/+$/, '');
}

function toBrandingInfo(row: DomainBrandingRow, canEdit?: boolean): DomainBrandingInfo {
  const hasLogo = Boolean(row.logo_data && (row.logo_mime === 'image/png' || row.logo_mime === 'image/jpeg') && row.updated_at);
  return {
    domainId: row.domain_id,
    domainName: row.domain_name,
    companyName: (row.company_name ?? '').trim(),
    hasLogo,
    logoUrl: hasLogo && row.updated_at ? publicBrandLogoPath(row.domain_name, row.updated_at) : null,
    updatedAt: row.updated_at ?? null,
    ...(canEdit !== undefined ? { canEdit } : {}),
  };
}

export async function getDomainBrandingByDomainId(db: D1Database, domainId: number): Promise<DomainBrandingInfo> {
  await ensureBrandingTables(db);
  const row = await first<DomainBrandingRow>(
    db,
    `SELECT d.id AS domain_id, d.name AS domain_name,
            db.company_name, db.logo_mime, db.logo_data, db.updated_at
       FROM domains d
       LEFT JOIN domain_branding db ON db.domain_id = d.id
      WHERE d.id = ?`,
    domainId,
  );
  if (!row) throw notFound('Domain not found.');
  return toBrandingInfo(row, true);
}

export async function upsertDomainBranding(
  db: D1Database,
  domainId: number,
  input: { companyName?: string; logoBase64?: string | null },
): Promise<DomainBrandingInfo> {
  await ensureBrandingTables(db);
  const domain = await first<{ id: number; name: string }>(db, 'SELECT id, name FROM domains WHERE id = ?', domainId);
  if (!domain) throw notFound('Domain not found.');

  const existing = await first<{ company_name: string; logo_mime: string | null; logo_data: string | null }>(
    db,
    'SELECT company_name, logo_mime, logo_data FROM domain_branding WHERE domain_id = ?',
    domainId,
  );

  const companyName =
    input.companyName !== undefined
      ? input.companyName.trim().slice(0, 80)
      : (existing?.company_name ?? '');

  let logoMime: string | null = existing?.logo_mime ?? null;
  let logoData: string | null = existing?.logo_data ?? null;

  if (input.logoBase64 === null) {
    logoMime = null;
    logoData = null;
  } else if (typeof input.logoBase64 === 'string' && input.logoBase64.trim() !== '') {
    const validated = decodeAndValidateCompanyLogo(input.logoBase64);
    logoMime = validated.mime;
    logoData = validated.base64;
  }

  const now = Date.now();
  await run(
    db,
    `INSERT INTO domain_branding (domain_id, company_name, logo_mime, logo_data, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (domain_id) DO UPDATE SET
       company_name = excluded.company_name,
       logo_mime = excluded.logo_mime,
       logo_data = excluded.logo_data,
       updated_at = excluded.updated_at`,
    domainId,
    companyName,
    logoMime,
    logoData,
    now,
  );

  return getDomainBrandingByDomainId(db, domainId);
}

export async function removeDomainLogo(db: D1Database, domainId: number): Promise<DomainBrandingInfo> {
  return upsertDomainBranding(db, domainId, { logoBase64: null });
}

export async function getPublicDomainLogoFile(
  db: D1Database,
  domainName: string,
): Promise<{ bytes: Uint8Array; mime: CompanyLogoMime; updatedAt: number } | null> {
  await ensureBrandingTables(db);
  const cleanDomain = domainName.trim().toLowerCase();
  if (!cleanDomain) return null;
  const row = await first<{ logo_mime: string | null; logo_data: string | null; updated_at: number }>(
    db,
    `SELECT db.logo_mime, db.logo_data, db.updated_at
       FROM domain_branding db
       JOIN domains d ON d.id = db.domain_id
      WHERE LOWER(d.name) = LOWER(?)`,
    cleanDomain,
  );
  if (!row?.logo_data || (row.logo_mime !== 'image/png' && row.logo_mime !== 'image/jpeg')) return null;
  const bytes = new Uint8Array(Buffer.from(row.logo_data, 'base64'));
  if (!bytes.byteLength) return null;
  return { bytes, mime: row.logo_mime, updatedAt: row.updated_at };
}

export async function resolveDomainBrandForMailbox(
  db: D1Database,
  mailboxId: number,
  opts?: { appUrl?: string | null; originUrl?: string | null; fallbackInstanceName?: string },
): Promise<ResolvedDomainBrand> {
  await ensureBrandingTables(db);
  const fallbackName = opts?.fallbackInstanceName?.trim() || 'OpenInbox';
  const row = await first<MailboxBrandJoinedRow>(
    db,
    `SELECT m.domain_id, d.name AS domain_name, m.brand_label,
            db.company_name, db.logo_mime, db.logo_data, db.updated_at,
            sl.updated_at AS bimi_updated_at
       FROM mailboxes m
       JOIN domains d ON d.id = m.domain_id
       LEFT JOIN domain_branding db ON db.domain_id = d.id
       LEFT JOIN sender_logos sl ON sl.domain_id = d.id
      WHERE m.id = ?`,
    mailboxId,
  );

  if (!row) {
    return {
      domainId: 0,
      domainName: '',
      companyName: fallbackName,
      hasCustomBrand: false,
      hasCustomLogo: false,
      logoPath: null,
      logoUrl: null,
      logoBytes: null,
      logoMime: null,
      updatedAt: null,
    };
  }

  const hasRasterLogo = Boolean(row.logo_data && (row.logo_mime === 'image/png' || row.logo_mime === 'image/jpeg') && row.updated_at);
  const hasBimiSvg = !hasRasterLogo && Boolean(row.bimi_updated_at);

  const logoPath = hasRasterLogo && row.updated_at
    ? publicBrandLogoPath(row.domain_name, row.updated_at)
    : hasBimiSvg && row.bimi_updated_at
      ? `/api/bimi/${encodeURIComponent(row.domain_name)}/logo-${row.bimi_updated_at}.svg`
      : null;

  const base = normalizeHttpBase(opts?.appUrl, opts?.originUrl);
  // Email clients (Gmail, Outlook, Apple Mail) reliably render PNG/JPEG over HTTP(S), not SVG.
  const logoUrl = hasRasterLogo && logoPath && base ? `${base}${logoPath}` : null;

  let logoBytes: Uint8Array | null = null;
  let logoMime: CompanyLogoMime | null = null;
  if (hasRasterLogo && row.logo_data && (row.logo_mime === 'image/png' || row.logo_mime === 'image/jpeg')) {
    const decoded = new Uint8Array(Buffer.from(row.logo_data, 'base64'));
    if (decoded.byteLength > 0) {
      logoBytes = decoded;
      logoMime = row.logo_mime;
    }
  }

  const explicitCompany = (row.company_name ?? '').trim();
  const mailboxBrand = (row.brand_label ?? '').trim();
  const hasCustomLogo = Boolean(logoPath);
  const hasCustomBrand = Boolean(explicitCompany || mailboxBrand || hasCustomLogo);
  const companyName = explicitCompany || mailboxBrand || (hasCustomLogo ? row.domain_name : fallbackName);

  return {
    domainId: row.domain_id,
    domainName: row.domain_name,
    companyName,
    hasCustomBrand,
    hasCustomLogo,
    logoPath,
    logoUrl,
    logoBytes,
    logoMime,
    updatedAt: row.updated_at ?? null,
  };
}

async function resolveMailboxDomainAccess(
  db: D1Database,
  user: SessionUser,
  mailboxId: number,
  requireWrite: boolean,
): Promise<{ domainId: number; domainName: string; canEdit: boolean }> {
  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const row = await first<{ domain_id: number; domain_name: string; can_send: number | null }>(
    db,
    `SELECT m.domain_id, d.name AS domain_name, mm.can_send
       FROM mailboxes m
       JOIN domains d ON d.id = m.domain_id
       LEFT JOIN mailbox_members mm ON mm.mailbox_id = m.id AND mm.user_id = ?
      WHERE m.id = ?`,
    user.id,
    mailboxId,
  );
  if (!row) throw notFound('Mailbox not found.');
  if (!isAdmin && row.can_send === null) throw forbidden('You do not have access to this mailbox.');
  const canEdit = isAdmin || row.can_send === 1;
  if (requireWrite && !canEdit) {
    throw forbidden('You need send permission on this mailbox (or admin access) to update its company logo.');
  }
  return { domainId: row.domain_id, domainName: row.domain_name, canEdit };
}

export async function getMailboxDomainBranding(
  db: D1Database,
  user: SessionUser,
  mailboxId: number,
): Promise<DomainBrandingInfo> {
  const { domainId, canEdit } = await resolveMailboxDomainAccess(db, user, mailboxId, false);
  const info = await getDomainBrandingByDomainId(db, domainId);
  return { ...info, canEdit };
}

export async function updateMailboxDomainBranding(
  db: D1Database,
  user: SessionUser,
  mailboxId: number,
  input: { companyName?: string; logoBase64?: string | null },
): Promise<DomainBrandingInfo> {
  const { domainId } = await resolveMailboxDomainAccess(db, user, mailboxId, true);
  return upsertDomainBranding(db, domainId, input);
}

export async function removeMailboxDomainLogo(
  db: D1Database,
  user: SessionUser,
  mailboxId: number,
): Promise<DomainBrandingInfo> {
  const { domainId } = await resolveMailboxDomainAccess(db, user, mailboxId, true);
  return removeDomainLogo(db, domainId);
}

// Renders a clean, email-client-safe HTML letterhead banner showing the company's custom logo
// (and company name) at the top of Booking & E-Signature transactional emails.
export function renderBrandedEmailHeaderHtml(brand: Pick<ResolvedDomainBrand, 'companyName' | 'logoUrl' | 'hasCustomBrand'>): string {
  if (!brand.logoUrl && !brand.hasCustomBrand) return '';
  if (brand.logoUrl) {
    return `<div style="margin:0 0 18px 0;padding:0 0 14px 0;border-bottom:1px solid #e5e7eb">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">
        <tr>
          <td style="vertical-align:middle;padding-right:10px">
            <img src="${escapeHtml(brand.logoUrl)}" alt="${escapeHtml(brand.companyName)}" style="max-height:40px;max-width:180px;width:auto;height:auto;display:block;border:0" />
          </td>
          <td style="vertical-align:middle;font-size:15px;font-weight:700;color:#111827;font-family:system-ui,-apple-system,sans-serif">
            ${escapeHtml(brand.companyName)}
          </td>
        </tr>
      </table>
    </div>`;
  }
  return `<div style="margin:0 0 16px 0;padding:0 0 12px 0;border-bottom:1px solid #e5e7eb;font-size:15px;font-weight:700;color:#111827;font-family:system-ui,-apple-system,sans-serif">${escapeHtml(brand.companyName)}</div>`;
}
