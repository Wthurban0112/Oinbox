// Automatic Cloudflare Custom Domain & Worker Route provisioning for bookings.<domain>
// so links like https://bookings.company.com/<slug> immediately resolve with HTTPS
// without manual DNS steps.
import type { Env } from '../../worker/env';
import type { SessionUser } from '../../worker/types';
import { all, first, run } from '../../worker/db/db';
import { loadSettings } from '../../worker/db/settings';
import { accessibleMailboxes } from '../../worker/auth/access';
import { cfFromEnv } from '../../worker/cloudflare/client';
import type { CfDnsRecord } from '../../worker/cloudflare/dns';
import { attachCustomDomain, listCustomDomains } from '../../worker/cloudflare/workers';
import { errorMessage, forbidden, HttpError, notFound } from '../../worker/lib/errors';
import { requireCf, requireWorker } from '../../worker/services/domains';

interface WorkerRoute {
  id: string;
  pattern: string;
  script?: string;
}

interface DomainBookingRow {
  id: number;
  name: string;
  zone_id: string;
  bookings_hostname: string | null;
}

export interface BookingsSubdomainResult {
  domainId: number;
  domainName: string;
  hostname: string;
  active: boolean;
  status: 'exists' | 'created' | 'failed';
  mode?: 'custom_domain' | 'worker_route';
  warning?: string;
  error?: string;
}

export interface BookingDomainStatus {
  domainId: number;
  domainName: string;
  expectedHostname: string;
  bookingsHostname: string | null;
  active: boolean;
}

/**
 * Ensures `bookings.<domain>` is provisioned on Cloudflare (via Workers Custom Domain, which
 * automatically creates the proxied DNS record and TLS certificate, or falls back to a Worker
 * Route when a DNS record already exists for `bookings.<domain>`).
 */
export async function ensureBookingsSubdomain(
  env: Env,
  domainId: number,
  opts: { strict?: boolean; force?: boolean } = {},
): Promise<BookingsSubdomainResult> {
  const db = env.DB;
  const d = await first<DomainBookingRow>(
    db,
    'SELECT id, name, zone_id, bookings_hostname FROM domains WHERE id = ?',
    domainId,
  );
  if (!d) throw notFound('Domain not found.');

  const domainName = d.name.trim().toLowerCase();
  const hostname = `bookings.${domainName}`;

  if (!opts.force && d.bookings_hostname?.trim().toLowerCase() === hostname) {
    return {
      domainId: d.id,
      domainName,
      hostname,
      active: true,
      status: 'exists',
      mode: 'custom_domain',
    };
  }

  try {
    const settings = await loadSettings(db);
    const cf = opts.strict ? await requireCf(env, settings) : await cfFromEnv(env, settings);
    if (!cf) {
      return {
        domainId: d.id,
        domainName,
        hostname,
        active: false,
        status: 'failed',
        error: 'Cloudflare API token is not connected.',
      };
    }

    let accountId: string;
    let workerName: string;
    if (opts.strict) {
      ({ accountId, workerName } = requireWorker(settings));
    } else {
      if (!settings.cfAccountId || !settings.cfWorkerName) {
        return {
          domainId: d.id,
          domainName,
          hostname,
          active: false,
          status: 'failed',
          error: 'Worker account/name not identified yet.',
        };
      }
      accountId = settings.cfAccountId;
      workerName = settings.cfWorkerName;
    }

    // 1. Check if already attached as a Cloudflare Worker Custom Domain on this Worker.
    const existingCustomDomains = await listCustomDomains(cf, accountId, workerName).catch(() => []);
    if (existingCustomDomains.some((cd) => cd.hostname.toLowerCase() === hostname)) {
      await run(db, 'UPDATE domains SET bookings_hostname = ? WHERE id = ?', hostname, d.id);
      return {
        domainId: d.id,
        domainName,
        hostname,
        active: true,
        status: 'exists',
        mode: 'custom_domain',
      };
    }

    // 2. Check existing DNS records for bookings.<domain>.
    const dnsRecords = await cf
      .paginate<CfDnsRecord>(`/zones/${d.zone_id}/dns_records?name=${encodeURIComponent(hostname)}`, 50, 1)
      .catch(() => [] as CfDnsRecord[]);
    const webRecords = dnsRecords.filter((r) => r.type === 'A' || r.type === 'AAAA' || r.type === 'CNAME');

    if (webRecords.length === 0) {
      // No conflicting DNS record — attach as a Cloudflare Workers Custom Domain.
      // Cloudflare automatically creates the managed proxied DNS record + SSL certificate.
      await attachCustomDomain(cf, accountId, d.zone_id, hostname, workerName);
      await run(db, 'UPDATE domains SET bookings_hostname = ? WHERE id = ?', hostname, d.id);
      return {
        domainId: d.id,
        domainName,
        hostname,
        active: true,
        status: 'created',
        mode: 'custom_domain',
      };
    }

    // 3. A DNS record already exists for bookings.<domain> — attach a wildcard Worker Route instead.
    const existingRoutes = await cf.get<WorkerRoute[]>(`/zones/${d.zone_id}/workers/routes`);
    const pattern = `${hostname}/*`;
    const matchedRoute = existingRoutes.find((r) => r.pattern.toLowerCase() === pattern);
    if (!matchedRoute) {
      await cf.request('POST', `/zones/${d.zone_id}/workers/routes`, {
        pattern,
        script: workerName,
      });
    } else if (matchedRoute.script !== workerName) {
      await cf.request('PUT', `/zones/${d.zone_id}/workers/routes/${matchedRoute.id}`, {
        pattern,
        script: workerName,
      });
    }

    const isProxied = webRecords.some((r) => r.proxied);
    await run(db, 'UPDATE domains SET bookings_hostname = ? WHERE id = ?', hostname, d.id);
    return {
      domainId: d.id,
      domainName,
      hostname,
      active: true,
      status: matchedRoute?.script === workerName ? 'exists' : 'created',
      mode: 'worker_route',
      ...(isProxied
        ? {}
        : {
            warning: `Worker route attached, but ${hostname} is currently DNS-only (gray cloud) in Cloudflare DNS. Enable Proxy (orange cloud) on ${hostname} so HTTPS requests reach OpenInbox.`,
          }),
    };
  } catch (e) {
    if (opts.strict) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(
        502,
        'cloudflare_bookings_subdomain_failed',
        `Could not provision ${hostname} on Cloudflare: ${errorMessage(e)}`,
      );
    }
    return {
      domainId: d.id,
      domainName,
      hostname,
      active: false,
      status: 'failed',
      error: errorMessage(e),
    };
  }
}

export async function ensureBookingsSubdomainForMailbox(
  env: Env,
  mailboxId: number,
): Promise<BookingsSubdomainResult | null> {
  const row = await first<{ domain_id: number }>(env.DB, 'SELECT domain_id FROM mailboxes WHERE id = ?', mailboxId);
  if (!row) return null;
  return ensureBookingsSubdomain(env, row.domain_id, { strict: false });
}

export async function listBookingDomainStatuses(
  env: Env,
  user: SessionUser,
): Promise<BookingDomainStatus[]> {
  const access = await accessibleMailboxes(env.DB, user);
  if (!access.length) return [];
  const ids = access.map((a) => a.mailboxId);
  const placeholders = ids.map(() => '?').join(',');
  const rows = await all<DomainBookingRow>(
    env.DB,
    `SELECT DISTINCT d.id, d.name, d.zone_id, d.bookings_hostname
       FROM domains d
       JOIN mailboxes m ON m.domain_id = d.id
      WHERE m.id IN (${placeholders})
      ORDER BY d.name ASC`,
    ...ids,
  );
  return rows.map((d) => {
    const domainName = d.name.trim().toLowerCase();
    const expectedHostname = `bookings.${domainName}`;
    return {
      domainId: d.id,
      domainName,
      expectedHostname,
      bookingsHostname: d.bookings_hostname?.trim().toLowerCase() || null,
      active: d.bookings_hostname?.trim().toLowerCase() === expectedHostname,
    };
  });
}

export async function activateBookingsSubdomainForUser(
  env: Env,
  user: SessionUser,
  domainId: number,
): Promise<BookingsSubdomainResult> {
  // Multi-tenant authorization: user must have access to at least one mailbox on this domain (or be admin).
  if (user.role !== 'admin') {
    const access = await accessibleMailboxes(env.DB, user);
    const ids = access.map((a) => a.mailboxId);
    if (!ids.length) throw forbidden('You do not have access to this domain.');
    const allowed = await first(
      env.DB,
      `SELECT 1 FROM mailboxes WHERE domain_id = ? AND id IN (${ids.map(() => '?').join(',')}) LIMIT 1`,
      domainId,
      ...ids,
    );
    if (!allowed) throw forbidden('You do not have access to this domain.');
  }
  return ensureBookingsSubdomain(env, domainId, { strict: true, force: true });
}
