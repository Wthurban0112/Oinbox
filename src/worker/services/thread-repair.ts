// One-time, idempotent, non-destructive repair for historically merged cross-sender threads.
// Inspects existing multi-message threads in D1 and splits unrelated external senders (messages
// without RFC In-Reply-To / References links or shared external participants) into separate
// thread_id rows while preserving folder, folder_id, labels, is_read, created_at, attachments,
// and all message contents.
import { all, first, placeholders } from '../db/db';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { normalizeAddress, type Address } from '../mail/address';
import { normalizeSubject, parseIdList } from '../mail/threading';
import { bumpState } from './mailboxes';

export const SPLIT_MIGRATION_NAME = 'repair_split_cross_sender_threads_v1';

interface RepairThreadRow {
  id: number;
  mailbox_id: number;
  folder: string;
  folder_id: string | null;
  subject: string;
  subject_norm: string;
  snippet: string;
  starred: number;
  snoozed_until: number | null;
  assigned_to: number | null;
}

interface RepairMessageRow {
  id: number;
  thread_id: number;
  mailbox_id: number;
  direction: 'in' | 'out';
  status: string;
  message_id: string | null;
  in_reply_to: string | null;
  refs: string | null;
  from_addr: string;
  from_name: string;
  to_addrs: string;
  cc_addrs: string;
  bcc_addrs: string;
  reply_to: string | null;
  subject: string;
  snippet: string;
  sent_at: number;
  is_read: number;
  has_attachments: number;
  created_at: number;
}

export interface SplitThreadsReport {
  scannedThreads: number;
  splitThreads: number;
  createdThreads: number;
  skippedAlreadyApplied: boolean;
}

/**
 * Extracts the normalized external participant email addresses for a stored message row,
 * excluding the mailbox's own addresses. For contact-form / relay messages where `reply_to`
 * differs from `from_addr`, uses `reply_to` instead of the shared relay sender so unrelated
 * leads submitting the same form stay separated.
 */
export function externalParticipantsOfMessage(m: RepairMessageRow, ownSet: Set<string>): Set<string> {
  const out = new Set<string>();
  const addExternal = (raw: string | null | undefined) => {
    const addr = normalizeAddress(raw ?? '');
    if (addr && !ownSet.has(addr)) out.add(addr);
  };

  const toList = parseJson<Address[]>(m.to_addrs, []);
  const ccList = parseJson<Address[]>(m.cc_addrs, []);
  const bccList = parseJson<Address[]>(m.bcc_addrs, []);
  const replyToObj = parseJson<Address | null>(m.reply_to, null);

  if (m.direction === 'in') {
    const fromAddr = normalizeAddress(m.from_addr);
    const replyToAddr = normalizeAddress(replyToObj?.address ?? '');
    if (replyToAddr && replyToAddr !== fromAddr && !ownSet.has(replyToAddr)) {
      out.add(replyToAddr);
    } else {
      addExternal(fromAddr);
      if (replyToAddr) addExternal(replyToAddr);
    }
    for (const a of toList) addExternal(a.address);
    for (const a of ccList) addExternal(a.address);
  } else {
    for (const a of toList) addExternal(a.address);
    for (const a of ccList) addExternal(a.address);
    for (const a of bccList) addExternal(a.address);
    if (replyToObj?.address) addExternal(replyToObj.address);
  }

  return out;
}

/**
 * Partitions a thread's messages into connected conversation components using:
 *   1. RFC In-Reply-To / References links (including shared parent Message-IDs), and
 *   2. Shared external participants (excluding the mailbox's own addresses).
 * Returns groups ordered chronologically by their earliest message.
 */
export function partitionThreadMessages(messages: RepairMessageRow[], ownSet: Set<string>): RepairMessageRow[][] {
  const n = messages.length;
  if (n <= 1) return [messages];

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      // Keep the smaller index as root so component 0 always preserves the earliest message.
      if (ra < rb) parent[rb] = ra;
      else parent[ra] = rb;
    }
  };

  // Index Message-IDs and referenced IDs across the thread.
  const indexByMessageId = new Map<string, number>();
  const refOwners = new Map<string, number>();
  const extSets: Set<string>[] = [];

  for (let i = 0; i < n; i++) {
    const m = messages[i];
    const mid = (m.message_id ?? '').trim().toLowerCase();
    if (mid && !indexByMessageId.has(mid)) {
      indexByMessageId.set(mid, i);
    }
    extSets.push(externalParticipantsOfMessage(m, ownSet));
  }

  // 1. Union by RFC In-Reply-To / References headers.
  for (let i = 0; i < n; i++) {
    const m = messages[i];
    const refs = new Set<string>();
    const irt = (m.in_reply_to ?? '').trim().toLowerCase();
    if (irt) refs.add(irt);
    for (const r of parseIdList(m.refs ?? undefined)) {
      const clean = r.trim().toLowerCase();
      if (clean) refs.add(clean);
    }

    for (const refId of refs) {
      const target = indexByMessageId.get(refId);
      if (target !== undefined) {
        union(i, target);
      }
      const prevOwner = refOwners.get(refId);
      if (prevOwner !== undefined) {
        union(i, prevOwner);
      } else {
        refOwners.set(refId, i);
      }
    }
  }

  // 2. Union messages that share any external participant (sender or recipient).
  const participantOwner = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    for (const addr of extSets[i]) {
      const prev = participantOwner.get(addr);
      if (prev !== undefined) {
        union(i, prev);
      } else {
        participantOwner.set(addr, i);
      }
    }
  }

  // 3. Attach messages with no external participants and no RFC links (e.g. blank drafts) to their neighbor.
  for (let i = 0; i < n; i++) {
    if (extSets[i].size === 0 && !messages[i].in_reply_to && !messages[i].refs) {
      if (i > 0) union(i, i - 1);
    }
  }

  const groupsByRoot = new Map<number, RepairMessageRow[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = groupsByRoot.get(root) ?? [];
    list.push(messages[i]);
    groupsByRoot.set(root, list);
  }

  return [...groupsByRoot.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, list]) => list);
}

function summarizeComponent(
  group: RepairMessageRow[],
  fallbackSubject: string,
): {
  subject: string;
  subjectNorm: string;
  snippet: string;
  participants: string;
  messageCount: number;
  unreadCount: number;
  draftCount: number;
  hasAttachments: number;
  lastMessageAt: number;
  lastInboundAt: number | null;
  lastSentAt: number | null;
} {
  const nonDrafts = group.filter((m) => m.status !== 'draft');
  const firstMsg = nonDrafts[0] ?? group[0];
  const latestMsg = nonDrafts[nonDrafts.length - 1] ?? group[group.length - 1];
  const subject = firstMsg?.subject || fallbackSubject;
  const subjectNorm = normalizeSubject(subject);
  const snippet = latestMsg?.snippet ?? '';

  // Rebuild participants list matching inbound.ts mergeParticipants ordering (most recent last, max 8).
  let participants: Address[] = [];
  for (const m of group) {
    const addr = normalizeAddress(m.from_addr);
    if (!addr) continue;
    participants = participants.filter((p) => p.address.toLowerCase() !== addr);
    participants.push({ name: m.from_name || '', address: addr });
  }
  participants = participants.slice(-8);

  let messageCount = 0;
  let unreadCount = 0;
  let draftCount = 0;
  let hasAttachments = 0;
  let lastMessageAt = 0;
  let lastInboundAt: number | null = null;
  let lastSentAt: number | null = null;

  for (const m of group) {
    const ts = m.sent_at || m.created_at;
    if (ts > lastMessageAt) lastMessageAt = ts;
    if (m.has_attachments) hasAttachments = 1;
    if (m.status === 'draft') {
      draftCount += 1;
    } else {
      messageCount += 1;
      if (m.direction === 'in') {
        if (!m.is_read) unreadCount += 1;
        if (lastInboundAt === null || ts > lastInboundAt) lastInboundAt = ts;
      } else {
        if (lastSentAt === null || ts > lastSentAt) lastSentAt = ts;
      }
    }
  }

  return {
    subject,
    subjectNorm,
    snippet,
    participants: JSON.stringify(participants),
    messageCount,
    unreadCount,
    draftCount,
    hasAttachments,
    lastMessageAt: lastMessageAt || Date.now(),
    lastInboundAt,
    lastSentAt,
  };
}

/**
 * Inspects all multi-message threads in D1 and safely splits any thread containing
 * messages from two or more unrelated external senders into distinct thread_id rows.
 * Safe to run multiple times (idempotent) and strictly preserves all messages, attachments,
 * folder assignments, labels, read states, and timestamps.
 */
export async function splitCrossSenderThreads(db: D1Database): Promise<SplitThreadsReport> {
  const candidates = await all<{ thread_id: number }>(
    db,
    'SELECT thread_id FROM messages GROUP BY thread_id HAVING COUNT(*) > 1',
  );
  if (!candidates.length) {
    return { scannedThreads: 0, splitThreads: 0, createdThreads: 0, skippedAlreadyApplied: false };
  }

  // Check whether folder_id column is present on threads (always true after migration 0018/ensureFolderTables).
  const tableInfo = await db.prepare('PRAGMA table_info(threads)').all<{ name: string }>();
  const hasFolderId = (tableInfo.results ?? []).some((c) => c.name === 'folder_id');

  // Cache own addresses per mailbox_id so each mailbox is queried at most once.
  const ownCache = new Map<number, Set<string>>();
  const getOwnSet = async (mailboxId: number): Promise<Set<string>> => {
    const cached = ownCache.get(mailboxId);
    if (cached) return cached;
    const [addrRows, mbRow] = await Promise.all([
      all<{ address: string }>(db, 'SELECT address FROM addresses WHERE mailbox_id = ?', mailboxId),
      first<{ address: string }>(db, 'SELECT address FROM mailboxes WHERE id = ?', mailboxId),
    ]);
    const set = new Set<string>();
    for (const r of addrRows) {
      const a = normalizeAddress(r.address);
      if (a) set.add(a);
    }
    if (mbRow?.address) {
      const a = normalizeAddress(mbRow.address);
      if (a) set.add(a);
    }
    ownCache.set(mailboxId, set);
    return set;
  };

  let splitThreads = 0;
  let createdThreads = 0;
  const affectedMailboxes = new Set<number>();
  const now = Date.now();

  for (const { thread_id: threadId } of candidates) {
    const thread = await first<RepairThreadRow>(
      db,
      hasFolderId
        ? 'SELECT id, mailbox_id, folder, folder_id, subject, subject_norm, snippet, starred, snoozed_until, assigned_to FROM threads WHERE id = ?'
        : 'SELECT id, mailbox_id, folder, NULL AS folder_id, subject, subject_norm, snippet, starred, snoozed_until, assigned_to FROM threads WHERE id = ?',
      threadId,
    );
    if (!thread) continue;

    const messages = await all<RepairMessageRow>(
      db,
      `SELECT id, thread_id, mailbox_id, direction, status, message_id, in_reply_to, refs,
              from_addr, from_name, to_addrs, cc_addrs, bcc_addrs, reply_to,
              subject, snippet, sent_at, is_read, has_attachments, created_at
         FROM messages
        WHERE thread_id = ? AND mailbox_id = ?
        ORDER BY CASE WHEN direction = 'in' THEN created_at ELSE sent_at END ASC, id ASC`,
      thread.id,
      thread.mailbox_id,
    );
    if (messages.length < 2) continue;

    const ownSet = await getOwnSet(thread.mailbox_id);
    const components = partitionThreadMessages(messages, ownSet);
    if (components.length <= 1) continue;

    const labelRows = await all<{ label_id: number }>(
      db,
      'SELECT label_id FROM thread_labels WHERE thread_id = ?',
      thread.id,
    );

    const stmts: D1PreparedStatement[] = [];

    // Component 0 stays on the original thread_id: recompute its summary stats accurately.
    const primarySummary = summarizeComponent(components[0], thread.subject);
    stmts.push(
      db
        .prepare(
          `UPDATE threads
              SET subject = ?, subject_norm = ?, snippet = ?, participants = ?,
                  message_count = ?, unread_count = ?, draft_count = ?,
                  has_attachments = ?, last_message_at = ?, last_inbound_at = ?,
                  last_sent_at = ?, updated_at = ?
            WHERE id = ? AND mailbox_id = ?`,
        )
        .bind(
          primarySummary.subject,
          primarySummary.subjectNorm,
          primarySummary.snippet,
          primarySummary.participants,
          primarySummary.messageCount,
          primarySummary.unreadCount,
          primarySummary.draftCount,
          primarySummary.hasAttachments,
          primarySummary.lastMessageAt,
          primarySummary.lastInboundAt,
          primarySummary.lastSentAt,
          now,
          thread.id,
          thread.mailbox_id,
        ),
    );

    // Components 1..N-1 each receive a fresh thread_id with preserved folder, folder_id, labels, and flags.
    for (let i = 1; i < components.length; i++) {
      const group = components[i];
      const newThreadId = newId();
      const s = summarizeComponent(group, thread.subject);

      if (hasFolderId) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO threads
                (id, mailbox_id, folder, folder_id, subject, subject_norm, snippet, participants,
                 message_count, unread_count, draft_count, has_attachments, starred,
                 last_message_at, last_inbound_at, last_sent_at, snoozed_until, assigned_to, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              newThreadId,
              thread.mailbox_id,
              thread.folder,
              thread.folder_id,
              s.subject,
              s.subjectNorm,
              s.snippet,
              s.participants,
              s.messageCount,
              s.unreadCount,
              s.draftCount,
              s.hasAttachments,
              thread.starred,
              s.lastMessageAt,
              s.lastInboundAt,
              s.lastSentAt,
              thread.snoozed_until,
              thread.assigned_to,
              now,
            ),
        );
      } else {
        stmts.push(
          db
            .prepare(
              `INSERT INTO threads
                (id, mailbox_id, folder, subject, subject_norm, snippet, participants,
                 message_count, unread_count, draft_count, has_attachments, starred,
                 last_message_at, last_inbound_at, last_sent_at, snoozed_until, assigned_to, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              newThreadId,
              thread.mailbox_id,
              thread.folder,
              s.subject,
              s.subjectNorm,
              s.snippet,
              s.participants,
              s.messageCount,
              s.unreadCount,
              s.draftCount,
              s.hasAttachments,
              thread.starred,
              s.lastMessageAt,
              s.lastInboundAt,
              s.lastSentAt,
              thread.snoozed_until,
              thread.assigned_to,
              now,
            ),
        );
      }

      // Reassign this component's messages in chunks well under D1's 100-bind-parameter limit.
      const msgIds = group.map((m) => m.id);
      for (let off = 0; off < msgIds.length; off += 50) {
        const chunk = msgIds.slice(off, off + 50);
        stmts.push(
          db
            .prepare(
              `UPDATE messages SET thread_id = ? WHERE mailbox_id = ? AND id IN (${placeholders(chunk.length)})`,
            )
            .bind(newThreadId, thread.mailbox_id, ...chunk),
        );
      }

      // Preserve all thread labels on the newly split thread.
      for (const lbl of labelRows) {
        stmts.push(
          db
            .prepare('INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?, ?)')
            .bind(newThreadId, lbl.label_id),
        );
      }

      createdThreads += 1;
    }

    await db.batch(stmts);
    splitThreads += 1;
    affectedMailboxes.add(thread.mailbox_id);
  }

  if (affectedMailboxes.size > 0) {
    await db.batch([...affectedMailboxes].map((mbId) => bumpState(db, mbId)));
  }

  return {
    scannedThreads: candidates.length,
    splitThreads,
    createdThreads,
    skippedAlreadyApplied: false,
  };
}

/**
 * Startup/migration hook called once from ensureMigrated().
 * Checks d1_migrations for SPLIT_MIGRATION_NAME; if absent, safely splits any historically
 * merged cross-sender threads and records completion so future startups skip immediately.
 */
export async function ensureCrossSenderThreadsSplit(db: D1Database): Promise<SplitThreadsReport> {
  const already = await first<{ name: string }>(
    db,
    'SELECT name FROM d1_migrations WHERE name = ?',
    SPLIT_MIGRATION_NAME,
  ).catch(() => null);
  if (already) {
    return { scannedThreads: 0, splitThreads: 0, createdThreads: 0, skippedAlreadyApplied: true };
  }

  const report = await splitCrossSenderThreads(db);
  await db
    .prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)')
    .bind(SPLIT_MIGRATION_NAME)
    .run()
    .catch(() => undefined);

  return report;
}
