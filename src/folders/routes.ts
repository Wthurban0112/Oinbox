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
import {
  createFolderRoutingRule,
  createQuickSenderRule,
  deleteFolderRoutingRule,
  listFolderRoutingRules,
  runFolderRulesOnInbox,
  updateFolderRoutingRule,
} from './routing';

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

const matchFieldEnum = z.enum(['sender_email', 'sender_domain', 'subject', 'body_or_subject']);
const matchOperatorEnum = z.enum(['contains', 'equals', 'ends_with']);

const createRuleSchema = z.object({
  name: z.string().trim().min(1).max(80),
  mailboxId: z.number().int().positive().nullable().optional(),
  folderId: z.string().trim().min(1).max(64),
  matchField: matchFieldEnum,
  matchOperator: matchOperatorEnum,
  matchValue: z.string().trim().min(1).max(200),
  markAsRead: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  priority: z.number().int().min(0).max(10_000).optional(),
});

const updateRuleSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  mailboxId: z.number().int().positive().nullable().optional(),
  folderId: z.string().trim().min(1).max(64).optional(),
  matchField: matchFieldEnum.optional(),
  matchOperator: matchOperatorEnum.optional(),
  matchValue: z.string().trim().min(1).max(200).optional(),
  markAsRead: z.boolean().optional(),
  isActive: z.boolean().optional(),
  priority: z.number().int().min(0).max(10_000).optional(),
});

const runRulesSchema = z.object({
  mailboxId: z.number().int().positive().nullable().optional(),
});

const quickRuleSchema = z.object({
  threadId: z.number().int().positive(),
  senderEmail: z.string().trim().email().max(254),
  matchType: z.enum(['exact_email', 'entire_domain']),
  folderId: z.string().trim().min(1).max(64).nullable().optional(),
  newFolderName: z.string().trim().min(1).max(50).nullable().optional(),
  newFolderColor: hexColor.nullable().optional(),
  markAsRead: z.boolean().optional().default(false),
  moveExisting: z.boolean().optional().default(true),
});

export const folderRoutes = new Hono<AppBindings>();

// ── Folder Routing Rules (registered before /folders/:id) ────────────────────────────────────

folderRoutes.get('/folders/rules', async (c) => {
  const user = currentUser(c);
  const rawMailbox = c.req.query('mailbox');
  let mailboxId: number | null | undefined;
  if (rawMailbox && rawMailbox !== 'all') {
    const parsed = Number(rawMailbox);
    if (!Number.isInteger(parsed) || parsed <= 0) throw badRequest('Invalid mailbox id.');
    mailboxId = parsed;
  }
  const rules = await listFolderRoutingRules(c.env.DB, user, mailboxId);
  return c.json({ rules });
});

folderRoutes.post('/folders/rules', async (c) => {
  const user = currentUser(c);
  const input = await body(c, createRuleSchema);
  const rule = await createFolderRoutingRule(c.env.DB, user, input);
  return c.json({ rule }, 201);
});

folderRoutes.post('/folders/rules/quick', async (c) => {
  const user = currentUser(c);
  const input = await body(c, quickRuleSchema);
  const result = await createQuickSenderRule(c.env.DB, user, input);
  return c.json(result, 201);
});

folderRoutes.post('/folders/rules/run', async (c) => {
  const user = currentUser(c);
  let mailboxId: number | null | undefined;
  const raw = await c.req.text();
  if (raw.trim()) {
    const parsed = runRulesSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw badRequest('Invalid request body.');
    mailboxId = parsed.data.mailboxId;
  }
  const result = await runFolderRulesOnInbox(c.env.DB, user, { mailboxId });
  return c.json(result);
});

folderRoutes.patch('/folders/rules/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  const input = await body(c, updateRuleSchema);
  const rule = await updateFolderRoutingRule(c.env.DB, user, id, input);
  return c.json({ rule });
});

folderRoutes.delete('/folders/rules/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  await deleteFolderRoutingRule(c.env.DB, user, id);
  return c.json({ ok: true });
});

// ── Custom Folders CRUD & Move ───────────────────────────────────────────────────────────────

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

folderRoutes.post('/folders/move', async (c) => {
  const user = currentUser(c);
  const input = await body(c, moveThreadsSchema);
  const result = await moveThreadsToFolder(c.env.DB, user, input.threadIds, input.folderId);
  return c.json({ ok: true, ...result });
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
