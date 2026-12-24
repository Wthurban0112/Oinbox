import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import {
  bookingLinkToInsertHtml,
  filterQuickInsertCatalog,
  matchSlashQueryBeforeCursor,
  signatureLinkToInsertHtml,
  snippetToInsertHtml,
} from '../../src/composer/slash';
import type { ComposerQuickInsertCatalog } from '../../src/composer/types';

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

describe('Composer Quick-Insert — Slash Detection & Filtering Unit Tests', () => {
  it('triggers on / at line start or after whitespace and never triggers on URLs or mid-word slashes', () => {
    expect(matchSlashQueryBeforeCursor('/')).toEqual({ query: '', startOffset: 0 });
    expect(matchSlashQueryBeforeCursor('/book')).toEqual({ query: 'book', startOffset: 0 });
    expect(matchSlashQueryBeforeCursor('Hi there, /nda')).toEqual({ query: 'nda', startOffset: 10 });
    expect(matchSlashQueryBeforeCursor('See pricing:\n/price')).toEqual({ query: 'price', startOffset: 13 });
    expect(matchSlashQueryBeforeCursor('Hello\u00A0/poa')).toEqual({ query: 'poa', startOffset: 6 });

    // Must NOT trigger on URLs, paths, or mid-word slashes
    expect(matchSlashQueryBeforeCursor('')).toBeNull();
    expect(matchSlashQueryBeforeCursor('https://example.com')).toBeNull();
    expect(matchSlashQueryBeforeCursor('Visit https://bookings.acme.com/intro')).toBeNull();
    expect(matchSlashQueryBeforeCursor('http://localhost:8787/test')).toBeNull();
    expect(matchSlashQueryBeforeCursor('and/or')).toBeNull();
    expect(matchSlashQueryBeforeCursor('/nda signed already')).toBeNull();
    expect(matchSlashQueryBeforeCursor('/foo/bar')).toBeNull();
  });

  it('filters catalog across booking links, e-signature templates, and knowledge snippets', () => {
    const catalog: ComposerQuickInsertCatalog = {
      mailboxId: 1,
      bookingLinks: [
        {
          id: 10,
          mailboxId: 1,
          title: '15-Min Intro Call',
          slug: 'intro-call',
          durationMinutes: 15,
          bookingUrl: 'https://bookings.example.com/intro-call',
          senderMode: 'user',
          locationValue: 'Zoom',
        },
      ],
      signatureTemplates: [
        {
          id: null,
          starterKind: 'starter_nda',
          mailboxId: 1,
          title: 'Mutual Non-Disclosure Agreement',
          description: 'Standard NDA',
          fieldCount: 6,
        },
        {
          id: null,
          starterKind: 'starter_poa',
          mailboxId: 1,
          title: 'Power of Attorney (Limited Business POA)',
          description: 'Business POA',
          fieldCount: 9,
        },
      ],
      knowledgeSnippets: [
        {
          id: 'kb-1',
          mailboxId: '1',
          title: 'Pricing & Retainers',
          keywords: 'price, cost, quote, rate',
          content: 'Standard retainer starts at $2,500/mo.\n\nIncludes priority support.',
        },
      ],
    };

    expect(filterQuickInsertCatalog(catalog, '').flat).toHaveLength(4);
    expect(filterQuickInsertCatalog(catalog, 'book').bookingLinks).toHaveLength(1);
    expect(filterQuickInsertCatalog(catalog, 'book').knowledgeSnippets).toHaveLength(0);
    expect(filterQuickInsertCatalog(catalog, 'nda').signatureTemplates.map((t) => t.starterKind)).toEqual(['starter_nda']);
    expect(filterQuickInsertCatalog(catalog, 'poa').signatureTemplates.map((t) => t.starterKind)).toEqual(['starter_poa']);
    expect(filterQuickInsertCatalog(catalog, 'price').knowledgeSnippets).toHaveLength(1);
  });

  it('escapes HTML safely when formatting snippets and links for insertion', () => {
    expect(snippetToInsertHtml('Line 1 <script>x</script>\nLine 2\n\nSecond para')).toBe(
      '<p>Line 1 &lt;script&gt;x&lt;/script&gt;<br>Line 2</p><p>Second para</p>',
    );
    expect(bookingLinkToInsertHtml('Intro & Demo', 30, 'https://bookings.acme.com/intro')).toContain(
      'href="https://bookings.acme.com/intro"',
    );
    expect(signatureLinkToInsertHtml('Mutual NDA', 'https://mail.acme.com/sign/tok123')).toContain(
      'href="https://mail.acme.com/sign/tok123"',
    );
  });
});

describe('Composer Quick-Insert — Worker API, Multi-Tenant Isolation & CRM History', () => {
  it('scopes catalog strictly by user_id and mailbox_id, logs booking links, and generates live e-signature links without duplicate emails', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    const [box1] = await admin.get('/api/mailboxes');

    // Create a second mailbox under the same user to verify strict per-mailbox scoping
    const box2 = await admin.post('/api/admin/mailboxes', {
      domainId,
      localPart: 'sales',
      displayName: 'Sales Team',
      kind: 'shared',
    });
    const adminUser = await env.DB.prepare("SELECT id FROM users WHERE email = 'admin@example.com'").first<{ id: number }>();
    await env.DB.prepare('INSERT OR IGNORE INTO mailbox_members (mailbox_id, user_id, can_send) VALUES (?, ?, 1)')
      .bind(box2.id, adminUser!.id)
      .run();

    // Seed Booking Event Types across box1 (active + inactive) and box2 (active)
    const ev1 = await admin.post('/api/booking/event-types', {
      mailboxId: box1.id,
      title: '15-Min Discovery Call',
      slug: 'discovery-call',
      durationMinutes: 15,
      isActive: true,
    });
    const ev1Inactive = await admin.post('/api/booking/event-types', {
      mailboxId: box1.id,
      title: 'Archived Call',
      slug: 'archived-call',
      durationMinutes: 30,
      isActive: true,
    });
    await admin.patch(`/api/booking/event-types/${ev1Inactive.id}`, { isActive: false });

    await admin.post('/api/booking/event-types', {
      mailboxId: box2.id,
      title: 'Sales Enterprise Demo',
      slug: 'sales-demo',
      durationMinutes: 45,
      isActive: true,
    });

    // Seed Knowledge Snippets across box1 (active + inactive) and box2 (active)
    await admin.post(`/api/mailboxes/${box1.id}/knowledge`, {
      title: 'Pricing & Retainers',
      keywords: 'price, cost, quote',
      content: 'Retainers begin at $3,000/month with 30-day notice.',
      isActive: true,
    });
    await admin.post(`/api/mailboxes/${box1.id}/knowledge`, {
      title: 'Disabled Internal Note',
      keywords: 'internal',
      content: 'Should not appear in Quick Insert.',
      isActive: false,
    });
    await admin.post(`/api/mailboxes/${box2.id}/knowledge`, {
      title: 'Sales SLA',
      keywords: 'sla',
      content: '99.9% uptime SLA for enterprise tiers.',
      isActive: true,
    });

    // Seed a custom E-Signature template on box2 (must NOT leak into box1)
    await admin.post('/api/esign/templates', {
      mailboxId: box2.id,
      title: 'Enterprise MSA',
      mode: 'starter_nda',
    });

    // Save a CRM contact so Quick-Insert auto-fills full_name when only email is passed
    await admin.put('/api/crm/contact', {
      email: 'alex@clientcorp.test',
      fullName: 'Alex Rivera',
      company: 'ClientCorp',
    });

    const bob = await createMember(admin, 'bob@example.com');
    const anon = new Client();
    await anon.init();

    // 1. Auth & cross-tenant isolation (assertMailbox returns 404 to prevent mailbox ID enumeration)
    expect(await anon.status('GET', `/api/composer/quick-insert?mailboxId=${box1.id}`)).toBe(401);
    expect(await bob.status('GET', `/api/composer/quick-insert?mailboxId=${box1.id}`)).toBe(404);
    expect(
      await bob.status('POST', '/api/composer/quick-insert/booking-link', {
        mailboxId: box1.id,
        eventTypeId: ev1.id,
        recipients: [{ email: 'alex@clientcorp.test' }],
      }),
    ).toBe(404);
    expect(
      await bob.status('POST', '/api/composer/quick-insert/signature-link', {
        mailboxId: box1.id,
        starterKind: 'starter_nda',
        signerEmail: 'alex@clientcorp.test',
      }),
    ).toBe(404);

    // 2. Catalog for box1 only includes box1's active booking links, box1's templates (+ starters), and box1's active snippets
    const cat1 = (await admin.get(`/api/composer/quick-insert?mailboxId=${box1.id}`)) as ComposerQuickInsertCatalog;
    expect(cat1.mailboxId).toBe(box1.id);
    expect(cat1.bookingLinks.map((b) => b.title)).toEqual(['15-Min Discovery Call']);
    expect(cat1.knowledgeSnippets.map((s) => s.title)).toEqual(['Pricing & Retainers']);
    expect(cat1.signatureTemplates.map((t) => t.title)).not.toContain('Enterprise MSA');
    expect(cat1.signatureTemplates.map((t) => t.starterKind)).toEqual(expect.arrayContaining(['starter_nda', 'starter_poa']));

    // Catalog for box2 includes Enterprise MSA and Sales items, not box1 items
    const cat2 = (await admin.get(`/api/composer/quick-insert?mailboxId=${box2.id}`)) as ComposerQuickInsertCatalog;
    expect(cat2.bookingLinks.map((b) => b.title)).toEqual(['Sales Enterprise Demo']);
    expect(cat2.knowledgeSnippets.map((s) => s.title)).toEqual(['Sales SLA']);
    expect(cat2.signatureTemplates.map((t) => t.title)).toContain('Enterprise MSA');

    // 3. Log booking link insertion via Quick-Insert -> surfaces in CRM Sent Invites & Activity Center
    const bookLog = await admin.post('/api/composer/quick-insert/booking-link', {
      mailboxId: box1.id,
      eventTypeId: ev1.id,
      recipients: [{ email: 'alex@clientcorp.test' }],
    });
    expect(bookLog.ok).toBe(true);
    expect(bookLog.loggedRecipients).toBe(1);
    expect(bookLog.bookingUrl).toContain('discovery-call');

    // 4. Generate live E-Signature link via Quick-Insert using starter_poa -> no duplicate Resend email sent!
    const sentBefore = fakes.state.resend.emails.length;
    const sigRes = await admin.post('/api/composer/quick-insert/signature-link', {
      mailboxId: box1.id,
      starterKind: 'starter_poa',
      signerEmail: 'alex@clientcorp.test',
    });
    expect(sigRes.requestId).toBeGreaterThan(0);
    expect(sigRes.signerName).toBe('Alex Rivera'); // auto-resolved from crm_contacts!
    expect(sigRes.signerEmail).toBe('alex@clientcorp.test');
    expect(sigRes.signingPath).toMatch(/^\/sign\//);
    expect(sigRes.signingUrl).toContain('/sign/');
    expect(fakes.state.resend.emails.length).toBe(sentBefore); // No duplicate standalone email fired!

    // Public signing link returned by Quick-Insert actually resolves live!
    const token = sigRes.signingPath.replace(/^\/sign\//, '');
    const pubSign = await anon.get(`/api/public/sign/${token}`);
    expect(pubSign.signerEmail).toBe('alex@clientcorp.test');
    expect(pubSign.templateTitle).toContain('Power of Attorney');

    // 5. Verify CRM Contact Sidebar 360° History shows BOTH the inserted booking link & created document!
    const crmRes = await admin.get('/api/crm/contact?email=alex@clientcorp.test');
    expect(crmRes.history.sentInvites.some((inv: { eventTitle: string }) => inv.eventTitle === '15-Min Discovery Call')).toBe(true);
    expect(
      crmRes.history.documents.some((doc: { id: number; templateTitle: string }) => doc.id === sigRes.requestId && doc.templateTitle.includes('Power of Attorney')),
    ).toBe(true);

    // 6. Verify Activity Center logged both Quick-Insert actions
    const feed = await admin.get('/api/activity');
    expect(feed.items.some((i: { title: string }) => i.title.includes('Booking Link Inserted: 15-Min Discovery Call'))).toBe(true);
    expect(feed.items.some((i: { title: string }) => i.title.includes('Signing Link Created:'))).toBe(true);
  });
});
