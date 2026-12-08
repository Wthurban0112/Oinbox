// Neuron-safe Proactive Follow-Up Reminder engine (runs via daily Cloudflare Cron Trigger
// or manual POST /api/activity/run-followups).
//   1. Pending unsigned E-Signature documents (> 48h): deterministic SQL check -> 0 AI neurons.
//   2. Unanswered sent email threads (> 72h) on opted-in mailboxes (`proactive_followup_enabled = 1`):
//      hard-capped at MAX 3 AI follow-up drafts per daily run using lightweight @cf/meta/llama-3.1-8b-instruct.
//      Draft-only by design: follow-ups are saved in Drafts and NEVER sent automatically.
import type { Env } from '../worker/env';
import { all, first, placeholders } from '../worker/db/db';
import { newId } from '../worker/lib/ids';
import { parseJson } from '../worker/lib/json';
import { log } from '../worker/lib/log';
import { domainOf, isValidAddress, type Address } from '../worker/mail/address';
import { makeSnippet, textToHtml } from '../worker/mail/html';
import { buildReferences, newMessageId } from '../worker/mail/threading';
import { fitBody } from '../worker/services/bodies';
import { bumpState } from '../worker/services/mailboxes';
import { runAiCompletion } from '../worker/services/ai-providers';
import { logActivity } from './logger';
import type { RunFollowupsResult } from './types';

export const UNSIGNED_DOC_THRESHOLD_MS = 48 * 60 * 60 * 1000; // 48 hours
export const UNANSWERED_THREAD_THRESHOLD_MS = 72 * 60 * 60 * 1000; // 72 hours
const MAX_THREAD_AGE_MS = 30 * 24 * 60 * 60 * 1000; // ignore threads older than 30 days
export const MAX_AI_FOLLOWUP_DRAFTS_PER_RUN = 3;
export const LIGHTWEIGHT_FOLLOWUP_MODEL = '@cf/meta/llama-3.1-8b-instruct';

const NO_REPLY = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|postmaster|notifications?|alerts?|bounce)@/i;

function extractWorkersAiText(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const obj = raw as { response?: unknown; choices?: Array<{ message?: { content?: unknown } }> };
  if (typeof obj.response === 'string') return obj.response.trim();
  const content = obj.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content.trim() : '';
}

function cleanFollowupDraft(raw: string): string {
  return raw
    .replace(/^```(?:text|markdown|email)?\s*/i, '')
    .replace(/```\s*$/, '')
    .replace(/^subject:\s*[^\n]*\n+/i, '')
    .trim();
}

async function generateFollowupDraftText(
  env: Env,
  input: {
    senderName: string;
    senderEmail: string;
    recipientName: string;
    recipientEmail: string;
    subject: string;
    lastSentSnippet: string;
    daysAgo: number;
    customPrompt: string;
  },
): Promise<{ text: string; modelUsed: string | null }> {
  const systemPrompt = [
    'You write brief, polite, professional email follow-up drafts.',
    'Output ONLY the plain-text email body (no Subject line, no markdown fences, 2-4 concise sentences).',
    'Never invent facts, prices, dates, or commitments not present in the context.',
    input.customPrompt.trim() ? `Mailbox tone/instructions: ${input.customPrompt.trim().slice(0, 600)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const userPrompt = [
    `Draft a short, friendly follow-up from ${input.senderName || input.senderEmail} to ${input.recipientName || input.recipientEmail}.`,
    `Original subject: "${input.subject}" (sent ~${input.daysAgo} days ago with no reply yet).`,
    input.lastSentSnippet ? `Excerpt of our last message: "${input.lastSentSnippet.slice(0, 600)}"` : '',
    'Gently check in and ask if they have any questions or would like to move forward.',
  ]
    .filter(Boolean)
    .join('\n');

  // 1. Prefer lightweight Workers AI 8B model to protect free-tier neurons.
  if (env.AI) {
    try {
      const raw = await (env.AI as unknown as { run: (m: string, body: Record<string, unknown>) => Promise<unknown> }).run(
        LIGHTWEIGHT_FOLLOWUP_MODEL,
        {
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: 240,
          temperature: 0.4,
        },
      );
      const cleaned = cleanFollowupDraft(extractWorkersAiText(raw));
      if (cleaned) return { text: cleaned, modelUsed: LIGHTWEIGHT_FOLLOWUP_MODEL };
    } catch {
      // Fall through to configured provider / deterministic fallback
    }
  }

  // 2. Fallback to OpenInbox's configured AI provider chain if available.
  try {
    const out = await runAiCompletion(env, {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: 240,
      temperature: 0.4,
    });
    const cleaned = cleanFollowupDraft(out.text);
    if (cleaned) return { text: cleaned, modelUsed: out.model };
  } catch {
    // Fall through to zero-neuron deterministic fallback
  }

  // 3. Zero-neuron deterministic template fallback.
  const greetingName = input.recipientName ? input.recipientName.split(/\s+/)[0] : 'there';
  const signoff = input.senderName || input.senderEmail;
  return {
    text: `Hi ${greetingName},\n\nJust following up on my note regarding "${input.subject}" from a few days ago. Please let me know if you have any questions or if there is a good time to connect.\n\nBest,\n${signoff}`,
    modelUsed: 'template',
  };
}

export async function runProactiveFollowups(
  env: Env,
  opts: { userId?: number; nowMs?: number } = {},
): Promise<RunFollowupsResult> {
  const db = env.DB;
  const now = opts.nowMs ?? Date.now();
  const docCutoff = now - UNSIGNED_DOC_THRESHOLD_MS;
  const threadCutoff = now - UNANSWERED_THREAD_THRESHOLD_MS;
  const threadMinTime = now - MAX_THREAD_AGE_MS;

  let unsignedDocumentsNudged = 0;
  let threadsDrafted = 0;
  let skippedDuplicates = 0;
  let aiModelUsed: string | null = null;

  // ── 1. Pending Unsigned E-Signature Documents (> 48h, 0 AI neurons) ─────────────────────────
  const docSql = `SELECT r.id, r.user_id, r.mailbox_id, r.signer_name, r.signer_email, r.status, r.created_at, t.title AS template_title
                    FROM signature_requests r
                    JOIN signature_templates t ON t.id = r.template_id
                   WHERE r.status IN ('pending', 'viewed')
                     AND r.created_at <= ?
                     ${opts.userId ? 'AND r.user_id = ?' : ''}
                   ORDER BY r.created_at ASC
                   LIMIT 25`;
  const docParams = opts.userId ? [docCutoff, opts.userId] : [docCutoff];
  const staleDocs = await all<{
    id: number;
    user_id: number;
    mailbox_id: number;
    signer_name: string;
    signer_email: string;
    status: string;
    created_at: number;
    template_title: string;
  }>(db, docSql, ...docParams).catch(() => []);

  for (const doc of staleDocs) {
    const dedupeKey = `followup:doc:${doc.id}`;
    const exists = await first<{ id: string }>(
      db,
      'SELECT id FROM activity_logs WHERE user_id = ? AND dedupe_key = ? LIMIT 1',
      String(doc.user_id),
      dedupeKey,
    );
    if (exists) {
      skippedDuplicates += 1;
      continue;
    }
    const hoursOld = Math.max(48, Math.round((now - doc.created_at) / (60 * 60 * 1000)));
    const daysLabel = hoursOld >= 72 ? `${Math.round(hoursOld / 24)}d` : `${hoursOld}h`;
    const logged = await logActivity(db, {
      userId: doc.user_id,
      mailboxId: doc.mailbox_id,
      eventType: 'followup.nudged',
      title: `Unsigned contract: ${doc.template_title}`,
      description: `Still ${doc.status} for ${doc.signer_name} (${doc.signer_email}) after ${daysLabel} · Open to resend`,
      actionUrl: '/esign',
      dedupeKey,
    });
    if (logged) unsignedDocumentsNudged += 1;
  }

  // ── 2. Unanswered Sent Email Threads (> 72h, opted-in mailboxes, max 3 AI drafts/run) ───────
  const mailboxSql = opts.userId
    ? `SELECT DISTINCT m.id, m.address, m.display_name, m.custom_ai_prompt
         FROM mailboxes m
         JOIN mailbox_members mm ON mm.mailbox_id = m.id
        WHERE m.proactive_followup_enabled = 1 AND mm.user_id = ? AND mm.can_send = 1`
    : `SELECT id, address, display_name, custom_ai_prompt
         FROM mailboxes
        WHERE proactive_followup_enabled = 1`;
  const optedInMailboxes = await all<{
    id: number;
    address: string;
    display_name: string;
    custom_ai_prompt: string | null;
  }>(db, mailboxSql, ...(opts.userId ? [opts.userId] : [])).catch(() => []);

  if (optedInMailboxes.length) {
    const boxMap = new Map(optedInMailboxes.map((b) => [b.id, b]));
    const boxIds = optedInMailboxes.map((b) => b.id);

    const candidateThreads = await all<{
      id: number;
      mailbox_id: number;
      subject: string;
      last_message_at: number;
    }>(
      db,
      `SELECT id, mailbox_id, subject, last_message_at
         FROM threads
        WHERE mailbox_id IN (${placeholders(boxIds.length)})
          AND folder NOT IN ('trash', 'spam')
          AND draft_count = 0
          AND last_message_at <= ?
          AND last_message_at >= ?
        ORDER BY last_message_at DESC
        LIMIT 25`,
      ...boxIds,
      threadCutoff,
      threadMinTime,
    );

    for (const thread of candidateThreads) {
      if (threadsDrafted >= MAX_AI_FOLLOWUP_DRAFTS_PER_RUN) break;
      const box = boxMap.get(thread.mailbox_id);
      if (!box) continue;

      // Confirm the latest non-draft message on this thread is an outbound sent email > 72h ago.
      const lastMsg = await first<{
        id: number;
        direction: 'in' | 'out';
        status: string;
        message_id: string | null;
        refs: string | null;
        from_addr: string;
        from_name: string;
        to_addrs: string;
        subject: string;
        snippet: string;
        sent_at: number;
        sent_by: number | null;
        text: string | null;
      }>(
        db,
        `SELECT m.id, m.direction, m.status, m.message_id, m.refs, m.from_addr, m.from_name, m.to_addrs,
                m.subject, m.snippet, m.sent_at, m.sent_by, b.text
           FROM messages m
           LEFT JOIN message_bodies b ON b.message_id = m.id
          WHERE m.thread_id = ? AND m.mailbox_id = ? AND m.status != 'draft'
          ORDER BY CASE WHEN m.direction = 'in' THEN m.created_at ELSE m.sent_at END DESC, m.id DESC
          LIMIT 1`,
        thread.id,
        box.id,
      );

      if (!lastMsg || lastMsg.direction !== 'out' || lastMsg.status !== 'sent' || lastMsg.sent_at > threadCutoff) {
        continue;
      }

      const toList = parseJson<Address[]>(lastMsg.to_addrs, []);
      const primaryRecipient = toList.find((a) => a.address && isValidAddress(a.address) && !NO_REPLY.test(a.address));
      if (!primaryRecipient) continue;

      const dedupeKey = `followup:thread:${thread.id}:${lastMsg.id}`;
      // Determine target user(s) to notify (strictly active members of this mailbox, or opts.userId).
      const targetUsers = opts.userId
        ? [opts.userId]
        : (
            await all<{ user_id: number }>(
              db,
              `SELECT mm.user_id
                 FROM mailbox_members mm
                 JOIN users u ON u.id = mm.user_id
                WHERE mm.mailbox_id = ? AND u.status = 'active'`,
              box.id,
            )
          ).map((r) => r.user_id);

      if (!targetUsers.length) continue;

      const alreadyNudged = await first<{ id: string }>(
        db,
        `SELECT id FROM activity_logs WHERE dedupe_key = ? AND user_id IN (${placeholders(targetUsers.length)}) LIMIT 1`,
        dedupeKey,
        ...targetUsers.map(String),
      );
      if (alreadyNudged) {
        skippedDuplicates += 1;
        continue;
      }

      const daysAgo = Math.max(3, Math.round((now - lastMsg.sent_at) / (24 * 60 * 60 * 1000)));
      const { text: draftText, modelUsed } = await generateFollowupDraftText(env, {
        senderName: lastMsg.from_name || box.display_name,
        senderEmail: lastMsg.from_addr || box.address,
        recipientName: primaryRecipient.name || '',
        recipientEmail: primaryRecipient.address,
        subject: lastMsg.subject || thread.subject,
        lastSentSnippet: lastMsg.text || lastMsg.snippet || '',
        daysAgo,
        customPrompt: box.custom_ai_prompt ?? '',
      });
      if (!aiModelUsed && modelUsed) aiModelUsed = modelUsed;

      const draftId = newId();
      const fromAddr = lastMsg.from_addr || box.address;
      const fromName = lastMsg.from_name || box.display_name;
      const ownId = newMessageId(domainOf(fromAddr));
      const existingRefs = (lastMsg.refs ?? '').split(/\s+/).filter(Boolean);
      const refs = buildReferences(existingRefs, lastMsg.message_id, ownId);
      const replySubject = /^re:/i.test(lastMsg.subject) ? lastMsg.subject : `Re: ${lastMsg.subject || thread.subject}`;
      const html = textToHtml(draftText);
      const body = fitBody({
        subject: replySubject,
        fromText: `${fromName} ${fromAddr}`.trim(),
        toText: `${primaryRecipient.name ?? ''} ${primaryRecipient.address}`.trim(),
        text: draftText,
        html,
        headers: [],
      });

      await db.batch([
        db
          .prepare(
            `INSERT INTO messages (id, thread_id, mailbox_id, direction, status, message_id, in_reply_to, refs, from_addr, from_name, to_addrs, cc_addrs, bcc_addrs,
               subject, snippet, sent_at, is_read, sent_by, created_at)
             VALUES (?, ?, ?, 'out', 'draft', ?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?, 1, NULL, ?)`,
          )
          .bind(
            draftId,
            thread.id,
            box.id,
            ownId,
            lastMsg.message_id,
            refs.join(' '),
            fromAddr,
            fromName,
            JSON.stringify([primaryRecipient]),
            replySubject,
            makeSnippet(draftText),
            now,
            now,
          ),
        db
          .prepare('INSERT INTO message_bodies (message_id, subject, from_text, to_text, text, html) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(draftId, body.subject, body.fromText, body.toText, body.text, body.html),
        db
          .prepare('UPDATE threads SET draft_count = draft_count + 1, updated_at = ? WHERE id = ? AND mailbox_id = ?')
          .bind(now, thread.id, box.id),
        bumpState(db, box.id),
      ]);

      for (const uid of targetUsers) {
        await logActivity(db, {
          userId: uid,
          mailboxId: box.id,
          eventType: 'followup.nudged',
          title: `Follow-up draft ready: ${lastMsg.subject || thread.subject}`,
          description: `No reply from ${primaryRecipient.name || primaryRecipient.address} after ${daysAgo}d · Saved in Drafts`,
          actionUrl: `/mail/${box.id}/drafts/${thread.id}`,
          dedupeKey,
        });
      }
      threadsDrafted += 1;
    }
  }

  log('activity.followups_completed', {
    scope: opts.userId ? `user:${opts.userId}` : 'cron',
    unsignedDocumentsNudged,
    threadsDrafted,
    skippedDuplicates,
    aiModelUsed,
  });

  return {
    unsignedDocumentsNudged,
    threadsDrafted,
    skippedDuplicates,
    aiModelUsed,
  };
}
