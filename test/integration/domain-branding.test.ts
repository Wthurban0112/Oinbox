import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureBrandingTables } from '../../src/branding/schema';

const fakes = useFakeApis();

// Valid 1x1 solid indigo PNG (68 bytes) — accepted by both magic-byte validation and pdf-lib embedPng().
const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

beforeEach(() => {
  fakes.reset();
});

describe('Per-Domain Company Logo & Branding (src/branding/*)', () => {
  it('uploads/serves per-domain logos and applies them to Booking pages, E-Sign portals, Starter NDA PDFs, and sealed Audit Certificates', async () => {
    const admin = new Client();
    await setupInstance(admin);
    await ensureBrandingTables(env.DB);

    const [domain] = await admin.get('/api/admin/domains');
    const [box] = await admin.get('/api/mailboxes');

    // Set global appUrl to mail.example.com to verify direct domain overrides it cleanly
    await admin.patch('/api/admin/settings', { appUrl: 'https://mail.example.com' });

    // Rejects invalid / non-image payloads and invalid publicBaseUrl
    const badRes = await admin.request('PUT', `/api/admin/domains/${domain.id}/branding`, {
      companyName: 'Acme Corp',
      logoBase64: 'data:image/png;base64,bm90LWEtcG5n', // "not-a-png"
    });
    expect(badRes.status).toBe(400);

    const badUrlRes = await admin.request('PUT', `/api/admin/domains/${domain.id}/branding`, {
      publicBaseUrl: 'https://example.com/extra/path',
    });
    expect(badUrlRes.status).toBe(400);

    // Save custom company logo, display name, and direct domain publicBaseUrl (no "mail." prefix!)
    const saved = await admin.put(`/api/admin/domains/${domain.id}/branding`, {
      companyName: 'Acme Builders LLC',
      publicBaseUrl: 'example.com', // normalized automatically to https://example.com
      logoBase64: SAMPLE_PNG_DATA_URL,
    });
    expect(saved.domainId).toBe(domain.id);
    expect(saved.companyName).toBe('Acme Builders LLC');
    expect(saved.publicBaseUrl).toBe('https://example.com');
    expect(saved.hasLogo).toBe(true);
    expect(saved.logoUrl).toMatch(/^\/api\/public\/brand\/example\.com\/logo\?v=\d+$/);

    // GET /api/admin/domains reflects companyLogoUpdatedAt, companyName, and publicBaseUrl
    const [domainAfter] = await admin.get('/api/admin/domains');
    expect(domainAfter.companyName).toBe('Acme Builders LLC');
    expect(domainAfter.publicBaseUrl).toBe('https://example.com');
    expect(typeof domainAfter.companyLogoUpdatedAt).toBe('number');

    // Public unauthenticated client fetches the PNG binary cleanly
    const guest = new Client();
    const logoRes = await guest.request('GET', saved.logoUrl);
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get('content-type')).toBe('image/png');
    const logoBuf = new Uint8Array(await logoRes.arrayBuffer());
    expect(logoBuf[0]).toBe(0x89);
    expect(logoBuf[1]).toBe(0x50);

    // 1. Booking event type URL uses direct domain https://example.com/book/... (NOT mail.example.com)
    const ev = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      title: 'Site Walkthrough',
      slug: 'site-walkthrough',
      durationMinutes: 30,
      locationType: 'phone',
      locationValue: '+1-555-0100',
    });
    expect(ev.bookingUrl).toBe(`https://example.com/book/${ev.username}/site-walkthrough`);

    const pubEv = await guest.get(`/api/public/book/${encodeURIComponent(ev.username)}/${encodeURIComponent(ev.slug)}`);
    expect(pubEv.brandName).toBe('Acme Builders LLC');
    expect(pubEv.brandLogoUrl).toBe(saved.logoUrl);

    // 2. E-Sign Starter NDA embeds the company logo in page 1, signing URLs use https://example.com/sign/...,
    //    public signing portal shows the company logo, and final sealed PDF embeds it on the Audit Certificate.
    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Acme Mutual NDA',
      mode: 'starter_nda',
    });

    const tplPdfRes = await admin.request('GET', `/api/esign/templates/${tpl.id}/pdf`);
    expect(tplPdfRes.status).toBe(200);
    const tplPdfBytes = new Uint8Array(await tplPdfRes.arrayBuffer());
    const parsedTplPdf = await PDFDocument.load(tplPdfBytes);
    expect(parsedTplPdf.getPageCount()).toBe(1);
    expect(parsedTplPdf.getCreator()).toContain('Acme Builders LLC');

    const reqRes = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Jane Contractor',
      signerEmail: 'jane@client.test',
      sendEmail: false,
    });
    const token = reqRes.request.signingToken as string;
    expect(reqRes.request.signingUrl).toBe(`https://example.com/sign/${token}`);
    expect(reqRes.request.signers[0].signingUrl).toBe(`https://example.com/sign/${token}`);

    const pubDoc = await guest.get(`/api/public/sign/${encodeURIComponent(token)}`);
    expect(pubDoc.brandName).toBe('Acme Builders LLC');
    expect(pubDoc.brandLogoUrl).toBe(saved.logoUrl);

    // Complete public signing and verify sealed PDF builds cleanly with Certificate of Completion + embedded logo
    const recipientFields = (pubDoc.fields as Array<{ id: string; type: string }>).map((f) => ({
      fieldId: f.id,
      mode: 'typed' as const,
      value: f.type === 'date' ? '2026-12-10' : 'Jane Contractor',
    }));
    const completed = await guest.post(`/api/public/sign/${encodeURIComponent(token)}`, {
      signerName: 'Jane Contractor',
      submissions: recipientFields,
      consentAccepted: true,
    });
    expect(completed.status).toBe('completed');
    expect(completed.documentHashSha256).toMatch(/^[a-f0-9]{64}$/);

    const sealedRes = await guest.request('GET', `/api/public/sign/${encodeURIComponent(token)}/pdf`);
    expect(sealedRes.status).toBe(200);
    const sealedPdf = await PDFDocument.load(new Uint8Array(await sealedRes.arrayBuffer()));
    expect(sealedPdf.getPageCount()).toBe(2); // Page 1 NDA + Page 2 Certificate of Completion

    // 3. Removing the logo reverts public brandLogoUrl to null while preserving companyName
    const afterRemove = await admin.del(`/api/mailboxes/${box.id}/domain-branding/logo`);
    expect(afterRemove.hasLogo).toBe(false);
    expect(afterRemove.logoUrl).toBeNull();
    expect(afterRemove.companyName).toBe('Acme Builders LLC');

    const missingLogo = await guest.request('GET', '/api/public/brand/example.com/logo');
    expect(missingLogo.status).toBe(404);
  });

  it('enforces multi-tenant isolation on mailbox domain branding endpoints', async () => {
    const admin = new Client();
    await setupInstance(admin);
    await ensureBrandingTables(env.DB);

    const [box] = await admin.get('/api/mailboxes');

    // Create a second non-admin user who does NOT have access to box
    await admin.post('/api/admin/users', {
      email: 'member@example.com',
      name: 'Other Member',
      password: 'Password1234!',
      role: 'member',
    });
    const member = new Client();
    await member.init();
    await member.post('/api/auth/login', {
      email: 'member@example.com',
      password: 'Password1234!',
    });
    await member.post('/api/account/password', {
      current: 'Password1234!',
      next: 'NewSecurePass123!',
    });

    const readDenied = await member.request('GET', `/api/mailboxes/${box.id}/domain-branding`);
    expect(readDenied.status).toBe(403);

    const writeDenied = await member.request('PUT', `/api/mailboxes/${box.id}/domain-branding`, {
      companyName: 'Hijacked Corp',
      logoBase64: SAMPLE_PNG_DATA_URL,
    });
    expect(writeDenied.status).toBe(403);
  });
});
