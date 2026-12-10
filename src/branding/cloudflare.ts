// One-click Cloudflare Worker Route setup for direct-domain Booking & E-Sign links
// (e.g. https://company.com/book/* and https://company.com/sign/*) without touching the
// company's existing marketing website at https://company.com/.
import type { Env } from '../worker/env';
import type { AppSettings } from '../worker/db/settings';
import type { CfDnsRecord } from '../worker/cloudflare/dns';
import { badRequest } from '../worker/lib/errors';
import { getDomain, requireCf, requireWorker } from '../worker/services/domains';
import { upsertDomainBranding } from './service';
import type { DirectDomainRouteResult } from './shared/types';

interface WorkerRoute {
  id: string;
  pattern: string;
  script?: string;
}

const ROUTE_SUFFIXES = ['/book/*', '/sign/*', '/api/public/*', '/api/bimi/*', '/oi-assets/*'] as const;

export async function setupDirectDomainRoutes(
  env: Env,
  settings: AppSettings,
  domainId: number,
  rawHostname?: string,
): Promise<DirectDomainRouteResult> {
  const cf = await requireCf(env, settings);
  const { workerName } = requireWorker(settings);
  const d = await getDomain(env.DB, domainId);

  const cleaned = (rawHostname ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  const hostname = cleaned || d.name.toLowerCase();
  if (hostname !== d.name.toLowerCase() && !hostname.endsWith(`.${d.name.toLowerCase()}`)) {
    throw badRequest(`Hostname "${hostname}" must be "${d.name}" or a subdomain of "${d.name}".`);
  }
  if (!/^[a-z0-9.-]+$/i.test(hostname)) {
    throw badRequest('Invalid hostname.');
  }

  // 1. Inspect existing Worker Routes on this Cloudflare zone and create any missing path-only routes.
  const existingRoutes = await cf.get<WorkerRoute[]>(`/zones/${d.zone_id}/workers/routes`);
  const byPattern = new Map(existingRoutes.map((r) => [r.pattern.toLowerCase(), r]));

  const routes: DirectDomainRouteResult['routes'] = [];
  for (const suffix of ROUTE_SUFFIXES) {
    const pattern = `${hostname}${suffix}`;
    const existing = byPattern.get(pattern.toLowerCase());
    if (existing && existing.script === workerName) {
      routes.push({ pattern, status: 'exists' });
      continue;
    }
    if (existing) {
      await cf.request('PUT', `/zones/${d.zone_id}/workers/routes/${existing.id}`, {
        pattern,
        script: workerName,
      });
      routes.push({ pattern, status: 'created' });
    } else {
      await cf.request('POST', `/zones/${d.zone_id}/workers/routes`, {
        pattern,
        script: workerName,
      });
      routes.push({ pattern, status: 'created' });
    }
  }

  // 2. Check DNS records for this hostname so Worker Routes actually trigger on Cloudflare edge.
  const dnsRecords = await cf.paginate<CfDnsRecord>(
    `/zones/${d.zone_id}/dns_records?name=${encodeURIComponent(hostname)}`,
    50,
    1,
  );
  const webRecords = dnsRecords.filter((r) => r.type === 'A' || r.type === 'AAAA' || r.type === 'CNAME');
  let dnsMode: DirectDomainRouteResult['dnsMode'];
  let warning: string | undefined;

  if (webRecords.length === 0) {
    // No website DNS record exists on this hostname yet — create a proxied originless AAAA 100::
    // record so Cloudflare edge accepts HTTPS requests for /book/* and /sign/*.
    await cf.request('POST', `/zones/${d.zone_id}/dns_records`, {
      type: 'AAAA',
      name: hostname,
      content: '100::',
      proxied: true,
      comment: 'OpenInbox direct-domain booking & e-sign routes',
    });
    dnsMode = 'created_proxied';
  } else if (webRecords.some((r) => r.proxied)) {
    dnsMode = 'existing_proxied';
  } else {
    dnsMode = 'existing_dns_only';
    warning = `Worker routes are active, but ${hostname} is currently DNS-only (gray cloud) in Cloudflare DNS. Turn on Proxy (orange cloud) for ${hostname} in Cloudflare so /book/* and /sign/* links route to OpenInbox while keeping your main site working.`;
  }

  // 3. Save https://<hostname> as this domain's public_base_url so all Booking & E-Sign links use it immediately!
  const publicBaseUrl = `https://${hostname}`;
  await upsertDomainBranding(env.DB, d.id, { publicBaseUrl });

  return { hostname, publicBaseUrl, routes, dnsMode, ...(warning ? { warning } : {}) };
}
