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
});
