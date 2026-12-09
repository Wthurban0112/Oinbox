// Custom Email Folders service (CRUD + safe delete + move threads to/from folders).
// Strictly enforces OpenInbox user session auth & multi-tenant isolation by user_id and mailbox_id.
import type { SessionUser } from '../worker/types';
import { all, first, placeholders, run } from '../worker/db/db';
import { accessibleMailboxes, assertMailbox, assertThread } from '../worker/auth/access';
import { badRequest, notFound } from '../worker/lib/errors';
import { bumpState } from '../worker/services/mailboxes';
import type { CreateFolderInput, CustomFolder, UpdateFolderInput } from './types';

interface FolderRow {
  id: string;
  user_id: string;
  mailbox_id: string | null;
  name: string;
  color: string;
  created_at: string;
}

const DEFAULT_FOLDER_COLOR = '#64748b';
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function cleanColor(raw: string | undefined): string {
  if (!raw) return DEFAULT_FOLDER_COLOR;
  const trimmed = raw.trim().toLowerCase();
  return HEX_RE.test(trimmed) ? trimmed : DEFAULT_FOLDER_COLOR;
}

export async function listCustomFolders(
  db: D1Database,
  user: SessionUser,
  mailboxId?: number | null,
): Promise<CustomFolder[]> {
  const uid = String(user.id);
  const access = await accessibleMailboxes(db, user);
  const accessibleIds = access.map((a) => a.mailboxId);

  let scopeMailboxIds: number[];
  let rows: FolderRow[];

  if (mailboxId !== undefined && mailboxId !== null) {
    await assertMailbox(db, user, mailboxId);
    scopeMailboxIds = [mailboxId];
    rows = await all<FolderRow>(
      db,
      `SELECT id, user_id, mailbox_id, name, color, created_at
         FROM custom_folders
        WHERE user_id = ? AND (mailbox_id = ? OR mailbox_id IS NULL)
        ORDER BY LOWER(name) ASC, created_at ASC`,
      uid,
      String(mailboxId),
    );
  } else {
    scopeMailboxIds = accessibleIds;
    rows = await all<FolderRow>(
      db,
      `SELECT id, user_id, mailbox_id, name, color, created_at
         FROM custom_folders
        WHERE user_id = ?
        ORDER BY LOWER(name) ASC, created_at ASC`,
      uid,
    );
    const allowedSet = new Set(accessibleIds.map(String));
    rows = rows.filter((r) => r.mailbox_id === null || allowedSet.has(r.mailbox_id));
  }

  if (!rows.length) return [];

  const counts = new Map<string, { unread: number; total: number }>();
  if (scopeMailboxIds.length) {
    const folderIds = rows.map((r) => r.id);
    const statRows = await all<{ folder_id: string; unread_n: number; total_n: number }>(
      db,
      `SELECT folder_id,
              SUM(CASE WHEN unread_count > 0 THEN 1 ELSE 0 END) AS unread_n,
              COUNT(*) AS total_n
         FROM threads
        WHERE mailbox_id IN (${placeholders(scopeMailboxIds.length)})
          AND folder_id IN (${placeholders(folderIds.length)})
          AND folder NOT IN ('trash', 'spam')
        GROUP BY folder_id`,
      ...scopeMailboxIds,
      ...folderIds,
    );
    for (const s of statRows) {
      counts.set(s.folder_id, { unread: s.unread_n ?? 0, total: s.total_n ?? 0 });
    }
  }

  return rows.map((r) => {
    const c = counts.get(r.id);
    return {
      id: r.id,
      userId: r.user_id,
      mailboxId: r.mailbox_id,
      name: r.name,
      color: r.color || DEFAULT_FOLDER_COLOR,
      unreadCount: c?.unread ?? 0,
      threadCount: c?.total ?? 0,
      createdAt: r.created_at,
    };
  });
}

export async function assertCustomFolder(
  db: D1Database,
  user: SessionUser,
  folderId: string,
): Promise<FolderRow> {
  const row = await first<FolderRow>(
    db,
    'SELECT id, user_id, mailbox_id, name, color, created_at FROM custom_folders WHERE id = ? AND user_id = ?',
    folderId,
    String(user.id),
  );
  if (!row) throw notFound('Folder not found.');
  if (row.mailbox_id !== null) {
    await assertMailbox(db, user, Number(row.mailbox_id));
  }
  return row;
}

export async function createCustomFolder(
  db: D1Database,
  user: SessionUser,
  input: CreateFolderInput,
): Promise<CustomFolder> {
  const uid = String(user.id);
  const name = input.name.trim().slice(0, 50);
  if (!name) throw badRequest('Folder name is required.');

  let mailboxIdStr: string | null = null;
  if (input.mailboxId !== undefined && input.mailboxId !== null) {
    await assertMailbox(db, user, input.mailboxId);
    mailboxIdStr = String(input.mailboxId);
  }

  // Prevent duplicate folder names within the same user & mailbox scope.
  const duplicate = mailboxIdStr
    ? await first<{ id: string }>(
        db,
        'SELECT id FROM custom_folders WHERE user_id = ? AND mailbox_id = ? AND LOWER(name) = LOWER(?)',
        uid,
        mailboxIdStr,
        name,
      )
    : await first<{ id: string }>(
        db,
        'SELECT id FROM custom_folders WHERE user_id = ? AND mailbox_id IS NULL AND LOWER(name) = LOWER(?)',
        uid,
        name,
      );
  if (duplicate) throw badRequest(`A folder named "${name}" already exists.`);

  const id = crypto.randomUUID();
  const color = cleanColor(input.color);
  const createdAt = new Date().toISOString();

  await run(
    db,
    'INSERT INTO custom_folders (id, user_id, mailbox_id, name, color, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    uid,
    mailboxIdStr,
    name,
    color,
    createdAt,
  );

  return {
    id,
    userId: uid,
    mailboxId: mailboxIdStr,
    name,
    color,
    unreadCount: 0,
    threadCount: 0,
    createdAt,
  };
}

export async function updateCustomFolder(
  db: D1Database,
  user: SessionUser,
  folderId: string,
  patch: UpdateFolderInput,
): Promise<CustomFolder> {
  const existing = await assertCustomFolder(db, user, folderId);
  const nextName = patch.name === undefined ? existing.name : patch.name.trim().slice(0, 50);
  if (!nextName) throw badRequest('Folder name is required.');
  const nextColor = patch.color === undefined ? existing.color : cleanColor(patch.color);

  await run(
    db,
    'UPDATE custom_folders SET name = ?, color = ? WHERE id = ? AND user_id = ?',
    nextName,
    nextColor,
    existing.id,
    String(user.id),
  );

  const list = await listCustomFolders(db, user);
  const updated = list.find((f) => f.id === existing.id);
  return (
    updated ?? {
      id: existing.id,
      userId: existing.user_id,
      mailboxId: existing.mailbox_id,
      name: nextName,
      color: nextColor,
      unreadCount: 0,
      threadCount: 0,
      createdAt: existing.created_at,
    }
  );
}

// Safely deletes a custom folder and resets all of its threads back to folder_id = NULL (Inbox).
// Never deletes any email threads or messages.
export async function deleteCustomFolder(
  db: D1Database,
  user: SessionUser,
  folderId: string,
): Promise<{ movedBackToInbox: number }> {
  const existing = await assertCustomFolder(db, user, folderId);
  const access = await accessibleMailboxes(db, user);
  const mailboxIds = existing.mailbox_id !== null ? [Number(existing.mailbox_id)] : access.map((a) => a.mailboxId);
  const now = Date.now();

  let affectedRows = 0;
  if (mailboxIds.length) {
    const affectedBoxes = await all<{ mailbox_id: number; cnt: number }>(
      db,
      `SELECT mailbox_id, COUNT(*) AS cnt
         FROM threads
        WHERE folder_id = ? AND mailbox_id IN (${placeholders(mailboxIds.length)})
        GROUP BY mailbox_id`,
      existing.id,
      ...mailboxIds,
    );
    affectedRows = affectedBoxes.reduce((sum, r) => sum + (r.cnt ?? 0), 0);

    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `UPDATE threads
              SET folder_id = NULL,
                  folder = CASE WHEN folder NOT IN ('trash', 'spam') THEN 'inbox' ELSE folder END,
                  updated_at = ?
            WHERE folder_id = ? AND mailbox_id IN (${placeholders(mailboxIds.length)})`,
        )
        .bind(now, existing.id, ...mailboxIds),
      db.prepare('DELETE FROM folder_routing_rules WHERE folder_id = ? AND user_id = ?').bind(existing.id, String(user.id)),
      db.prepare('DELETE FROM custom_folders WHERE id = ? AND user_id = ?').bind(existing.id, String(user.id)),
      ...affectedBoxes.map((b) => bumpState(db, b.mailbox_id)),
    ];
    await db.batch(stmts);
  } else {
    await db.batch([
      db.prepare('DELETE FROM folder_routing_rules WHERE folder_id = ? AND user_id = ?').bind(existing.id, String(user.id)),
      db.prepare('DELETE FROM custom_folders WHERE id = ? AND user_id = ?').bind(existing.id, String(user.id)),
    ]);
  }

  return { movedBackToInbox: affectedRows };
}

export async function moveThreadsToFolder(
  db: D1Database,
  user: SessionUser,
  threadIds: number[],
  folderId: string | null,
): Promise<{ updated: number; folderId: string | null }> {
  const uniqueIds = [...new Set(threadIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (!uniqueIds.length) throw badRequest('Select at least one conversation.');
  if (uniqueIds.length > 500) throw badRequest('Too many conversations in one move.');

  const verified: { id: number; mailboxId: number }[] = [];
  for (const tid of uniqueIds) {
    const t = await assertThread(db, user, tid);
    verified.push({ id: t.threadId, mailboxId: t.mailboxId });
  }

  let targetFolder: FolderRow | null = null;
  if (folderId !== null) {
    targetFolder = await assertCustomFolder(db, user, folderId);
    if (targetFolder.mailbox_id !== null) {
      const targetBoxId = Number(targetFolder.mailbox_id);
      const mismatch = verified.some((t) => t.mailboxId !== targetBoxId);
      if (mismatch) {
        throw badRequest('This folder belongs to a different business mailbox.');
      }
    }
  }

  const now = Date.now();
  const affectedMailboxes = [...new Set(verified.map((t) => t.mailboxId))];
  const CHUNK = 90;

  for (let i = 0; i < verified.length; i += CHUNK) {
    const chunk = verified.slice(i, i + CHUNK).map((t) => t.id);
    if (targetFolder) {
      await run(
        db,
        `UPDATE threads
            SET folder_id = ?,
                folder = CASE WHEN folder IN ('trash', 'spam', 'archive') THEN 'inbox' ELSE folder END,
                snoozed_until = NULL,
                updated_at = ?
          WHERE id IN (${placeholders(chunk.length)})`,
        targetFolder.id,
        now,
        ...chunk,
      );
    } else {
      await run(
        db,
        `UPDATE threads
            SET folder_id = NULL,
                folder = 'inbox',
                snoozed_until = NULL,
                updated_at = ?
          WHERE id IN (${placeholders(chunk.length)})`,
        now,
        ...chunk,
      );
    }
  }

  if (affectedMailboxes.length) {
    await db.batch(affectedMailboxes.map((m) => bumpState(db, m)));
  }

  return { updated: verified.length, folderId: targetFolder?.id ?? null };
}
