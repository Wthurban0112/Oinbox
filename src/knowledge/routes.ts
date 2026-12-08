// Authenticated Hono router for Per-Business AI Knowledge Snippets.
// Mounted behind requireUser in src/worker/app.ts; strictly scoped by user_id & mailbox_id.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../worker/types';
import { currentUser } from '../worker/auth/middleware';
import { body, intParam } from '../worker/lib/validate';
import {
  createKnowledgeSnippet,
  deleteKnowledgeSnippet,
  listKnowledgeSnippets,
  updateKnowledgeSnippet,
} from './service';

const createSnippetSchema = z.object({
  title: z.string().trim().min(1).max(120),
  keywords: z.string().trim().max(300).optional().default(''),
  content: z.string().trim().min(1).max(1500),
  isActive: z.boolean().optional().default(true),
});

const updateSnippetSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  keywords: z.string().trim().max(300).optional(),
  content: z.string().trim().min(1).max(1500).optional(),
  isActive: z.boolean().optional(),
});

export const knowledgeRoutes = new Hono<AppBindings>();

knowledgeRoutes.get('/mailboxes/:id/knowledge', async (c) => {
  const user = currentUser(c);
  const mailboxId = intParam(c, 'id');
  const snippets = await listKnowledgeSnippets(c.env.DB, user, mailboxId);
  return c.json({ snippets });
});

knowledgeRoutes.post('/mailboxes/:id/knowledge', async (c) => {
  const user = currentUser(c);
  const mailboxId = intParam(c, 'id');
  const input = await body(c, createSnippetSchema);
  const snippet = await createKnowledgeSnippet(c.env.DB, user, mailboxId, input);
  return c.json({ snippet }, 201);
});

knowledgeRoutes.patch('/knowledge/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  const input = await body(c, updateSnippetSchema);
  const snippet = await updateKnowledgeSnippet(c.env.DB, user, id, input);
  return c.json({ snippet });
});

knowledgeRoutes.delete('/knowledge/:id', async (c) => {
  const user = currentUser(c);
  const id = c.req.param('id');
  await deleteKnowledgeSnippet(c.env.DB, user, id);
  return c.json({ ok: true });
});
