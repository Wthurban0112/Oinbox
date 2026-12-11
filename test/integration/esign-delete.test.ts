import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureEsignTables } from '../../src/esign/worker/schema';
import { ensureBookingTables } from '../../src/booking/worker/schema';
import { getPdfFile } from '../../src/esign/worker/storage';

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

describe('E-Signature document & template deletion', () => {
  it('deletes pending and completed contracts via /api/documents/:id and /api/esign/requests/:id, cleans up sealed PDFs without removing the template PDF, invalidates signing links, and enforces multi-tenant isolation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');
    await ensureEsignTables(env.DB);

    const bob = await createMember(admin, 'bob@example.com');

    // Create a starter NDA template
    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Mutual NDA',
      mode: 'starter_nda',
      governingLaw: 'State of Delaware, USA',
    });
    expect(tpl.id).toBeGreaterThan(0);

    const tplRow = await env.DB.prepare('SELECT file_key FROM signature_templates WHERE id = ?')
      .bind(tpl.id)
      .first<{ file_key: string }>();
    expect(tplRow?.file_key).toBeTruthy();

    // Create two requests: one stays pending, one gets completed/signed
    const pendingRes = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Pending Signer',
      signerEmail: 'pending@client.test',
      sendEmail: false,
    });
    const pendingReq = pendingRes.request;
    const pendingToken: string = pendingReq.signers[0].signingToken;

    const signedRes = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Signed Client',
      signerEmail: 'signed@client.test',
      sendEmail: false,
    });
    const signedReq = signedRes.request;
    const signedToken: string = signedReq.signers[0].signingToken;

    // Complete the second request via the public portal so a sealed PDF is stored
    const guest = new Client();
    const pubDoc = await guest.get(`/api/public/sign/${signedToken}`);
    expect(pubDoc.status).toBe('viewed');
    const completeRes = await guest.post(`/api/public/sign/${signedToken}`, {
      signerName: 'Signed Client',
      submissions: pubDoc.fields.map((f: { id: string; type: string }) => ({
        fieldId: f.id,
        mode: 'typed',
        value: f.type === 'date' ? '2026-12-10' : 'Signed Client',
      })),
      consentAccepted: true,
    });
    expect(completeRes.status).toBe('completed');

    const sealedRow = await env.DB.prepare('SELECT signed_file_key FROM signature_requests WHERE id = ?')
      .bind(signedReq.id)
      .first<{ signed_file_key: string | null }>();
    expect(sealedRow?.signed_file_key).toBeTruthy();
    expect(await getPdfFile(env, sealedRow!.signed_file_key!)).not.toBeNull();

    // Multi-tenant check: Bob cannot delete Admin's documents or template, and unauthenticated fails with 401
    expect(await bob.status('DELETE', `/api/documents/${pendingReq.id}`)).toBe(404);
    expect(await bob.status('DELETE', `/api/esign/requests/${signedReq.id}`)).toBe(404);
    expect(await bob.status('DELETE', `/api/documents/templates/${tpl.id}`)).toBe(404);
    const anon = new Client();
    await anon.init();
    expect(await anon.status('DELETE', `/api/documents/${pendingReq.id}`)).toBe(401);

    // Delete pending request via /api/documents/:id
    const delPending = await admin.del(`/api/documents/${pendingReq.id}`);
    expect(delPending.ok).toBe(true);

    // Public signing link is immediately invalidated with clean 404 message
    const afterPending = await guest.request('GET', `/api/public/sign/${pendingToken}`);
    expect(afterPending.status).toBe(404);
    const pendingErr = (await afterPending.json()) as { error?: { message?: string } };
    expect(pendingErr.error?.message).toContain('This document is no longer available');

    // Signer rows for deleted request are removed
    const leftoverSigners = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM signature_request_signers WHERE request_id = ?')
      .bind(pendingReq.id)
      .first<{ cnt: number }>();
    expect(leftoverSigners?.cnt).toBe(0);

    // Delete completed (signed) request via /api/esign/requests/:id
    const delSigned = await admin.del(`/api/esign/requests/${signedReq.id}`);
    expect(delSigned.ok).toBe(true);

    // Sealed PDF is deleted from R2/D1 storage, while parent template PDF remains intact
    expect(await getPdfFile(env, sealedRow!.signed_file_key!)).toBeNull();
    expect(await getPdfFile(env, tplRow!.file_key)).not.toBeNull();

    // Public signing link for completed contract is also invalidated
    const afterSigned = await guest.request('GET', `/api/public/sign/${signedToken}`);
    expect(afterSigned.status).toBe(404);
    const signedErr = (await afterSigned.json()) as { error?: { message?: string } };
    expect(signedErr.error?.message).toContain('This document is no longer available');

    // Dashboard request list is now empty
    const remaining = await admin.get('/api/esign/requests');
    expect(remaining.requests).toHaveLength(0);
  });

  it('deletes a template via /api/documents/templates/:id, removes template PDF + child sealed PDFs, and detaches booking event type references', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');
    await ensureEsignTables(env.DB);
    await ensureBookingTables(env.DB);

    const tpl = await admin.post('/api/esign/templates', {
      mailboxId: box.id,
      title: 'Client Intake Agreement',
      mode: 'starter_nda',
    });
    const tplRow = await env.DB.prepare('SELECT file_key FROM signature_templates WHERE id = ?')
      .bind(tpl.id)
      .first<{ file_key: string }>();
    expect(tplRow?.file_key).toBeTruthy();

    // Link template to a booking event type
    const et = await admin.post('/api/booking/event-types', {
      mailboxId: box.id,
      slug: 'intake-call',
      title: 'Intake Call',
      durationMinutes: 30,
      locationType: 'custom_link',
      locationValue: 'https://meet.example.com/intake',
      linkedSignatureTemplateId: String(tpl.id),
    });
    expect(et.linkedSignatureTemplateId).toBe(String(tpl.id));

    // Create & sign a request under this template so a child sealed PDF exists
    const reqRes = await admin.post('/api/esign/requests', {
      templateId: tpl.id,
      mailboxId: box.id,
      signerName: 'Jane Client',
      signerEmail: 'jane@client.test',
      sendEmail: false,
    });
    const token: string = reqRes.request.signers[0].signingToken;
    const guest = new Client();
    const pubDoc = await guest.get(`/api/public/sign/${token}`);
    await guest.post(`/api/public/sign/${token}`, {
      signerName: 'Jane Client',
      submissions: pubDoc.fields.map((f: { id: string; type: string }) => ({
        fieldId: f.id,
        mode: 'typed',
        value: f.type === 'date' ? '2026-12-10' : 'Jane Client',
      })),
      consentAccepted: true,
    });
    const childRow = await env.DB.prepare('SELECT signed_file_key FROM signature_requests WHERE id = ?')
      .bind(reqRes.request.id)
      .first<{ signed_file_key: string | null }>();
    expect(childRow?.signed_file_key).toBeTruthy();

    // Delete the template via /api/documents/templates/:id
    const res = await admin.del(`/api/documents/templates/${tpl.id}`);
    expect(res.ok).toBe(true);

    // Template PDF and child sealed PDF are both removed
    expect(await getPdfFile(env, tplRow!.file_key)).toBeNull();
    expect(await getPdfFile(env, childRow!.signed_file_key!)).toBeNull();

    // Template, child request, and child signer rows are all removed
    expect((await admin.get('/api/esign/templates')).templates).toHaveLength(0);
    expect((await admin.get('/api/esign/requests')).requests).toHaveLength(0);
    const signerCount = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM signature_request_signers WHERE request_id = ?')
      .bind(reqRes.request.id)
      .first<{ cnt: number }>();
    expect(signerCount?.cnt).toBe(0);

    // Booking event type's linked_signature_template_id is safely cleared
    const etRow = await env.DB.prepare('SELECT linked_signature_template_id FROM booking_event_types WHERE id = ?')
      .bind(et.id)
      .first<{ linked_signature_template_id: string | null }>();
    expect(etRow?.linked_signature_template_id).toBeNull();

    // Signing link returns clean 404
    const afterDel = await guest.request('GET', `/api/public/sign/${token}`);
    expect(afterDel.status).toBe(404);
  });
});
