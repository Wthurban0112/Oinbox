import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { useFakeApis } from '../helpers/fake';
import { ensureFolderTables } from '../../src/folders/schema';

const fakes = useFakeApis();

beforeEach(() => {
  fakes.reset();
});

describe('Custom Email Folders (src/folders/*)', () => {
  it('creates folders, moves threads out of Inbox while preserving Labels/Search/CRM, supports Move to Inbox, and safely resets threads on folder delete', async () => {
    const admin = new Client();
    await setupInstance(admin);
    await ensureFolderTables(env.DB);

    const [box] = await admin.get('/api/mailboxes');

    // Deliver two unread inbound threads (existing threads default to folder_id = NULL and appear in Inbox)
    await deliver(
      email({ from: 'Client One <c1@acme.test>', to: 'admin@example.com', subject: 'Invoice #1042', body: 'Please review invoice 1042.' }),
      { from: 'c1@acme.test', to: 'admin@example.com' },
    );
    await deliver(
      email({ from: 'Client Two <c2@acme.test>', to: 'admin@example.com', subject: 'General Hello', body: 'Just checking in.' }),
      { from: 'c2@acme.test', to: 'admin@example.com' },
    );

    const initialInbox = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(initialInbox.threads.length).toBe(2);
    const invoiceThread = initialInbox.threads.find((t: { subject: string }) => t.subject === 'Invoice #1042');
    expect(invoiceThread.folderId).toBeNull();

    // Attach an existing Label to verify Labels stay completely intact after moving into a Custom Folder
    const lbl = await admin.post(`/api/mailboxes/${box.id}/labels`, { name: 'zoho', color: 'blue' });
    await admin.post('/api/threads/actions', { threadIds: [invoiceThread.id], action: 'label', labelId: lbl.id });

    // Create a custom folder scoped to this mailbox
    const created = await admin.post('/api/folders', {
      name: 'Invoices',
      color: '#10b981',
      mailboxId: box.id,
    });
    expect(created.folder.name).toBe('Invoices');
    expect(created.folder.color).toBe('#10b981');

    // Move invoiceThread into the Invoices custom folder
    await admin.post('/api/folders/move', {
      threadIds: [invoiceThread.id],
      folderId: created.folder.id,
    });

    // Main Inbox now shows only the remaining thread, and Inbox unread count dropped to 1
    const inboxAfterMove = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(inboxAfterMove.threads.length).toBe(1);
    expect(inboxAfterMove.threads[0].subject).toBe('General Hello');

    const [boxAfterMove] = await admin.get('/api/mailboxes');
    expect(boxAfterMove.unread.inbox).toBe(1);

    // Custom folder contains the moved thread and reports unreadCount = 1
    const folderThreads = await admin.get(`/api/threads?mailbox=${box.id}&view=folder&folder=${encodeURIComponent(created.folder.id)}`);
    expect(folderThreads.threads.length).toBe(1);
    expect(folderThreads.threads[0].id).toBe(invoiceThread.id);
    expect(folderThreads.threads[0].folderId).toBe(created.folder.id);
    expect(folderThreads.threads[0].labels).toContain(lbl.id);

    const foldersAfterMove = await admin.get('/api/folders');
    expect(foldersAfterMove.folders[0].unreadCount).toBe(1);
    expect(foldersAfterMove.folders[0].threadCount).toBe(1);

    // Labels view, All Mail, Search, and CRM History still find the thread
    const labelView = await admin.get(`/api/threads?mailbox=${box.id}&view=label&label=${lbl.id}`);
    expect(labelView.threads.length).toBe(1);
    const searchRes = await admin.get(`/api/search?mailbox=${box.id}&q=1042`);
    expect(searchRes.threads.length).toBe(1);
    const crmRes = await admin.get('/api/crm/contact?email=c1@acme.test');
    expect(crmRes.history.threadCount).toBe(1);

    // Move back to Inbox resets folder_id = NULL
    await admin.post('/api/folders/move', { threadIds: [invoiceThread.id], folderId: null });
    const inboxRestored = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(inboxRestored.threads.length).toBe(2);

    // Move back into folder, then delete folder -> threads MUST move back to Inbox (never deleted!)
    await admin.post('/api/folders/move', { threadIds: [invoiceThread.id], folderId: created.folder.id });
    const delRes = await admin.del(`/api/folders/${encodeURIComponent(created.folder.id)}`);
    expect(delRes.ok).toBe(true);
    expect(delRes.movedBackToInbox).toBe(1);

    const inboxAfterDelete = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(inboxAfterDelete.threads.length).toBe(2);
    expect(inboxAfterDelete.threads.some((t: { id: number; folderId: string | null }) => t.id === invoiceThread.id && t.folderId === null)).toBe(true);
  });

  it('enforces multi-tenant isolation on custom folders', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');

    const { folder } = await admin.post('/api/folders', {
      name: 'VIP Clients',
      color: '#6366f1',
      mailboxId: box.id,
    });

    await admin.post('/api/admin/users', {
      name: 'Other User',
      email: 'other@example.com',
      password: 'Password1234!',
      role: 'member',
    });
    const other = new Client();
    await other.get('/api/auth/session');
    await other.post('/api/auth/login', { email: 'other@example.com', password: 'Password1234!' });
    await other.post('/api/account/password', { current: 'Password1234!', next: 'NewPassword1234!' });

    // Other user cannot see, query, or delete admin's folder
    const otherFolders = await other.get('/api/folders');
    expect(otherFolders.folders.length).toBe(0);

    const listRes = await other.request('GET', `/api/threads?mailbox=all&view=folder&folder=${encodeURIComponent(folder.id)}`);
    expect(listRes.status).toBe(404);

    const delRes = await other.request('DELETE', `/api/folders/${encodeURIComponent(folder.id)}`);
    expect(delRes.status).toBe(404);
  });

  it('auto-routes inbound emails by deterministic priority rules, supports mark_as_read, runs on existing Inbox, and enforces multi-tenant isolation', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');

    // Create two target folders
    const { folder: receipts } = await admin.post('/api/folders', {
      name: 'Receipts',
      color: '#10b981',
      mailboxId: box.id,
    });
    const { folder: invoices } = await admin.post('/api/folders', {
      name: 'Client Invoices',
      color: '#3b82f6',
      mailboxId: box.id,
    });

    // Deliver two pre-existing unfiled Inbox emails BEFORE rules exist
    await deliver(
      email({ from: 'Stripe Billing <billing@stripe.com>', to: 'admin@example.com', subject: 'Your receipt from Stripe', body: 'Receipt #9001' }),
      { from: 'billing@stripe.com', to: 'admin@example.com' },
    );
    await deliver(
      email({ from: 'Friend <friend@personal.test>', to: 'admin@example.com', subject: 'Coffee tomorrow?', body: 'Are you free at 10am?' }),
      { from: 'friend@personal.test', to: 'admin@example.com' },
    );

    // Create two priority-ordered rules:
    // Priority 0: sender_domain ends_with "@stripe.com" -> Receipts (mark_as_read = true)
    // Priority 1: body_or_subject contains "invoice" -> Client Invoices (mark_as_read = false)
    const { rule: stripeRule } = await admin.post('/api/folders/rules', {
      name: 'Stripe Receipts',
      mailboxId: box.id,
      folderId: receipts.id,
      matchField: 'sender_domain',
      matchOperator: 'ends_with',
      matchValue: '@stripe.com',
      markAsRead: true,
      priority: 0,
    });
    const { rule: invoiceRule } = await admin.post('/api/folders/rules', {
      name: 'Client Invoices',
      mailboxId: box.id,
      folderId: invoices.id,
      matchField: 'body_or_subject',
      matchOperator: 'contains',
      matchValue: 'invoice',
      markAsRead: false,
      priority: 1,
    });
    expect(stripeRule.id).toBeTruthy();
    expect(invoiceRule.id).toBeTruthy();

    // 1. Run Rules Now on existing unfiled Inbox threads
    const runRes = await admin.post('/api/folders/rules/run', {});
    expect(runRes.scanned).toBe(2);
    expect(runRes.filed).toBe(1);
    expect(runRes.markedRead).toBe(1);

    const inboxAfterRun = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(inboxAfterRun.threads.length).toBe(1);
    expect(inboxAfterRun.threads[0].subject).toBe('Coffee tomorrow?');

    const receiptsAfterRun = await admin.get(`/api/threads?mailbox=${box.id}&view=folder&folder=${encodeURIComponent(receipts.id)}`);
    expect(receiptsAfterRun.threads.length).toBe(1);
    expect(receiptsAfterRun.threads[0].unreadCount).toBe(0);

    // 2. Inbound auto-routing (priority 0 wins over priority 1 when both match!)
    await deliver(
      email({ from: 'Stripe Invoices <invoices@stripe.com>', to: 'admin@example.com', subject: 'Your Stripe Invoice #55', body: 'Attached invoice.' }),
      { from: 'invoices@stripe.com', to: 'admin@example.com' },
    );
    await deliver(
      email({ from: 'Acme AP <ap@clientcorp.test>', to: 'admin@example.com', subject: 'Q4 Statement', body: 'Please pay this invoice by Friday.' }),
      { from: 'ap@clientcorp.test', to: 'admin@example.com' },
    );
    await deliver(
      email({ from: 'Lead <lead@newco.test>', to: 'admin@example.com', subject: 'Partnership chat', body: 'Would love to connect.' }),
      { from: 'lead@newco.test', to: 'admin@example.com' },
    );

    // Stripe email went to Receipts (priority 0) & auto-marked read
    const receiptsNow = await admin.get(`/api/threads?mailbox=${box.id}&view=folder&folder=${encodeURIComponent(receipts.id)}`);
    expect(receiptsNow.threads.length).toBe(2);
    expect(receiptsNow.threads.every((t: { unreadCount: number }) => t.unreadCount === 0)).toBe(true);

    // ClientCorp invoice went to Client Invoices (unread = 1)
    const invoicesNow = await admin.get(`/api/threads?mailbox=${box.id}&view=folder&folder=${encodeURIComponent(invoices.id)}`);
    expect(invoicesNow.threads.length).toBe(1);
    expect(invoicesNow.threads[0].unreadCount).toBe(1);

    // Unmatched lead email landed normally in Inbox alongside Coffee tomorrow
    const inboxFinal = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(inboxFinal.threads.length).toBe(2);

    // Existing CRM contact history still sees the routed sender normally
    const crm = await admin.get('/api/crm/contact?email=ap@clientcorp.test');
    expect(crm.history.threadCount).toBe(1);

    // 3. Pause a rule via PATCH and confirm multi-tenant isolation
    await admin.patch(`/api/folders/rules/${encodeURIComponent(invoiceRule.id)}`, { isActive: false });
    const listedRules = await admin.get('/api/folders/rules');
    expect(listedRules.rules.find((r: { id: string }) => r.id === invoiceRule.id).isActive).toBe(false);

    await admin.post('/api/admin/users', {
      name: 'Second User',
      email: 'second@example.com',
      password: 'Password1234!',
      role: 'member',
    });
    const other = new Client();
    await other.get('/api/auth/session');
    await other.post('/api/auth/login', { email: 'second@example.com', password: 'Password1234!' });
    await other.post('/api/account/password', { current: 'Password1234!', next: 'NewPassword1234!' });

    const otherRules = await other.get('/api/folders/rules');
    expect(otherRules.rules.length).toBe(0);
    const forbiddenDel = await other.request('DELETE', `/api/folders/rules/${encodeURIComponent(stripeRule.id)}`);
    expect(forbiddenDel.status).toBe(404);
  });

  it('creates a one-click quick sender/domain rule with inline folder creation, moves existing Inbox matches immediately, and auto-routes future mail', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');

    // Deliver 2 emails from vendor.test and 1 unrelated email
    await deliver(
      email({ from: 'Billing <billing@vendor.test>', to: 'admin@example.com', subject: 'Jan Invoice', body: 'Amount due.' }),
      { from: 'billing@vendor.test', to: 'admin@example.com' },
    );
    await deliver(
      email({ from: 'Support <support@vendor.test>', to: 'admin@example.com', subject: 'Account update', body: 'Updated.' }),
      { from: 'support@vendor.test', to: 'admin@example.com' },
    );
    await deliver(
      email({ from: 'VIP <ceo@client.test>', to: 'admin@example.com', subject: 'Strategy call', body: 'Let us chat.' }),
      { from: 'ceo@client.test', to: 'admin@example.com' },
    );

    const inboxBefore = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(inboxBefore.threads.length).toBe(3);
    const billingThread = inboxBefore.threads.find((t: { subject: string }) => t.subject === 'Jan Invoice');

    // One-click quick rule: Entire Domain (@vendor.test) -> inline new folder "Vendor Mail" + markAsRead + moveExisting
    const res = await admin.post('/api/folders/rules/quick', {
      threadId: billingThread.id,
      senderEmail: 'billing@vendor.test',
      matchType: 'entire_domain',
      newFolderName: 'Vendor Mail',
      newFolderColor: '#8b5cf6',
      markAsRead: true,
      moveExisting: true,
    });
    expect(res.folder.name).toBe('Vendor Mail');
    expect(res.rule.matchField).toBe('sender_domain');
    expect(res.rule.matchValue).toBe('@vendor.test');
    expect(res.movedCount).toBe(2);

    // Inbox now only has the unrelated email
    const inboxAfter = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    expect(inboxAfter.threads.length).toBe(1);
    expect(inboxAfter.threads[0].subject).toBe('Strategy call');

    // Both vendor emails are filed in "Vendor Mail" and marked read
    const vendorFolderThreads = await admin.get(`/api/threads?mailbox=${box.id}&view=folder&folder=${encodeURIComponent(res.folder.id)}`);
    expect(vendorFolderThreads.threads.length).toBe(2);
    expect(vendorFolderThreads.threads.every((t: { unreadCount: number }) => t.unreadCount === 0)).toBe(true);

    // Future inbound email from another address @vendor.test auto-files into Vendor Mail automatically
    await deliver(
      email({ from: 'Notices <notices@vendor.test>', to: 'admin@example.com', subject: 'Feb Statement', body: 'New statement.' }),
      { from: 'notices@vendor.test', to: 'admin@example.com' },
    );
    const vendorFolderAfterFuture = await admin.get(`/api/threads?mailbox=${box.id}&view=folder&folder=${encodeURIComponent(res.folder.id)}`);
    expect(vendorFolderAfterFuture.threads.length).toBe(3);
    expect(vendorFolderAfterFuture.threads.every((t: { unreadCount: number }) => t.unreadCount === 0)).toBe(true);

    // Multi-tenant isolation: another user cannot run quick rule on admin's thread
    await admin.post('/api/admin/users', {
      name: 'Other Member',
      email: 'other3@example.com',
      password: 'Password1234!',
      role: 'member',
    });
    const other = new Client();
    await other.get('/api/auth/session');
    await other.post('/api/auth/login', { email: 'other3@example.com', password: 'Password1234!' });
    await other.post('/api/account/password', { current: 'Password1234!', next: 'NewPassword1234!' });

    const forbidden = await other.request('POST', '/api/folders/rules/quick', {
      threadId: billingThread.id,
      senderEmail: 'billing@vendor.test',
      matchType: 'exact_email',
      newFolderName: 'Stolen',
    });
    expect(forbidden.status).toBe(404);
  });
});
