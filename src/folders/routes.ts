// Authenticated Hono router for Custom Email Folders.
// Mounted behind requireUser in src/worker/app.ts; strictly scoped by user_id and mailbox_id.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../worker/types';
import { currentUser } from '../worker/auth/middleware';
import { body } from '../worker/lib/validate';
import { badRequest } from '../worker/lib/errors';
import {
  createCustomFolder,
  deleteCustomFolder,
  listCustomFolders,
  moveThreadsToFolder,
  updateCustomFolder,
} from './service';

const hexColor = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a 6-digit hex color like #64748b.');

const createFolderSchema = z.object({
  name: z.string().trim().min(1).max(50),
  color: hexColor.optional(),
  mailboxId: z.number().int().positive().nullable().optional(),
});

const updateFolderSchema = z.object({
  name: z.string().trim().min(1).max(50).optional(),
  color: hexColor.optional(),
});

const moveThreadsSchema = z.object({
  threadIds: z.array(z.number().int().positive()).min(1).max(500),
  folderId: z.string().trim().min(1).max(64).nullable(),
});

export const folderRoutes = new Hono<AppBindings>();

folderRoutes.get('/folders', async (c) => {
  const user = currentUser(c);
  const rawMailbox = c.req.query('mailbox');
  let mailboxId: number | null | undefined;
  if (rawMailbox && rawMailbox !== 'all') {
    const parsed = Number(rawMailbox);
    if (!Number.isInteger(parsed) || parsed <= 0) throw badRequest('Invalid mailbox id.');
    mailboxId = parsed;
  }
  const folders = await listCustomFolders(c.env.DB, user, mailboxId);
  return c.json({ folders });
});

folderRoutes.post('/folders', async (c) => {
  const user = currentUser(c);
  const input = await body(c, createFolderSchema);
  const folder = await createCustomFolder(c.env.DB, user, input);
  return c.json({ folder }, 201);
});

folderRoutes.patch('/folders/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  const input = await body(c, updateFolderSchema);
  const folder = await updateCustomFolder(c.env.DB, user, id, input);
  return c.json({ folder });
});

folderRoutes.delete('/folders/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  const result = await deleteCustomFolder(c.env.DB, user, id);
  return c.json({ ok: true, ...result });
});

folderRoutes.post('/folders/move', async (c) => {
  const user = currentUser(c);
  const input = await body(c, moveThreadsSchema);
  const result = await moveThreadsToFolder(c.env.DB, user, input.threadIds, input.folderId);
  return c.json({ ok: true, ...result });
});
