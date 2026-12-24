// Hostname detection & direct-Worker fallback handler for custom `bookings.<domain>` subdomains.
// On Cloudflare Workers with Static Assets, browsers receive the SPA (which detects `bookings.*`
// in App.tsx and fetches `/api/public/book/portal` & `/api/public/book/domain/:domain/:slug`).
// When requests hit worker.fetch directly (e.g., server-rendered checks or Worker-first tests),
// this handler serves clean branded HTML without requiring login.
import type { Env } from '../../worker/env';
import { ensureMigrated } from '../../worker/db/migrate';
import { escapeHtml } from '../../worker/mail/html';
import { BOOKING_LOCATION_LABELS } from '../shared/types';
import { descriptionHtmlToPlainText } from '../shared/description';
import { renderTrackingScriptsHeadHtml } from '../shared/tracking';
import {
  getPublicBookingByCancelToken,
  getPublicBookingDirectory,
  getPublicEventTypeByDomainSlug,
} from './service';

// Relaxed CSP used ONLY on unauthenticated public booking pages (/book/* and bookings.<domain>/*)
// so host-configured external analytics/tracking scripts execute cleanly without blocking.
export const PUBLIC_BOOKING_CSP =
  "default-src 'self' https: http: data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https: http:; style-src 'self' 'unsafe-inline' https: http:; img-src 'self' data: blob: https: http:; font-src 'self' data: https: http:; connect-src 'self' https: http: wss: ws:; frame-src 'self' https: http:; object-src 'none'; base-uri 'self'; form-action 'self' https: http:; frame-ancestors 'none'; upgrade-insecure-requests";

export function extractBookingsSubdomain(hostname: string): string | null {
  const clean = hostname.split(':')[0].trim().toLowerCase();
  if (!clean.startsWith('bookings.')) return null;
  const domain = clean.slice('bookings.'.length);
  if (!domain || !domain.includes('.')) return null;
  return domain;
}

export function isPublicBookingPageRequest(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const url = new URL(request.url);
  const path = url.pathname;
  if (path.startsWith('/api/') || path.startsWith('/oi-assets/') || path.startsWith('/assets/')) {
    return false;
  }
  return extractBookingsSubdomain(url.hostname) !== null || path.startsWith('/book/');
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': PUBLIC_BOOKING_CSP,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function renderShell(
  title: string,
  brandName: string,
  brandLogoUrl: string | null,
  content: string,
  trackingScript?: string | null,
): string {
  const logoHtml = brandLogoUrl
    ? `<img src="${escapeHtml(brandLogoUrl)}" alt="${escapeHtml(brandName)}" style="height:32px;max-width:180px;object-fit:contain;border-radius:6px" />`
    : '';
  const trackingHtml = renderTrackingScriptsHeadHtml(trackingScript);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;line-height:1.5}
    .wrap{max-width:760px;margin:0 auto;padding:32px 16px}
    .hdr{display:flex;align-items:center;gap:12px;margin-bottom:24px;font-weight:600;font-size:16px}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;margin-bottom:14px}
    a.btn{display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px;font-size:13px;font-weight:600}
    .muted{color:#475569;font-size:14px}
  </style>${trackingHtml ? `\n  ${trackingHtml}` : ''}
</head>
<body>
  <div class="wrap">
    <div class="hdr">${logoHtml}<span>${escapeHtml(brandName)}</span></div>
    ${content}
  </div>
</body>
</html>`;
}

export async function handleBookingsSubdomainRequest(request: Request, env: Env): Promise<Response | null> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const url = new URL(request.url);
  const domain = extractBookingsSubdomain(url.hostname);
  if (!domain) return null;

  const path = url.pathname;
  if (path.startsWith('/api/') || path.startsWith('/oi-assets/') || path.startsWith('/assets/')) {
    return null;
  }

  await ensureMigrated(env.DB);
  const segments = path.split('/').filter(Boolean).map((s) => decodeURIComponent(s));

  // GET / -> Public Booking Directory for this domain
  if (segments.length === 0) {
    try {
      const dir = await getPublicBookingDirectory(env, domain);
      const cards = dir.eventTypes.length
        ? dir.eventTypes
            .map((et) => {
              const summary = descriptionHtmlToPlainText(et.description).slice(0, 180);
              return `<div class="card">
                <h2 style="margin:0 0 6px 0;font-size:16px">${escapeHtml(et.title)}</h2>
                <div class="muted">${et.durationMinutes} min · ${escapeHtml(et.locationValue || BOOKING_LOCATION_LABELS[et.locationType])} · Host: ${escapeHtml(et.hostName)}</div>
                ${summary ? `<p class="muted" style="margin:10px 0 12px 0">${escapeHtml(summary)}</p>` : '<div style="height:10px"></div>'}
                <a class="btn" href="/${encodeURIComponent(et.slug)}">Book a Time</a>
              </div>`;
            })
            .join('')
        : '<div class="card"><p class="muted" style="margin:0">No active booking event types are currently published for this domain.</p></div>';
      return htmlResponse(
        renderShell(
          `${dir.brandName} · Bookings`,
          dir.brandName,
          dir.brandLogoUrl,
          `<h1 style="margin:0 0 16px 0;font-size:22px">Schedule a Meeting</h1>${cards}`,
          dir.trackingScript,
        ),
      );
    } catch {
      return htmlResponse(renderShell('Booking Portal Unavailable', domain, null, '<div class="card"><p class="muted">No booking portal found for this domain.</p></div>'), 404);
    }
  }

  // GET /cancel/:token or /book/cancel/:token
  if ((segments[0] === 'cancel' && segments[1]) || (segments[0] === 'book' && segments[1] === 'cancel' && segments[2])) {
    const token = segments[0] === 'cancel' ? segments[1] : segments[2];
    try {
      const info = await getPublicBookingByCancelToken(env, token);
      const brand = info.brandName || info.instanceName;
      return htmlResponse(
        renderShell(
          `Cancel ${info.eventTypeTitle} · ${brand}`,
          brand,
          info.brandLogoUrl ?? null,
          `<div class="card"><h1 style="margin:0 0 8px 0;font-size:18px">Cancel Booking: ${escapeHtml(info.eventTypeTitle)}</h1><p class="muted">Host: ${escapeHtml(info.hostName)} · Guest: ${escapeHtml(info.guestName)} · Status: ${escapeHtml(info.status)}</p></div>`,
        ),
      );
    } catch {
      return htmlResponse(renderShell('Booking Not Found', domain, null, '<div class="card"><p class="muted">This cancellation link is invalid.</p></div>'), 404);
    }
  }

  // GET /:slug, /:username/:slug, or /book/:username/:slug
  let username: string | undefined;
  let slug = '';
  if (segments[0] === 'book' && segments.length >= 3) {
    username = segments[1];
    slug = segments[2];
  } else if (segments.length === 1) {
    slug = segments[0];
  } else if (segments.length === 2) {
    username = segments[0];
    slug = segments[1];
  }

  if (slug) {
    try {
      const info = await getPublicEventTypeByDomainSlug(env, domain, slug, username);
      const brand = info.brandName || info.instanceName;
      const summary = descriptionHtmlToPlainText(info.description);
      return htmlResponse(
        renderShell(
          `${info.title} · ${brand}`,
          brand,
          info.brandLogoUrl ?? null,
          `<div class="card"><h1 style="margin:0 0 8px 0;font-size:20px">${escapeHtml(info.title)}</h1><p class="muted">${info.durationMinutes} min · ${escapeHtml(info.locationValue || BOOKING_LOCATION_LABELS[info.locationType])} · Host: ${escapeHtml(info.hostName)}</p>${summary ? `<p class="muted">${escapeHtml(summary)}</p>` : ''}</div>`,
          info.trackingScript,
        ),
      );
    } catch {
      return htmlResponse(renderShell('Booking Page Not Found', domain, null, '<div class="card"><p class="muted">This booking link does not exist or is paused.</p></div>'), 404);
    }
  }

  return null;
}
