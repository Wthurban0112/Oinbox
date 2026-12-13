import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureEsignTables } from '../../src/esign/worker/schema';
import type { SignatureField } from '../../src/esign/shared/types';

const fakes = useFakeApis();

async function connectResend(admin: Client, domainId: number) {
  await admin.post('/api/admin/providers', { type: 'resend', name: 'Resend', config: { apiKey: 're_test_key' } });
  for (let i = 0; i < 5; i++) {
    const r = await admin.post(`/api/admin/domains/${domainId}/setup`);
    if (r.done) break;
  }
}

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

describe('Built-In Power of Attorney (POA) Starter Template', () => {
  it('generates a 2-page branded POA PDF with pre-mapped coordinates, seeds idempotently without duplicates, seals two-party signatures cleanly, and enforces multi-tenant isolation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');
    await ensureEsignTables(env.DB);

    const bob = await createMember(admin, 'bob@example.com');

    // Unauthenticated requests are rejected with 401
    const anon = new Client();
    await anon.init();
    expect(await anon.status('POST', '/api/esign/templates/starter', { kind: 'starter_poa', mailboxId: box.id })).toBe(401);

    // Multi-tenant check: Bob cannot provision a POA starter template on Admin's mailbox
    const bobAttempt = await bob.status('POST', '/api/esign/templates/starter', { kind: 'starter_poa', mailboxId: box.id });
    expect([403, 404]).toContain(bobAttempt);

    // First call creates the POA template (201, created: true)
    const firstRes = await admin.request('POST', '/api/esign/templates/starter', {
      kind: 'starter_poa',
      mailboxId: box.id,
      governingLaw: 'State of Texas, USA',
    });
    expect(firstRes.status).toBe(201);
    const firstBody = (await firstRes.json()) as {
      template: { id: number; title: string; fields: SignatureField[]; pdfUrl: string };
      created: boolean;
    };
    expect(firstBody.created).toBe(true);
    expect(firstBody.template.title).toBe('Power of Attorney (POA)');

    // Second call (including via /api/documents/templates/starter alias) reuses the exact same template without duplicating
    const secondRes = await admin.request('POST', '/api/documents/templates/starter', {
      kind: 'starter_poa',
      mailboxId: box.id,
    });
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as { template: { id: number }; created: boolean };
    expect(secondBody.created).toBe(false);
    expect(secondBody.template.id).toBe(firstBody.template.id);

    const allTemplates = await admin.get('/api/esign/templates');
    expect(allTemplates.templates).toHaveLength(1);
    expect((await bob.get('/api/esign/templates')).templates).toHaveLength(0);

    // Verify all required POA fields are pre-mapped with valid normalized coordinates
    const labels = firstBody.template.fields.map((f) => f.label);
    for (const expectedLabel of [
      'Principal Name',
      'Agent Name',
      'Scope of Authority',
      'Governing State',
      'Effective Date',
      'Principal Initials',
      'Principal Signature',
      'Principal Date',
      'Agent Signature',
      'Witness Signature',
    ]) {
      expect(labels).toContain(expectedLabel);
    }
    for (const f of firstBody.template.fields) {
      expect(f.page === 1 || f.page === 2).toBe(true);
      expect(f.x).toBeGreaterThanOrEqual(0);
      expect(f.y).toBeGreaterThanOrEqual(0);
      expect(f.x + f.width).toBeLessThanOrEqual(1);
      expect(f.y + f.height).toBeLessThanOrEqual(1);
    }

    // Verify the generated PDF is a valid 2-page PDF
    const pdfRes = await admin.request('GET', firstBody.template.pdfUrl);
    expect(pdfRes.status).toBe(200);
    const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
    const parsedPdf = await PDFDocument.load(pdfBytes);
    expect(parsedPdf.getPageCount()).toBe(2);

    // Send a two-party POA (Principal = Party B, Agent = Party A countersigner) and complete signing end-to-end
    const reqRes = await admin.post('/api/esign/requests', {
      templateId: firstBody.template.id,
      mailboxId: box.id,
      signerName: 'Alice Principal',
      signerEmail: 'alice@principal.test',
      countersignerName: 'Frank Agent',
      countersignerEmail: 'frank@agent.test',
      signingOrder: 'recipient_first',
      sendEmail: false,
    });
    const signers = reqRes.request.signers as Array<{ role: string; signingToken: string }>;
    const principalToken = signers.find((s) => s.role === 'recipient')!.signingToken;
    const agentToken = signers.find((s) => s.role === 'sender')!.signingToken;

    const guest = new Client();
    const principalView = await guest.get(`/api/public/sign/${principalToken}`);
    expect(principalView.fields.some((f: SignatureField) => f.label === 'Scope of Authority')).toBe(true);
    expect(principalView.fields.some((f: SignatureField) => f.label === 'Principal Signature')).toBe(true);

    const step1 = await guest.post(`/api/public/sign/${principalToken}`, {
      signerName: 'Alice Principal',
      submissions: principalView.fields.map((f: SignatureField) => ({
        fieldId: f.id,
        mode: 'typed',
        value:
          f.label === 'Scope of Authority'
            ? 'Authorized to execute commercial vendor agreements, submit municipal construction permit filings, and manage project escrow disbursements up to $50,000.'
            : f.label === 'Governing State'
              ? 'State of Texas'
              : f.type === 'date'
                ? '2026-12-15'
                : f.type === 'initials'
                  ? 'AP'
                  : 'Alice Principal',
      })),
      consentAccepted: true,
    });
    expect(step1.status).toBe('awaiting_countersign');

    // Agent countersigns on Page 2
    const agentView = await guest.get(`/api/public/sign/${agentToken}`);
    expect(agentView.fields.some((f: SignatureField) => f.label === 'Agent Signature')).toBe(true);

    const step2 = await guest.post(`/api/public/sign/${agentToken}`, {
      signerName: 'Frank Agent',
      submissions: agentView.fields.map((f: SignatureField) => ({
        fieldId: f.id,
        mode: 'typed',
        value: f.required ? (f.type === 'date' ? '2026-12-15' : 'Frank Agent') : '',
      })),
      consentAccepted: true,
    });
    expect(step2.status).toBe('completed');
    expect(step2.documentHashSha256).toMatch(/^[a-f0-9]{64}$/);

    // Final sealed PDF has 3 pages (2 POA pages + 1 SHA-256 Certificate of Completion)
    const sealedRes = await admin.request('GET', `/api/esign/requests/${reqRes.request.id}/pdf?variant=signed`);
    expect(sealedRes.status).toBe(200);
    const sealedPdf = await PDFDocument.load(new Uint8Array(await sealedRes.arrayBuffer()));
    expect(sealedPdf.getPageCount()).toBe(3);
  });

  it('supports direct template creation with mode="starter_poa"', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');
    await ensureEsignTables(env.DB);

    const customPoa = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Project Permit Power of Attorney',
      description: 'Custom POA for municipal permit filings.',
      mode: 'starter_poa',
      governingLaw: 'State of California, USA',
    });
    expect(customPoa.title).toBe('Project Permit Power of Attorney');
    expect(customPoa.fields.length).toBeGreaterThanOrEqual(14);
  });
});
