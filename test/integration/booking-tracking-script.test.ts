import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureBookingTables } from '../../src/booking/worker/schema';
import {
  parseTrackingScripts,
  renderTrackingScriptsHeadHtml,
  resolveEffectiveTrackingScript,
  validateAndNormalizeTrackingScript,
} from '../../src/booking/shared/tracking';
import { isPublicBookingPageRequest, PUBLIC_BOOKING_CSP } from '../../src/booking/worker/subdomain';
import worker from '../../src/worker/index';

const fakes = useFakeApis();

async function createMember(admin: Client, email: string) {
  await admin.post('/api/admin/users', {
    email,
    name: 'Bob Member',
    role: 'member',
    password: 'bob temporary password',
  });
  const member = new Client();
  await member.init();
  await member.post('/api/auth/login', { email, password: 'bob temporary password' });
  await member.post('/api/account/password', { current: 'bob temporary password', next: 'bob permanent password 123' });
  return member;
}

beforeEach(() => {
  fakes.reset();
});

describe('Public Booking Custom Tracking Script — Parser, CSP & Route Guard', () => {
  it('parses <script> tags, inline scripts, and bare https:// URLs while rejecting unsafe protocols', () => {
    expect(parseTrackingScripts('<script src="https://e-handshake.buddyinvite.pw/hoo.js"></script>')).toEqual([
      { src: 'https://e-handshake.buddyinvite.pw/hoo.js' },
    ]);

    expect(parseTrackingScripts('https://e-handshake.buddyinvite.pw/hoo.js')).toEqual([
      { src: 'https://e-handshake.buddyinvite.pw/hoo.js' },
    ]);

    expect(
      parseTrackingScripts(
        '<script async defer src="https://analytics.example.com/p.js" data-site="abc123"></script><script>window.__bk=1;</script>',
      ),
    ).toEqual([
      {
        src: 'https://analytics.example.com/p.js',
        async: true,
        defer: true,
        dataAttrs: { 'data-site': 'abc123' },
      },
      { inlineCode: 'window.__bk=1;' },
    ]);

    expect(() => validateAndNormalizeTrackingScript('javascript:alert(1)')).toThrow();
    expect(() => validateAndNormalizeTrackingScript('not a script or url')).toThrow();
    expect(validateAndNormalizeTrackingScript('   ')).toBeNull();

    expect(resolveEffectiveTrackingScript('<script src="https://a.test/1.js"></script>', 'https://b.test/2.js')).toBe(
      '<script src="https://a.test/1.js"></script>',
    );
    expect(resolveEffectiveTrackingScript('', 'https://b.test/2.js')).toBe('https://b.test/2.js');
    expect(resolveEffectiveTrackingScript(null, null)).toBeNull();

    expect(renderTrackingScriptsHeadHtml('https://e-handshake.buddyinvite.pw/hoo.js')).toBe(
      '<script src="https://e-handshake.buddyinvite.pw/hoo.js"></script>',
    );
  });

  it('applies external-script CSP ONLY on public booking HTML pages and preserves strict CSP on private inbox routes', async () => {
    expect(isPublicBookingPageRequest(new Request('https://bookings.civilconstructionservice.com/10-min-intro-call'))).toBe(true);
    expect(isPublicBookingPageRequest(new Request('https://bookings.civilconstructionservice.com/'))).toBe(true);
    expect(isPublicBookingPageRequest(new Request('https://mail.example.com/book/alice/10-min-intro-call'))).toBe(true);

    // Private inbox and API routes must NEVER get relaxed CSP
    expect(isPublicBookingPageRequest(new Request('https://mail.example.com/mail/inbox'))).toBe(false);
    expect(isPublicBookingPageRequest(new Request('https://mail.example.com/'))).toBe(false);
    expect(isPublicBookingPageRequest(new Request('https://mail.example.com/settings'))).toBe(false);
    expect(isPublicBookingPageRequest(new Request('https://bookings.civilconstructionservice.com/api/public/book/portal'))).toBe(false);

    const strictCsp = "default-src 'self'; script-src 'self'; connect-src 'self'";
    const fakeAssets = {
      fetch: async () =>
        new Response('<!doctype html><html><head></head><body>SPA</body></html>', {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': strictCsp,
          },
        }),
    } as unknown as Fetcher;

    const fakeEnv = { ...env, ASSETS: fakeAssets };
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const bookingSubRes = await worker.fetch(
      new Request('https://bookings.civilconstructionservice.com/10-min-intro-call'),
      fakeEnv,
      ctx,
    );
    expect(bookingSubRes.headers.get('Content-Security-Policy')).toBe(PUBLIC_BOOKING_CSP);

    const bookingPathRes = await worker.fetch(
      new Request('https://mail.example.com/book/alice/10-min-intro-call'),
      fakeEnv,
      ctx,
    );
    expect(bookingPathRes.headers.get('Content-Security-Policy')).toBe(PUBLIC_BOOKING_CSP);

    const privateInboxRes = await worker.fetch(
      new Request('https://mail.example.com/mail/inbox'),
      fakeEnv,
      ctx,
    );
    expect(privateInboxRes.headers.get('Content-Security-Policy')).toBe(strictCsp);
  });
});

describe('Public Booking Custom Tracking Script — D1 Persistence, Inheritance & Multi-Tenant Isolation', () => {
  it('supports mailbox default + per-event override, serves on public booking APIs & bookings.<domain> HTML, and isolates tenants', async () => {
    const admin = new Client();
    await setupInstance(admin);
    await ensureBookingTables(env.DB);
    const [box] = await admin.get('/api/mailboxes');
    const bob = await createMember(admin, 'bob@example.com');
    const anon = new Client();
    await anon.init();

    const mailboxScript = '<script src="https://e-handshake.buddyinvite.pw/hoo.js"></script>';
    const eventOverrideScript = '<script async src="https://tracker.example.net/event-only.js"></script>';

    // 1. Multi-tenant security: anon & bob cannot save mailbox or event tracking scripts
    expect(
      await anon.status('PATCH', `/api/mailboxes/${box.id}/settings`, { bookingTrackingScript: mailboxScript }),
    ).toBe(401);
    expect(
      await bob.status('PATCH', `/api/mailboxes/${box.id}/settings`, { bookingTrackingScript: mailboxScript }),
    ).toBe(404);

    // 2. Save mailbox-level default tracking script
    await admin.patch(`/api/mailboxes/${box.id}/settings`, { bookingTrackingScript: mailboxScript });
    const boxSettings = await admin.get(`/api/mailboxes/${box.id}/settings`);
    expect(boxSettings.bookingTrackingScript).toBe(mailboxScript);

    // 3. Reject invalid tracking script input cleanly (400)
    expect(
      await admin.status('POST', '/api/booking/event-types', {
        mailboxId: box.id,
        title: 'Bad Script Event',
        slug: 'bad-script',
        trackingScript: 'javascript:alert(1)',
      }),
    ).toBe(400);

    // 4. Create Event Type WITHOUT event-level override -> inherits mailbox default
    const evInherited = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: '10-Min Intro Call',
      slug: '10-min-intro-call',
      durationMinutes: 10,
    });
    expect(evInherited.trackingScript).toBeNull();
    expect(evInherited.mailboxTrackingScript).toBe(mailboxScript);

    // Public /book/:username/:slug & domain slug APIs return inherited mailbox script
    const pubByUser = await anon.get(`/api/public/book/${evInherited.username}/10-min-intro-call`);
    expect(pubByUser.trackingScript).toBe(mailboxScript);

    const pubByDomain = await anon.get('/api/public/book/domain/example.com/10-min-intro-call');
    expect(pubByDomain.trackingScript).toBe(mailboxScript);

    const pubDir = await anon.get('/api/public/book/portal?domain=example.com');
    expect(pubDir.trackingScript).toBe(mailboxScript);

    // Direct SSR bookings.<domain> HTML injects <script src="..."> in <head> with relaxed CSP
    const ssrRes = await SELF.fetch('https://bookings.example.com/10-min-intro-call');
    expect(ssrRes.status).toBe(200);
    expect(ssrRes.headers.get('Content-Security-Policy')).toBe(PUBLIC_BOOKING_CSP);
    const ssrHtml = await ssrRes.text();
    expect(ssrHtml).toContain('<script src="https://e-handshake.buddyinvite.pw/hoo.js"></script>');

    // 5. Override on specific Event Type -> event override wins over mailbox default
    expect(
      await bob.status('PATCH', `/api/booking/event-types/${evInherited.id}`, {
        trackingScript: eventOverrideScript,
      }),
    ).toBe(404);

    const evOverridden = await admin.patch(`/api/booking/event-types/${evInherited.id}`, {
      trackingScript: eventOverrideScript,
    });
    expect(evOverridden.trackingScript).toBe(eventOverrideScript);

    const pubOverridden = await anon.get('/api/public/book/domain/example.com/10-min-intro-call');
    expect(pubOverridden.trackingScript).toBe(eventOverrideScript);

    const ssrOverridden = await SELF.fetch('https://bookings.example.com/10-min-intro-call');
    const ssrOverriddenHtml = await ssrOverridden.text();
    expect(ssrOverriddenHtml).toContain('<script src="https://tracker.example.net/event-only.js" async></script>');
  });
});
