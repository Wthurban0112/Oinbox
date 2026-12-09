// Deterministic Auto-Routing Folder Rules Engine (zero Workers AI neurons).
// Strictly enforces multi-tenant isolation by user_id and mailbox_id.
import type { SessionUser } from '../worker/types';
import { all, first, placeholders, run } from '../worker/db/db';
import { accessibleMailboxes, assertMailbox, assertThread } from '../worker/auth/access';
import { badRequest, notFound } from '../worker/lib/errors';
import { isValidAddress, normalizeAddress } from '../worker/mail/address';
import { bumpState } from '../worker/services/mailboxes';
import { assertCustomFolder, createCustomFolder, listCustomFolders } from './service';
import type {
  CreateFolderRuleInput,
  CustomFolder,
  FolderRoutingRule,
  FolderRuleMatch,
  QuickFolderRuleInput,
  QuickFolderRuleResult,
  RuleMatchField,
  RuleMatchOperator,
  RunFolderRulesResult,
  UpdateFolderRuleInput,
} from './types';

interface RuleRow {
  id: string;
  user_id: string;
  mailbox_id: string | null;
  folder_id: string;
  folder_name?: string | null;
  folder_color?: string | null;
  name: string;
  match_field: RuleMatchField;
  match_operator: RuleMatchOperator;
  match_value: string;
  mark_as_read: number;
  is_active: number;
  priority: number;
  created_at: string;
}

function toRule(r: RuleRow): FolderRoutingRule {
  return {
    id: r.id,
    userId: r.user_id,
    mailboxId: r.mailbox_id,
    folderId: r.folder_id,
    folderName: r.folder_name ?? undefined,
    folderColor: r.folder_color ?? undefined,
    name: r.name,
    matchField: r.match_field,
    matchOperator: r.match_operator,
    matchValue: r.match_value,
    markAsRead: Boolean(r.mark_as_read),
    isActive: Boolean(r.is_active),
    priority: r.priority,
    createdAt: r.created_at,
  };
}

// ── Pure Deterministic Matching (0 AI Neurons) ───────────────────────────────────────────────

function extractDomain(email: string): string {
  const clean = email.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  return at >= 0 ? clean.slice(at + 1) : '';
}

export function matchesFolderRule(
  rule: Pick<FolderRoutingRule, 'matchField' | 'matchOperator' | 'matchValue'>,
  input: { senderEmail: string; subject: string; snippetOrBody: string },
): boolean {
  const rawNeedle = rule.matchValue.trim().toLowerCase();
  if (!rawNeedle) return false;

  let haystack: string;
  let needle = rawNeedle;

  switch (rule.matchField) {
    case 'sender_email':
      haystack = input.senderEmail.trim().toLowerCase();
      break;
    case 'sender_domain':
      haystack = extractDomain(input.senderEmail);
      // Allow users to enter either "stripe.com" or "@stripe.com" for sender_domain.
      if (needle.startsWith('@')) needle = needle.slice(1);
      if (!needle) return false;
      break;
    case 'subject':
      haystack = input.subject.toLowerCase();
      break;
    case 'body_or_subject':
      haystack = `${input.subject}\n${input.snippetOrBody}`.toLowerCase();
      break;
    default:
      return false;
  }

  switch (rule.matchOperator) {
    case 'contains':
      return haystack.includes(needle);
    case 'equals':
      return haystack === needle;
    case 'ends_with':
      return haystack.endsWith(needle);
    default:
      return false;
  }
}

function matchFromList(
  rules: FolderRoutingRule[],
  mailboxId: number,
  input: { senderEmail: string; subject: string; snippetOrBody: string },
): FolderRuleMatch | null {
  const mbStr = String(mailboxId);
  for (const rule of rules) {
    if (!rule.isActive) continue;
    if (rule.mailboxId !== null && rule.mailboxId !== mbStr) continue;
    if (matchesFolderRule(rule, input)) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        folderId: rule.folderId,
        markAsRead: rule.markAsRead,
      };
    }
  }
  return null;
}

// Evaluates active rules for a specific user_id (matching mailbox_id = ? or mailbox_id IS NULL)
// ordered by priority ASC, created_at ASC. First matching rule wins.
export async function evaluateFolderRoutingRules(
  db: D1Database,
  payload: {
    userId: string | number;
    mailboxId: string | number;
    senderEmail: string;
    subject: string;
    snippetOrBody: string;
  },
): Promise<FolderRuleMatch | null> {
  const uid = String(payload.userId);
  const mbStr = String(payload.mailboxId);

  const rows = await all<RuleRow>(
    db,
    `SELECT r.id, r.user_id, r.mailbox_id, r.folder_id, r.name, r.match_field, r.match_operator,
            r.match_value, r.mark_as_read, r.is_active, r.priority, r.created_at
       FROM folder_routing_rules r
       JOIN custom_folders f ON f.id = r.folder_id AND f.user_id = r.user_id
      WHERE r.user_id = ?
        AND r.is_active = 1
        AND (r.mailbox_id = ? OR r.mailbox_id IS NULL)
        AND (f.mailbox_id = ? OR f.mailbox_id IS NULL)
      ORDER BY r.priority ASC, r.created_at ASC`,
    uid,
    mbStr,
    mbStr,
  );

  for (const row of rows) {
    const rule = toRule(row);
    if (
      matchesFolderRule(rule, {
        senderEmail: payload.senderEmail,
        subject: payload.subject,
        snippetOrBody: payload.snippetOrBody,
      })
    ) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        folderId: rule.folderId,
        markAsRead: rule.markAsRead,
      };
    }
  }
  return null;
}

// Safe inbound helper: resolves mailbox members and evaluates their active folder routing rules.
// Never throws so inbound email delivery is never interrupted.
export async function evaluateFolderRoutingRulesForMailbox(
  db: D1Database,
  payload: {
    mailboxId: number;
    senderEmail: string;
    subject: string;
    snippetOrBody: string;
  },
): Promise<FolderRuleMatch | null> {
  try {
    const members = await all<{ user_id: number }>(
      db,
      'SELECT user_id FROM mailbox_members WHERE mailbox_id = ? ORDER BY user_id ASC',
      payload.mailboxId,
    );
    for (const m of members) {
      const match = await evaluateFolderRoutingRules(db, {
        userId: m.user_id,
        mailboxId: payload.mailboxId,
        senderEmail: payload.senderEmail,
        subject: payload.subject,
        snippetOrBody: payload.snippetOrBody,
      });
      if (match) return match;
    }
  } catch {
    // Fail open: leave folder_id = NULL so incoming mail lands safely in Inbox.
  }
  return null;
}

// ── Authenticated CRUD ───────────────────────────────────────────────────────────────────────

export async function listFolderRoutingRules(
  db: D1Database,
  user: SessionUser,
  mailboxId?: number | null,
): Promise<FolderRoutingRule[]> {
  const uid = String(user.id);
  const access = await accessibleMailboxes(db, user);
  const allowedSet = new Set(access.map((a) => String(a.mailboxId)));

  let rows: RuleRow[];
  if (mailboxId !== undefined && mailboxId !== null) {
    await assertMailbox(db, user, mailboxId);
    rows = await all<RuleRow>(
      db,
      `SELECT r.id, r.user_id, r.mailbox_id, r.folder_id, f.name AS folder_name, f.color AS folder_color,
              r.name, r.match_field, r.match_operator, r.match_value, r.mark_as_read, r.is_active,
              r.priority, r.created_at
         FROM folder_routing_rules r
         JOIN custom_folders f ON f.id = r.folder_id AND f.user_id = r.user_id
        WHERE r.user_id = ? AND (r.mailbox_id = ? OR r.mailbox_id IS NULL)
        ORDER BY r.priority ASC, r.created_at ASC`,
      uid,
      String(mailboxId),
    );
  } else {
    rows = await all<RuleRow>(
      db,
      `SELECT r.id, r.user_id, r.mailbox_id, r.folder_id, f.name AS folder_name, f.color AS folder_color,
              r.name, r.match_field, r.match_operator, r.match_value, r.mark_as_read, r.is_active,
              r.priority, r.created_at
         FROM folder_routing_rules r
         JOIN custom_folders f ON f.id = r.folder_id AND f.user_id = r.user_id
        WHERE r.user_id = ?
        ORDER BY r.priority ASC, r.created_at ASC`,
      uid,
    );
    rows = rows.filter((r) => r.mailbox_id === null || allowedSet.has(r.mailbox_id));
  }

  return rows.map(toRule);
}

export async function createFolderRoutingRule(
  db: D1Database,
  user: SessionUser,
  input: CreateFolderRuleInput,
): Promise<FolderRoutingRule> {
  const uid = String(user.id);
  const name = input.name.trim().slice(0, 80);
  const matchValue = input.matchValue.trim().slice(0, 200);
  if (!name) throw badRequest('Rule name is required.');
  if (!matchValue) throw badRequest('Match value is required.');

  const folder = await assertCustomFolder(db, user, input.folderId);
  let mailboxIdStr: string | null = null;
  if (input.mailboxId !== undefined && input.mailboxId !== null) {
    await assertMailbox(db, user, input.mailboxId);
    mailboxIdStr = String(input.mailboxId);
  }

  // Ensure scope compatibility: a mailbox-specific folder requires matching mailbox scope.
  if (folder.mailbox_id !== null) {
    if (mailboxIdStr === null) {
      mailboxIdStr = folder.mailbox_id;
    } else if (mailboxIdStr !== folder.mailbox_id) {
      throw badRequest('Target folder belongs to a different business mailbox.');
    }
  }

  let priority = input.priority;
  if (priority === undefined) {
    const maxRow = await first<{ p: number | null }>(
      db,
      'SELECT MAX(priority) AS p FROM folder_routing_rules WHERE user_id = ?',
      uid,
    );
    priority = maxRow?.p === null || maxRow?.p === undefined ? 0 : maxRow.p + 1;
  }

  const id = crypto.randomUUID();
  const markAsRead = input.markAsRead ? 1 : 0;
  const isActive = input.isActive === undefined ? 1 : input.isActive ? 1 : 0;
  const createdAt = new Date().toISOString();

  await run(
    db,
    `INSERT INTO folder_routing_rules
       (id, user_id, mailbox_id, folder_id, name, match_field, match_operator, match_value, mark_as_read, is_active, priority, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    uid,
    mailboxIdStr,
    folder.id,
    name,
    input.matchField,
    input.matchOperator,
    matchValue,
    markAsRead,
    isActive,
    priority,
    createdAt,
  );

  return {
    id,
    userId: uid,
    mailboxId: mailboxIdStr,
    folderId: folder.id,
    folderName: folder.name,
    folderColor: folder.color,
    name,
    matchField: input.matchField,
    matchOperator: input.matchOperator,
    matchValue,
    markAsRead: Boolean(markAsRead),
    isActive: Boolean(isActive),
    priority,
    createdAt,
  };
}

export async function updateFolderRoutingRule(
  db: D1Database,
  user: SessionUser,
  ruleId: string,
  patch: UpdateFolderRuleInput,
): Promise<FolderRoutingRule> {
  const uid = String(user.id);
  const existing = await first<RuleRow>(
    db,
    'SELECT * FROM folder_routing_rules WHERE id = ? AND user_id = ?',
    ruleId,
    uid,
  );
  if (!existing) throw notFound('Folder rule not found.');

  const folderId = patch.folderId ?? existing.folder_id;
  const folder = await assertCustomFolder(db, user, folderId);

  let mailboxIdStr = existing.mailbox_id;
  if (patch.mailboxId !== undefined) {
    if (patch.mailboxId === null) {
      mailboxIdStr = null;
    } else {
      await assertMailbox(db, user, patch.mailboxId);
      mailboxIdStr = String(patch.mailboxId);
    }
  }
  if (folder.mailbox_id !== null) {
    if (mailboxIdStr === null) {
      mailboxIdStr = folder.mailbox_id;
    } else if (mailboxIdStr !== folder.mailbox_id) {
      throw badRequest('Target folder belongs to a different business mailbox.');
    }
  }

  const name = patch.name === undefined ? existing.name : patch.name.trim().slice(0, 80);
  const matchValue = patch.matchValue === undefined ? existing.match_value : patch.matchValue.trim().slice(0, 200);
  if (!name) throw badRequest('Rule name is required.');
  if (!matchValue) throw badRequest('Match value is required.');

  const matchField = patch.matchField ?? existing.match_field;
  const matchOperator = patch.matchOperator ?? existing.match_operator;
  const markAsRead = patch.markAsRead === undefined ? existing.mark_as_read : patch.markAsRead ? 1 : 0;
  const isActive = patch.isActive === undefined ? existing.is_active : patch.isActive ? 1 : 0;
  const priority = patch.priority === undefined ? existing.priority : patch.priority;

  await run(
    db,
    `UPDATE folder_routing_rules
        SET mailbox_id = ?, folder_id = ?, name = ?, match_field = ?, match_operator = ?,
            match_value = ?, mark_as_read = ?, is_active = ?, priority = ?
      WHERE id = ? AND user_id = ?`,
    mailboxIdStr,
    folder.id,
    name,
    matchField,
    matchOperator,
    matchValue,
    markAsRead,
    isActive,
    priority,
    existing.id,
    uid,
  );

  return {
    id: existing.id,
    userId: uid,
    mailboxId: mailboxIdStr,
    folderId: folder.id,
    folderName: folder.name,
    folderColor: folder.color,
    name,
    matchField,
    matchOperator,
    matchValue,
    markAsRead: Boolean(markAsRead),
    isActive: Boolean(isActive),
    priority,
    createdAt: existing.created_at,
  };
}

export async function deleteFolderRoutingRule(
  db: D1Database,
  user: SessionUser,
  ruleId: string,
): Promise<void> {
  const res = await run(
    db,
    'DELETE FROM folder_routing_rules WHERE id = ? AND user_id = ?',
    ruleId,
    String(user.id),
  );
  if (!res.meta.changes) throw notFound('Folder rule not found.');
}

// ── One-Click "Run Rules on Existing Inbox" (scans up to 200 unfiled threads) ───────────────

export async function runFolderRulesOnInbox(
  db: D1Database,
  user: SessionUser,
  opts: { mailboxId?: number | null } = {},
): Promise<RunFolderRulesResult> {
  const access = await accessibleMailboxes(db, user);
  let targetMailboxIds: number[];

  if (opts.mailboxId !== undefined && opts.mailboxId !== null) {
    await assertMailbox(db, user, opts.mailboxId);
    targetMailboxIds = [opts.mailboxId];
  } else {
    targetMailboxIds = access.map((a) => a.mailboxId);
  }
  if (!targetMailboxIds.length) return { scanned: 0, filed: 0, markedRead: 0 };

  const activeRules = (await listFolderRoutingRules(db, user, opts.mailboxId)).filter((r) => r.isActive);
  if (!activeRules.length) return { scanned: 0, filed: 0, markedRead: 0 };

  // Fetch up to 200 recent unfiled Inbox threads strictly within the user's accessible mailboxes.
  const threads = await all<{
    id: number;
    mailbox_id: number;
    subject: string;
    snippet: string;
    unread_count: number;
  }>(
    db,
    `SELECT id, mailbox_id, subject, snippet, unread_count
       FROM threads
      WHERE mailbox_id IN (${placeholders(targetMailboxIds.length)})
        AND folder = 'inbox'
        AND folder_id IS NULL
        AND snoozed_until IS NULL
        AND message_count > 0
      ORDER BY last_message_at DESC
      LIMIT 200`,
    ...targetMailboxIds,
  );

  if (!threads.length) return { scanned: 0, filed: 0, markedRead: 0 };

  // Load latest inbound sender & body text per thread in chunked D1 queries (stays well under 100 bind params).
  const senderByThread = new Map<number, { fromAddr: string; bodyText: string }>();
  const CHUNK = 80;
  for (let i = 0; i < threads.length; i += CHUNK) {
    const ids = threads.slice(i, i + CHUNK).map((t) => t.id);
    const msgs = await all<{
      thread_id: number;
      direction: string;
      from_addr: string;
      text: string | null;
    }>(
      db,
      `SELECT m.thread_id, m.direction, m.from_addr, substr(COALESCE(b.text, ''), 1, 3000) AS text
         FROM messages m
         LEFT JOIN message_bodies b ON b.message_id = m.id
        WHERE m.thread_id IN (${placeholders(ids.length)}) AND m.status != 'draft'
        ORDER BY CASE WHEN m.direction = 'in' THEN 0 ELSE 1 END ASC, m.sent_at DESC, m.id DESC`,
      ...ids,
    );
    for (const msg of msgs) {
      if (!senderByThread.has(msg.thread_id)) {
        senderByThread.set(msg.thread_id, {
          fromAddr: msg.from_addr ?? '',
          bodyText: msg.text ?? '',
        });
      }
    }
  }

  const now = Date.now();
  const affectedMailboxes = new Set<number>();
  const updates: Array<{ threadId: number; folderId: string; markAsRead: boolean; wasUnread: boolean }> = [];

  for (const t of threads) {
    const meta = senderByThread.get(t.id);
    const match = matchFromList(activeRules, t.mailbox_id, {
      senderEmail: meta?.fromAddr ?? '',
      subject: t.subject ?? '',
      snippetOrBody: meta?.bodyText || t.snippet || '',
    });
    if (match) {
      updates.push({
        threadId: t.id,
        folderId: match.folderId,
        markAsRead: match.markAsRead,
        wasUnread: t.unread_count > 0,
      });
      affectedMailboxes.add(t.mailbox_id);
    }
  }

  if (!updates.length) return { scanned: threads.length, filed: 0, markedRead: 0 };

  let markedRead = 0;
  const BATCH_SIZE = 40;
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const slice = updates.slice(i, i + BATCH_SIZE);
    const stmts: D1PreparedStatement[] = [];
    for (const u of slice) {
      if (u.markAsRead) {
        if (u.wasUnread) markedRead += 1;
        stmts.push(
          db
            .prepare('UPDATE threads SET folder_id = ?, unread_count = 0, updated_at = ? WHERE id = ?')
            .bind(u.folderId, now, u.threadId),
          db
            .prepare('UPDATE messages SET is_read = 1 WHERE thread_id = ? AND is_read = 0')
            .bind(u.threadId),
        );
      } else {
        stmts.push(
          db
            .prepare('UPDATE threads SET folder_id = ?, updated_at = ? WHERE id = ?')
            .bind(u.folderId, now, u.threadId),
        );
      }
    }
    await db.batch(stmts);
  }

  if (affectedMailboxes.size) {
    await db.batch([...affectedMailboxes].map((m) => bumpState(db, m)));
  }

  return {
    scanned: threads.length,
    filed: updates.length,
    markedRead,
  };
}

// ── One-Click Thread Action: "Always move emails from this sender..." ────────────────────────
// Creates (or reuses) target folder, saves an active folder_routing_rules entry for user_id,
// moves the active thread + optionally all other unfiled Inbox threads from the same sender/domain.
export async function createQuickSenderRule(
  db: D1Database,
  user: SessionUser,
  input: QuickFolderRuleInput,
): Promise<QuickFolderRuleResult> {
  const threadAccess = await assertThread(db, user, input.threadId);
  const mailboxId = threadAccess.mailboxId;

  const normalizedEmail = normalizeAddress(input.senderEmail.trim());
  if (!normalizedEmail || !isValidAddress(normalizedEmail)) {
    throw badRequest('Enter a valid sender email address.');
  }

  const domain = extractDomain(normalizedEmail);
  if (input.matchType === 'entire_domain' && !domain) {
    throw badRequest('Could not extract a domain from this sender address.');
  }

  const matchField: RuleMatchField = input.matchType === 'entire_domain' ? 'sender_domain' : 'sender_email';
  const matchOperator: RuleMatchOperator = 'equals';
  const matchValue = input.matchType === 'entire_domain' ? `@${domain}` : normalizedEmail;
  const ruleName =
    input.matchType === 'entire_domain'
      ? `Always move @${domain}`
      : `Always move ${normalizedEmail}`;

  // Resolve target folder: create inline if newFolderName is provided, otherwise use selected folderId.
  let folder: CustomFolder;
  const newName = input.newFolderName?.trim();
  if (newName) {
    const existing = (await listCustomFolders(db, user, mailboxId)).find(
      (f) => f.name.toLowerCase() === newName.toLowerCase() && (f.mailboxId === String(mailboxId) || f.mailboxId === null),
    );
    folder = existing ?? (await createCustomFolder(db, user, {
      name: newName,
      color: input.newFolderColor ?? undefined,
      mailboxId,
    }));
  } else if (input.folderId?.trim()) {
    const verified = await assertCustomFolder(db, user, input.folderId.trim());
    if (verified.mailbox_id !== null && Number(verified.mailbox_id) !== mailboxId) {
      throw badRequest('Selected folder belongs to a different business mailbox.');
    }
    const listed = await listCustomFolders(db, user, mailboxId);
    folder = listed.find((f) => f.id === verified.id) ?? {
      id: verified.id,
      userId: verified.user_id,
      mailboxId: verified.mailbox_id,
      name: verified.name,
      color: verified.color,
      unreadCount: 0,
      threadCount: 0,
      createdAt: verified.created_at,
    };
  } else {
    throw badRequest('Choose an existing folder or enter a new folder name.');
  }

  // Create active routing rule scoped strictly to this user and mailbox.
  const rule = await createFolderRoutingRule(db, user, {
    name: ruleName.slice(0, 80),
    mailboxId,
    folderId: folder.id,
    matchField,
    matchOperator,
    matchValue,
    markAsRead: !!input.markAsRead,
    isActive: true,
  });

  // Collect current thread + any other unfiled Inbox threads from this sender/domain in this mailbox.
  const targetThreadIds = new Set<number>([threadAccess.threadId]);
  if (input.moveExisting !== false) {
    const inboxThreads = await all<{ id: number }>(
      db,
      `SELECT id
         FROM threads
        WHERE mailbox_id = ?
          AND folder = 'inbox'
          AND folder_id IS NULL
          AND snoozed_until IS NULL
          AND message_count > 0
        ORDER BY last_message_at DESC
        LIMIT 200`,
      mailboxId,
    );

    const candidateIds = inboxThreads.map((t) => t.id).filter((id) => id !== threadAccess.threadId);
    const CHUNK = 80;
    for (let i = 0; i < candidateIds.length; i += CHUNK) {
      const ids = candidateIds.slice(i, i + CHUNK);
      const msgs = await all<{ thread_id: number; from_addr: string }>(
        db,
        `SELECT thread_id, from_addr
           FROM messages
          WHERE thread_id IN (${placeholders(ids.length)}) AND status != 'draft'
          ORDER BY CASE WHEN direction = 'in' THEN 0 ELSE 1 END ASC, sent_at DESC, id DESC`,
        ...ids,
      );
      const seen = new Set<number>();
      for (const m of msgs) {
        if (seen.has(m.thread_id)) continue;
        seen.add(m.thread_id);
        if (matchesFolderRule(rule, { senderEmail: m.from_addr ?? '', subject: '', snippetOrBody: '' })) {
          targetThreadIds.add(m.thread_id);
        }
      }
    }
  }

  const moveIds = [...targetThreadIds];
  const now = Date.now();
  const markRead = !!input.markAsRead;
  const BATCH = 40;
  for (let i = 0; i < moveIds.length; i += BATCH) {
    const slice = moveIds.slice(i, i + BATCH);
    const stmts: D1PreparedStatement[] = [];
    for (const tid of slice) {
      if (markRead) {
        stmts.push(
          db
            .prepare(
              `UPDATE threads
                  SET folder_id = ?,
                      folder = CASE WHEN folder IN ('trash', 'spam', 'archive') THEN 'inbox' ELSE folder END,
                      snoozed_until = NULL,
                      unread_count = 0,
                      updated_at = ?
                WHERE id = ?`,
            )
            .bind(folder.id, now, tid),
          db.prepare('UPDATE messages SET is_read = 1 WHERE thread_id = ? AND is_read = 0').bind(tid),
        );
      } else {
        stmts.push(
          db
            .prepare(
              `UPDATE threads
                  SET folder_id = ?,
                      folder = CASE WHEN folder IN ('trash', 'spam', 'archive') THEN 'inbox' ELSE folder END,
                      snoozed_until = NULL,
                      updated_at = ?
                WHERE id = ?`,
            )
            .bind(folder.id, now, tid),
        );
      }
    }
    await db.batch(stmts);
  }

  await db.batch([bumpState(db, mailboxId)]);

  return {
    rule,
    folder,
    movedCount: moveIds.length,
  };
}
