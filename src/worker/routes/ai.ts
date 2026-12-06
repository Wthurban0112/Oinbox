// AI assistant API for signed-in users. Mounted behind requireUser in app.ts; every endpoint
// strictly validates mailbox/thread membership before reading or drafting mail.
import { Hono } from 'hono';
import type { AppBindings } from '../types';
import { body, intParam } from '../lib/validate';
import { aiChatSchema, aiDraftSchema } from '../../shared/schemas';
import { currentUser } from '../auth/middleware';
import { chatWithAssistant, draftThreadReply, resolveAiModel, summarizeThread } from '../services/ai';

export const ai = new Hono<AppBindings>();

ai.get('/ai/status', (c) => {
  currentUser(c);
  return c.json({
    available: Boolean(c.env.AI),
    model: resolveAiModel(c.env, c.get('settings')),
  });
});

ai.post('/ai/chat', async (c) => {
  const user = currentUser(c);
  const input = await body(c, aiChatSchema);
  return c.json(await chatWithAssistant(c.env, user, input));
});

ai.post('/ai/threads/:id/summarize', async (c) => {
  const user = currentUser(c);
  return c.json(await summarizeThread(c.env, user, intParam(c, 'id')));
});

ai.post('/ai/threads/:id/draft', async (c) => {
  const user = currentUser(c);
  const input = await body(c, aiDraftSchema);
  return c.json(await draftThreadReply(c.env, user, intParam(c, 'id'), input));
});
