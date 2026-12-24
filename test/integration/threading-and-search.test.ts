import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { ensureFolderTables } from '../../src/folders/schema';
import {
  ensureCrossSenderThreadsSplit,
  SPLIT_MIGRATION_NAME,
  splitCrossSenderThreads,
} from '../../src/worker/services/thread-repair';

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

  it('never merges shared-relay contact form submissions from different Reply-To leads sharing the same subject', async () => {
    const admin = new Client();
    await setupInstance(admin);
    const [box] = await admin.get('/api/mailboxes');

    // Two distinct leads submitting a website contact form sent via a shared relay address
    await deliver(
      email({
        from: 'Website Forms <noreply@formrelay.test>',
        to: 'admin@example.com',
        subject: 'New Quote Inquiry',
        messageId: 'form-1@formrelay.test',
        extra: 'Reply-To: Lead One <lead1@alpha.test>',
        body: 'Hi, I need a driveway quote.',
      }),
      { from: 'noreply@formrelay.test', to: 'admin@example.com' },
    );
    await deliver(
      email({
        from: 'Website Forms <noreply@formrelay.test>',
        to: 'admin@example.com',
        subject: 'New Quote Inquiry',
        messageId: 'form-2@formrelay.test',
        extra: 'Reply-To: Lead Two <lead2@beta.test>',
        body: 'Hi, I need a retaining wall estimate.',
      }),
      { from: 'noreply@formrelay.test', to: 'admin@example.com' },
    );

    const inbox = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    const quoteThreads = (inbox.threads as Array<{ id: number; subject: string; messageCount: number }>).filter(
      (t) => t.subject === 'New Quote Inquiry',
    );
    expect(quoteThreads).toHaveLength(2);
    expect(quoteThreads.every((t) => t.messageCount === 1)).toBe(true);
  });

  it('safely and idempotently splits already-merged cross-sender threads in D1 while preserving folder_id, labels, is_read, created_at, and legitimate multi-party threads', async () => {
    const admin = new Client();
    const { domainId } = await setupInstance(admin);
    await connectResend(admin, domainId);
    await ensureFolderTables(env.DB);
    const [box] = await admin.get('/api/mailboxes');

    // Deliver three unrelated inquiries from Alice, Bob, and Carol (currently separate threads)
    await deliver(
      email({
        from: 'Alice <alice@alpha.test>',
        to: 'admin@example.com',
        subject: 'Inquiry',
        messageId: 'alice-inq-1@alpha.test',
        body: 'Alice asking for a quote.',
      }),
      { from: 'alice@alpha.test', to: 'admin@example.com' },
    );
    await deliver(
      email({
        from: 'Bob <bob@beta.test>',
        to: 'admin@example.com',
        subject: 'Inquiry',
        messageId: 'bob-inq-1@beta.test',
        body: 'Bob asking about availability.',
      }),
      { from: 'bob@beta.test', to: 'admin@example.com' },
    );
    await deliver(
      email({
        from: 'Carol <carol@gamma.test>',
        to: 'admin@example.com',
        subject: 'Inquiry',
        messageId: 'carol-inq-1@gamma.test',
        body: 'Carol asking about pricing.',
      }),
      { from: 'carol@gamma.test', to: 'admin@example.com' },
    );

    // Reply to Alice so Alice has a real 2-message conversation (in + out)
    const initialList = (await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`)).threads as Array<{
      id: number;
      participants: Array<{ address: string }>;
    }>;
    const aliceThread = initialList.find((t) => t.participants.some((p) => p.address === 'alice@alpha.test'))!;
    const bobThread = initialList.find((t) => t.participants.some((p) => p.address === 'bob@beta.test'))!;
    const carolThread = initialList.find((t) => t.participants.some((p) => p.address === 'carol@gamma.test'))!;

    const aliceDetail = await admin.get(`/api/threads/${aliceThread.id}`);
    const aliceMsgId = aliceDetail.messages[0].id as number;
    const aliceReplyDraft = await admin.post('/api/drafts', {
      mailboxId: box.id,
      from: 'admin@example.com',
      to: [{ name: 'Alice', address: 'alice@alpha.test' }],
      subject: 'Re: Inquiry',
      text: 'Happy to quote your project, Alice!',
      replyToMessageId: aliceMsgId,
    });
    await admin.post(`/api/drafts/${aliceReplyDraft.id}/send`, {});

    // Mark Alice's inbound message as read, leave Bob & Carol unread
    await env.DB.prepare('UPDATE messages SET is_read = 1 WHERE id = ?').bind(aliceMsgId).run();

    // Move Alice's thread into a custom folder AND attach a label
    const { folder } = await admin.post('/api/folders', { mailboxId: box.id, name: 'Leads', color: '#10b981' });
    const label = await admin.post(`/api/mailboxes/${box.id}/labels`, { name: 'Priority', color: 'amber' });
    await admin.post('/api/folders/move', { threadIds: [aliceThread.id], folderId: folder.id });
    await admin.post('/api/threads/actions', { threadIds: [aliceThread.id], action: 'label', labelId: label.id });

    // Record original Bob & Carol message created_at timestamps to verify zero mutation
    const bobOrig = await env.DB.prepare('SELECT id, created_at, is_read FROM messages WHERE thread_id = ?')
      .bind(bobThread.id)
      .first<{ id: number; created_at: number; is_read: number }>();
    const carolOrig = await env.DB.prepare('SELECT id, created_at, is_read FROM messages WHERE thread_id = ?')
      .bind(carolThread.id)
      .first<{ id: number; created_at: number; is_read: number }>();

    // Simulate legacy pre-fix D1 state: force Bob's and Carol's messages into Alice's thread_id
    await env.DB.batch([
      env.DB.prepare('UPDATE messages SET thread_id = ? WHERE thread_id IN (?, ?)').bind(aliceThread.id, bobThread.id, carolThread.id),
      env.DB.prepare('DELETE FROM threads WHERE id IN (?, ?)').bind(bobThread.id, carolThread.id),
      env.DB.prepare('UPDATE threads SET message_count = 4, unread_count = 2 WHERE id = ?').bind(aliceThread.id),
    ]);

    // Also create a legitimate 2-sender CC conversation (Dave + Erin linked via In-Reply-To & CC) that must NOT be split
    await deliver(
      email({
        from: 'Dave <dave@team.test>',
        to: 'admin@example.com',
        extra: 'Cc: Erin <erin@team.test>',
        subject: 'Joint Project',
        messageId: 'joint-1@team.test',
        body: 'Looping in Erin.',
      }),
      { from: 'dave@team.test', to: 'admin@example.com' },
    );
    await deliver(
      email({
        from: 'Erin <erin@team.test>',
        to: 'admin@example.com, Dave <dave@team.test>',
        subject: 'Re: Joint Project',
        messageId: 'joint-2@team.test',
        inReplyTo: 'joint-1@team.test',
        body: 'Thanks Dave, confirming I am in.',
      }),
      { from: 'erin@team.test', to: 'admin@example.com' },
    );

    // Clear migration flag so ensureCrossSenderThreadsSplit executes cleanly as it would on first live deploy
    await env.DB.prepare('DELETE FROM d1_migrations WHERE name = ?').bind(SPLIT_MIGRATION_NAME).run();

    const firstRun = await ensureCrossSenderThreadsSplit(env.DB);
    expect(firstRun.skippedAlreadyApplied).toBe(false);
    expect(firstRun.splitThreads).toBe(1);
    expect(firstRun.createdThreads).toBe(2);

    // Verify the Leads custom folder now contains 3 distinct Inquiry threads (Alice, Bob, Carol), all with Priority label
    const leadsView = await admin.get(`/api/threads?mailbox=${box.id}&view=folder&folder=${encodeURIComponent(folder.id)}`);
    const leadsThreads = leadsView.threads as Array<{
      id: number;
      folderId: string | null;
      messageCount: number;
      unreadCount: number;
      labels: number[];
      participants: Array<{ address: string }>;
    }>;
    expect(leadsThreads).toHaveLength(3);
    for (const t of leadsThreads) {
      expect(t.folderId).toBe(folder.id);
      expect(t.labels).toContain(label.id);
    }

    const aliceSplit = leadsThreads.find((t) => t.id === aliceThread.id)!;
    const bobSplit = leadsThreads.find((t) => t.participants.some((p) => p.address === 'bob@beta.test'))!;
    const carolSplit = leadsThreads.find((t) => t.participants.some((p) => p.address === 'carol@gamma.test'))!;

    expect(aliceSplit.messageCount).toBe(2);
    expect(aliceSplit.unreadCount).toBe(0);
    expect(bobSplit.messageCount).toBe(1);
    expect(bobSplit.unreadCount).toBe(1);
    expect(carolSplit.messageCount).toBe(1);
    expect(carolSplit.unreadCount).toBe(1);

    // Verify Bob's and Carol's message bodies, created_at, and is_read were completely preserved
    const bobAfter = await admin.get(`/api/threads/${bobSplit.id}`);
    expect(bobAfter.messages).toHaveLength(1);
    expect(bobAfter.messages[0].id).toBe(bobOrig!.id);
    expect(bobAfter.messages[0].text).toContain('Bob asking about availability.');
    expect(bobAfter.messages[0].isRead).toBe(false);
    const bobRowAfter = await env.DB.prepare('SELECT created_at FROM messages WHERE id = ?').bind(bobOrig!.id).first<{ created_at: number }>();
    expect(bobRowAfter?.created_at).toBe(bobOrig!.created_at);

    const carolAfter = await admin.get(`/api/threads/${carolSplit.id}`);
    expect(carolAfter.messages).toHaveLength(1);
    expect(carolAfter.messages[0].id).toBe(carolOrig!.id);
    expect(carolAfter.messages[0].text).toContain('Carol asking about pricing.');

    // Verify Dave + Erin's legitimate CC conversation stayed intact as ONE 2-message thread
    const inboxAfter = await admin.get(`/api/threads?mailbox=${box.id}&view=inbox`);
    const jointThreads = (inboxAfter.threads as Array<{ subject: string; messageCount: number }>).filter(
      (t) => t.subject === 'Joint Project',
    );
    expect(jointThreads).toHaveLength(1);
    expect(jointThreads[0].messageCount).toBe(2);

    // Verify strict idempotency: running both splitCrossSenderThreads and ensureCrossSenderThreadsSplit again is a no-op
    const secondDirect = await splitCrossSenderThreads(env.DB);
    expect(secondDirect.splitThreads).toBe(0);
    expect(secondDirect.createdThreads).toBe(0);

    const secondStartup = await ensureCrossSenderThreadsSplit(env.DB);
    expect(secondStartup.skippedAlreadyApplied).toBe(true);
  });
});

