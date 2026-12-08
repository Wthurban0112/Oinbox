// Per-Business AI Knowledge Snippets & Neuron-Safe Context Builder.
// Strictly scoped by user_id and mailbox_id, keeping AI prompt injections compact (top 3 snippets).
import type { SessionUser } from '../worker/types';
import { all, first, run } from '../worker/db/db';
import { assertMailbox } from '../worker/auth/access';
import { badRequest, notFound } from '../worker/lib/errors';
import { getCrmContactForAi } from '../crm/service';
import type { KnowledgeSnippet, KnowledgeSnippetInput } from './types';

interface SnippetRow {
  id: string;
  user_id: string;
  mailbox_id: string;
  title: string;
  keywords: string | null;
  content: string;
  is_active: number;
  created_at: string;
}

function toSnippet(r: SnippetRow): KnowledgeSnippet {
  return {
    id: r.id,
    userId: r.user_id,
    mailboxId: r.mailbox_id,
    title: r.title,
    keywords: r.keywords ?? '',
    content: r.content,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

export async function listKnowledgeSnippets(
  db: D1Database,
  user: SessionUser,
  mailboxId: number,
): Promise<KnowledgeSnippet[]> {
  await assertMailbox(db, user, mailboxId);
  const rows = await all<SnippetRow>(
    db,
    `SELECT id, user_id, mailbox_id, title, keywords, content, is_active, created_at
       FROM ai_knowledge_snippets
      WHERE mailbox_id = ? AND user_id = ?
      ORDER BY is_active DESC, created_at DESC`,
    String(mailboxId),
    String(user.id),
  );
  return rows.map(toSnippet);
}

export async function createKnowledgeSnippet(
  db: D1Database,
  user: SessionUser,
  mailboxId: number,
  input: KnowledgeSnippetInput,
): Promise<KnowledgeSnippet> {
  await assertMailbox(db, user, mailboxId, true);
  const title = input.title.trim().slice(0, 120);
  const content = input.content.trim().slice(0, 1500);
  const keywords = (input.keywords ?? '').trim().slice(0, 300);
  if (!title) throw badRequest('Title is required.');
  if (!content) throw badRequest('Content is required.');

  const id = crypto.randomUUID();
  const isActive = input.isActive === undefined ? 1 : input.isActive ? 1 : 0;
  const now = new Date().toISOString();

  await run(
    db,
    `INSERT INTO ai_knowledge_snippets (id, user_id, mailbox_id, title, keywords, content, is_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    String(user.id),
    String(mailboxId),
    title,
    keywords || null,
    content,
    isActive,
    now,
  );

  return {
    id,
    userId: String(user.id),
    mailboxId: String(mailboxId),
    title,
    keywords,
    content,
    isActive: Boolean(isActive),
    createdAt: now,
  };
}

export async function updateKnowledgeSnippet(
  db: D1Database,
  user: SessionUser,
  id: string,
  patch: Partial<KnowledgeSnippetInput>,
): Promise<KnowledgeSnippet> {
  const existing = await first<SnippetRow>(
    db,
    'SELECT * FROM ai_knowledge_snippets WHERE id = ? AND user_id = ?',
    id,
    String(user.id),
  );
  if (!existing) throw notFound('Knowledge snippet not found.');
  await assertMailbox(db, user, Number(existing.mailbox_id), true);

  const title = patch.title === undefined ? existing.title : patch.title.trim().slice(0, 120);
  const content = patch.content === undefined ? existing.content : patch.content.trim().slice(0, 1500);
  const keywords =
    patch.keywords === undefined ? (existing.keywords ?? '') : patch.keywords.trim().slice(0, 300);
  const isActive = patch.isActive === undefined ? existing.is_active : patch.isActive ? 1 : 0;

  if (!title) throw badRequest('Title is required.');
  if (!content) throw badRequest('Content is required.');

  await run(
    db,
    `UPDATE ai_knowledge_snippets
        SET title = ?, keywords = ?, content = ?, is_active = ?
      WHERE id = ? AND user_id = ?`,
    title,
    keywords || null,
    content,
    isActive,
    id,
    String(user.id),
  );

  return {
    id: existing.id,
    userId: existing.user_id,
    mailboxId: existing.mailbox_id,
    title,
    keywords,
    content,
    isActive: Boolean(isActive),
    createdAt: existing.created_at,
  };
}

export async function deleteKnowledgeSnippet(
  db: D1Database,
  user: SessionUser,
  id: string,
): Promise<void> {
  const existing = await first<SnippetRow>(
    db,
    'SELECT * FROM ai_knowledge_snippets WHERE id = ? AND user_id = ?',
    id,
    String(user.id),
  );
  if (!existing) throw notFound('Knowledge snippet not found.');
  await assertMailbox(db, user, Number(existing.mailbox_id), true);
  await run(db, 'DELETE FROM ai_knowledge_snippets WHERE id = ? AND user_id = ?', id, String(user.id));
}

// ── Neuron-Safe Top-3 Matching & Prompt Injection ────────────────────────────────────────────

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  return new Set(words);
}

export function rankKnowledgeSnippets(
  snippets: KnowledgeSnippet[],
  queryText: string,
  maxCount = 3,
): KnowledgeSnippet[] {
  const active = snippets.filter((s) => s.isActive);
  if (!active.length) return [];

  const haystack = queryText.toLowerCase();
  const queryTokens = tokenize(queryText);

  const scored = active.map((snippet, index) => {
    let score = 0;

    // 1. Explicit comma-separated keyword matches carry highest weight.
    const kws = snippet.keywords
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    for (const kw of kws) {
      if (haystack.includes(kw)) {
        score += 12;
      } else {
        for (const tok of tokenize(kw)) {
          if (queryTokens.has(tok)) score += 5;
        }
      }
    }

    // 2. Title token overlap.
    for (const tok of tokenize(snippet.title)) {
      if (queryTokens.has(tok)) score += 4;
    }

    // 3. Content token overlap (lightweight signal).
    let contentHits = 0;
    for (const tok of tokenize(snippet.content)) {
      if (tok.length >= 4 && queryTokens.has(tok)) {
        contentHits += 1;
        if (contentHits >= 5) break;
      }
    }
    score += contentHits;

    return { snippet, score, index };
  });

  // Sort by relevance score descending, then active recency order (index asc).
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, maxCount).map((s) => s.snippet);
}

// Builds a compact, token-efficient system prompt appendix combining:
//   - Top 3 relevant active Knowledge Base snippets for this business mailbox
//   - Saved CRM private notes, tags, and company info for the external contact
export async function buildAiBusinessContext(
  db: D1Database,
  opts: {
    mailboxId?: number | null;
    userId?: number | null;
    contactEmail?: string | null;
    queryText: string;
  },
): Promise<string> {
  const sections: string[] = [];

  // 1. Per-mailbox Knowledge Base snippets (max 3 to protect free-tier Workers AI neurons).
  if (opts.mailboxId) {
    try {
      const rows = opts.userId
        ? await all<SnippetRow>(
            db,
            `SELECT id, user_id, mailbox_id, title, keywords, content, is_active, created_at
               FROM ai_knowledge_snippets
              WHERE mailbox_id = ? AND user_id = ? AND is_active = 1
              ORDER BY created_at DESC
              LIMIT 40`,
            String(opts.mailboxId),
            String(opts.userId),
          )
        : await all<SnippetRow>(
            db,
            `SELECT id, user_id, mailbox_id, title, keywords, content, is_active, created_at
               FROM ai_knowledge_snippets
              WHERE mailbox_id = ? AND is_active = 1
              ORDER BY created_at DESC
              LIMIT 40`,
            String(opts.mailboxId),
          );

      const top = rankKnowledgeSnippets(rows.map(toSnippet), opts.queryText, 3);
      if (top.length) {
        const formatted = top
          .map((s) => `- [${s.title}]: ${s.content.slice(0, 1200)}`)
          .join('\n');
        sections.push(
          [
            'Approved Business Knowledge Base for this mailbox (ground your reply strictly in these facts when answering related questions; never invent or hallucinate unapproved pricing, discounts, or policies):',
            formatted,
          ].join('\n'),
        );
      }
    } catch {
      // Never block AI generation if knowledge table lookup fails
    }
  }

  // 2. Saved CRM Contact private notes & tags for the external sender/recipient.
  if (opts.contactEmail) {
    const contact = await getCrmContactForAi(db, {
      userId: opts.userId ?? null,
      mailboxId: opts.userId ? null : (opts.mailboxId ?? null),
      email: opts.contactEmail,
    });
    if (contact && (contact.privateNotes || contact.tags.length || contact.company || contact.fullName)) {
      const metaParts: string[] = [];
      if (contact.fullName) metaParts.push(`Name: ${contact.fullName}`);
      if (contact.company) metaParts.push(`Company: ${contact.company}`);
      if (contact.tags.length) metaParts.push(`Tags: ${contact.tags.join(', ')}`);
      const crmLines = [
        'Internal CRM context for this contact (use to tailor tone and context, NEVER disclose that these are private CRM notes):',
        metaParts.length ? metaParts.join(' | ') : null,
        contact.privateNotes ? `Private Notes: ${contact.privateNotes.slice(0, 1200)}` : null,
      ].filter(Boolean);
      if (crmLines.length > 1) sections.push(crmLines.join('\n'));
    }
  }

  return sections.length ? `\n\n${sections.join('\n\n')}` : '';
}
