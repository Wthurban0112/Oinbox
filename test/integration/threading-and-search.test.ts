import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { ensureFolderTables } from '../../src/folders/schema';

const fakes = useFakeApis();

async function connectResend(admin: Client, domainId: number) {
  await admin.post('/api/admin/providers', { type: 'resend', name: 'Resend', config: { apiKey: 're_test_key' } });
  for (let i = 0; i < 5; i++) {
    const r = await admin.post(`/api/admin/domains/${domainId}/setup`);
    if (r.done) break;
  }
}

beforeEach(() => {
  fakes.reset();
});

describe('Participant-aware inbound threading & global email search', () => {
  it('never merges emails from different senders sharing the same subject, while still threading RFC replies and same-participant follow-ups', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    const [box] = await admin.get('/api/mailboxes');

    // 1. Alice sends "Quote" -> Thread 1
    await deliver(
      email({
        from: 'Alice Smith <alice@acme.test>',
        to: 'admin@example.com',
        subject: 'Quote',
        messageId: 'alice-1@acme.test',
        body: 'Hi, can you send a quote for site prep?',
      }),
      { from: 'alice@acme.test', to: 'admin@example.com' },
    );

    const afterAlice = await admin.get('/api/threads?mailbox=all&view=inbox');
    expect(afterAlice.threads).toHaveLength(1);
    const aliceThreadId = afterAlice.threads[0].id;
    const aliceDetail = await admin.get(`/api/threads/${aliceThreadId}`);

    // 2. Host replies to Alice -> puts admin@example.com into Thread 1's participants & messages!
    const replyDraft = await admin.post('/api/drafts', {
      mailboxId: box.id,
      from: box.address,
      to: [{ name: 'Alice Smith', address: 'alice@acme.test' }],
      subject: 'Re: Quote',
      html: '<p>Sure, sending over shortly.</p>',
      text: 'Sure, sending over shortly.',
      replyToMessageId: aliceDetail.messages[0].id,
    });
    await admin.post(`/api/drafts/${replyDraft.id}/send`, {});

    // 3. Bob (completely different sender) emails admin@example.com with exact same subject "Quote" (no In-Reply-To)
    await deliver(
      email({
        from: 'Bob Jones <bob@rival.test>',
        to: 'admin@example.com',
        subject: 'Quote',
        messageId: 'bob-1@rival.test',
        body: 'Looking for a quote on roofing.',
      }),
      { from: 'bob@rival.test', to: 'admin@example.com' },
    );

    // 4. Charlie sends "Re: Quote" (no In-Reply-To) -> MUST also create a 3rd separate thread!
    await deliver(
      email({
        from: 'Charlie <charlie@third.test>',
        to: 'admin@example.com',
        subject: 'Re: Quote',
        messageId: 'charlie-1@third.test',
        body: 'Separate inquiry about a quote.',
      }),
      { from: 'charlie@third.test', to: 'admin@example.com' },
    );

    const inboxAfterThree = await admin.get('/api/threads?mailbox=all&view=inbox');
    expect(inboxAfterThree.threads).toHaveLength(3);

    // 5. Alice sends a follow-up "Re: Quote" WITHOUT In-Reply-To -> MUST thread into Alice's thread!
    await deliver(
      email({
        from: 'Alice Smith <alice@acme.test>',
        to: 'admin@example.com',
        subject: 'Re: Quote',
        messageId: 'alice-2@acme.test',
        body: 'Just checking in on that quote.',
      }),
      { from: 'alice@acme.test', to: 'admin@example.com' },
    );

    // 6. Dave replies WITH In-Reply-To pointing to Alice's message -> 1st priority RFC header match threads into Alice's thread!
    await deliver(
      email({
        from: 'Dave Partner <dave@partner.test>',
        to: 'admin@example.com',
        subject: 'Re: Quote',
        messageId: 'dave-1@partner.test',
        inReplyTo: 'alice-1@acme.test',
        body: 'Looping myself in on Alice quote.',
      }),
      { from: 'dave@partner.test', to: 'admin@example.com' },
    );

    const inboxAfterFollowups = await admin.get('/api/threads?mailbox=all&view=inbox');
    expect(inboxAfterFollowups.threads).toHaveLength(3);
    const aliceThreadAfter = inboxAfterFollowups.threads.find((t: { id: number }) => t.id === aliceThreadId);
    expect(aliceThreadAfter.messageCount).toBe(4); // alice-1 + host reply + alice-2 + dave-1

    // 7. Outbound-first conversation: Host emails Eve "Hello", Eve replies "Re: Hello" without In-Reply-To -> threads together!
    // Meanwhile Frank sends "Hello" -> separate thread!
    const eveDraft = await admin.post('/api/drafts', {
      mailboxId: box.id,
      from: box.address,
      to: [{ name: 'Eve Client', address: 'eve@client.test' }],
      subject: 'Hello',
      html: '<p>Hi Eve, checking in.</p>',
      text: 'Hi Eve, checking in.',
    });
    await admin.post(`/api/drafts/${eveDraft.id}/send`, {});

    await deliver(
      email({
        from: 'Eve Client <eve@client.test>',
        to: 'admin@example.com',
        subject: 'Re: Hello',
        messageId: 'eve-1@client.test',
        body: 'Thanks for reaching out!',
      }),
      { from: 'eve@client.test', to: 'admin@example.com' },
    );

    await deliver(
      email({
        from: 'Frank Stranger <frank@stranger.test>',
        to: 'admin@example.com',
        subject: 'Hello',
        messageId: 'frank-1@stranger.test',
        body: 'Cold intro email.',
      }),
      { from: 'frank@stranger.test', to: 'admin@example.com' },
    );

    const sentAndInbox = await admin.get('/api/threads?mailbox=all&view=allmail');
    const helloThreads = (sentAndInbox.threads as Array<{ id: number; subject: string; messageCount: number }>).filter(
      (t) => t.subject === 'Hello',
    );
    expect(helloThreads).toHaveLength(2);
    expect(helloThreads.map((t) => t.messageCount).sort()).toEqual([1, 2]);
  });

  it('searches case-insensitively across sender name/email, recipients, subject, and body including custom_folders without duplicates and enforces mailbox & user isolation', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await ensureFolderTables(env.DB);
    const [box1] = await admin.get('/api/mailboxes');

    // Create a second mailbox for admin AND a separate member Bob for multi-tenant isolation
    const adminSession = await admin.get('/api/auth/session');
    const box2 = await admin.post('/api/admin/mailboxes', {
      localPart: 'sales',
      domainId,
      displayName: 'Sales Desk',
      members: [{ userId: adminSession.user.id, canSend: true }],
    });
    const bobUser = await admin.post('/api/admin/users', {
      name: 'Bob Member',
      role: 'member',
      password: 'bob temp password 123',
      newMailbox: { localPart: 'bob', domainId },
    });
    const bob = new Client();
    await bob.init();
    await bob.post('/api/auth/login', { email: bobUser.email, password: 'bob temp password 123' });
    await bob.post('/api/account/password', { current: 'bob temp password 123', next: 'bob permanent pass 456' });

    // Deliver a 2-message thread to box1 (both containing "Concrete" so we test zero duplicate threads)
    await deliver(
      email({
        from: 'Mac Wilhelm <mac@kweinc.com>',
        to: 'admin@example.com',
        subject: 'Project INV-909 Bid',
        messageId: 'kwe-1@kweinc.com',
        body: 'Please review the poured concrete foundation estimate.',
      }),
      { from: 'mac@kweinc.com', to: 'admin@example.com' },
    );
    await deliver(
      email({
        from: 'Mac Wilhelm <mac@kweinc.com>',
        to: 'admin@example.com',
        subject: 'Re: Project INV-909 Bid',
        messageId: 'kwe-2@kweinc.com',
        inReplyTo: 'kwe-1@kweinc.com',
        body: 'Updated concrete foundation drawings attached.',
      }),
      { from: 'mac@kweinc.com', to: 'admin@example.com' },
    );

    // Deliver a second email to box2
    await deliver(
      email({
        from: 'Elena Brooks <elena@northstar.io>',
        to: 'sales@example.com',
        subject: 'Fleet Maintenance Renewal',
        messageId: 'elena-1@northstar.io',
        body: 'Annual hydraulic service schedule for Q2.',
      }),
      { from: 'elena@northstar.io', to: 'sales@example.com' },
    );

    // Deliver a trashed email to box1
    await deliver(
      email({
        from: 'Junk Co <promo@junk.test>',
        to: 'admin@example.com',
        subject: 'Concrete Discount Promo',
        messageId: 'junk-1@junk.test',
        body: 'Cheap concrete promo.',
      }),
      { from: 'promo@junk.test', to: 'admin@example.com' },
    );

    const box1Threads = (await admin.get(`/api/threads?mailbox=${box1.id}&view=inbox`)).threads as Array<{
      id: number;
      subject: string;
    }>;
    const kweThread = box1Threads.find((t) => t.subject.includes('INV-909'))!;
    const junkThread = box1Threads.find((t) => t.subject.includes('Promo'))!;

    // Move kweThread into a custom folder ("Clients") and move junkThread to Trash
    const { folder } = await admin.post('/api/folders', { mailboxId: box1.id, name: 'Clients', color: '#3b82f6' });
    await admin.post('/api/folders/move', { threadIds: [kweThread.id], folderId: folder.id });
    await admin.post('/api/threads/actions', { threadIds: [junkThread.id], action: 'trash' });

    // Confirm kweThread is out of Inbox and inside custom folder
    expect((await admin.get(`/api/threads?mailbox=${box1.id}&view=inbox`)).threads).toHaveLength(0);

    // 1. Search by sender name substring (case-insensitive) -> finds thread in custom_folders, deduplicated to 1
    const bySenderName = await admin.get(`/api/search?mailbox=${box1.id}&q=WILHELM`);
    expect(bySenderName.threads).toHaveLength(1);
    expect(bySenderName.threads[0].id).toBe(kweThread.id);

    // 2. Search by partial email / domain substring -> finds thread
    const byDomain = await admin.get(`/api/search?mailbox=${box1.id}&q=@kweinc.com`);
    expect(byDomain.threads).toHaveLength(1);
    expect(byDomain.threads[0].id).toBe(kweThread.id);

    // 3. Search by message body substring -> excludes Trash by default, deduplicated to 1!
    const byBody = await admin.get(`/api/search?mailbox=${box1.id}&q=concrete`);
    expect(byBody.threads).toHaveLength(1);
    expect(byBody.threads[0].id).toBe(kweThread.id);

    // 4. Search with in:trash finds the trashed email; in:anywhere finds both!
    const inTrash = await admin.get(`/api/search?mailbox=${box1.id}&q=${encodeURIComponent('concrete in:trash')}`);
    expect(inTrash.threads).toHaveLength(1);
    expect(inTrash.threads[0].id).toBe(junkThread.id);

    const anywhere = await admin.get(`/api/search?mailbox=${box1.id}&q=${encodeURIComponent('concrete in:anywhere')}`);
    expect(anywhere.threads).toHaveLength(2);

    // 5. Search by recipient email & GET /api/threads?q=... endpoint
    const byRecipient = await admin.get(`/api/threads?mailbox=all&q=${encodeURIComponent('to:sales@example.com')}`);
    expect(byRecipient.threads).toHaveLength(1);
    expect(byRecipient.threads[0].subject).toBe('Fleet Maintenance Renewal');

    // 6. Respect active mailbox filter vs "All Businesses" (mailbox=all)
    expect((await admin.get(`/api/search?mailbox=${box1.id}&q=hydraulic`)).threads).toHaveLength(0);
    expect((await admin.get(`/api/search?mailbox=${box2.id}&q=hydraulic`)).threads).toHaveLength(1);
    expect((await admin.get('/api/search?mailbox=all&q=hydraulic')).threads).toHaveLength(1);

    // 7. Search by custom folder name via in:Clients
    const inCustom = await admin.get(`/api/search?mailbox=all&q=${encodeURIComponent('in:Clients foundation')}`);
    expect(inCustom.threads).toHaveLength(1);
    expect(inCustom.threads[0].id).toBe(kweThread.id);

    // 8. Multi-tenant isolation: Bob cannot find Admin's emails via /api/search or /api/threads?q=
    expect((await bob.get('/api/search?mailbox=all&q=concrete')).threads).toHaveLength(0);
    expect((await bob.get('/api/threads?mailbox=all&q=kweinc')).threads).toHaveLength(0);
    expect(await bob.status('GET', `/api/search?mailbox=${box1.id}&q=concrete`)).toBe(404);
  });
});
