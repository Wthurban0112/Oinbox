// Serverless Composer Quick-Insert service (Cloudflare Workers + D1).
// Strictly enforces OpenInbox session auth and user_id / mailbox_id isolation across
// Booking Event Types, E-Signature Templates, and Business Knowledge Snippets.
import type { Env } from '../worker/env';
import type { SessionUser } from '../worker/types';
import { first } from '../worker/db/db';
import { accessibleMailboxes, assertMailbox } from '../worker/auth/access';
import { badRequest, notFound } from '../worker/lib/errors';
import { isValidAddress, normalizeAddress } from '../worker/mail/address';
import { listEventTypes, lookupCrmContactNameForUser, recordSentBookingInvite } from '../booking/worker/service';
import { createRequest, listTemplates, useStarterTemplate } from '../esign/worker/service';
import { DEFAULT_POA_DESCRIPTION, DEFAULT_POA_TITLE } from '../esign/worker/poa';
import { listKnowledgeSnippets } from '../knowledge/service';
import { logActivity } from '../activity/logger';
import type {
  ComposerQuickInsertCatalog,
  QuickInsertBookingLogResponse,
  QuickInsertSignatureLinkResponse,
  QuickInsertSignatureTemplate,
  QuickInsertStarterKind,
} from './types';

const STARTER_NDA_TITLE = 'Mutual Non-Disclosure Agreement';
const STARTER_NDA_DESCRIPTION =
  'Standard Mutual Non-Disclosure Agreement with pre-mapped Party A & Party B signature fields.';

async function resolveTargetMailboxId(db: D1Database, user: SessionUser, requestedMailboxId?: number | null): Promise<number> {
  if (requestedMailboxId && Number.isInteger(requestedMailboxId) && requestedMailboxId > 0) {
    await assertMailbox(db, user, requestedMailboxId);
    return requestedMailboxId;
  }
  const access = await accessibleMailboxes(db, user);
  const chosen = access.find((a) => a.canSend)?.mailboxId ?? access[0]?.mailboxId;
  if (!chosen) throw badRequest('No accessible mailbox found.');
  return chosen;
}

function fallbackNameFromEmail(email: string): string {
  const local = (email.split('@')[0] ?? '').replace(/[._+-]+/g, ' ').trim();
  if (!local) return email;
  return local
    .split(/\s+/)
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ')
    .slice(0, 120);
}

/**
 * Fetches the active Quick-Insert catalog for a specific sending mailbox:
 *  - Active booking_event_types for that mailbox
 *  - Saved signature_templates for that mailbox (plus built-in NDA / POA starters if not yet saved)
 *  - Active ai_knowledge_snippets for that mailbox
 */
export async function getQuickInsertCatalog(
  env: Env,
  user: SessionUser,
  requestedMailboxId?: number | null,
): Promise<ComposerQuickInsertCatalog> {
  const mailboxId = await resolveTargetMailboxId(env.DB, user, requestedMailboxId);

  const [allEventTypes, allTemplates, allSnippets] = await Promise.all([
    listEventTypes(env, user),
    listTemplates(env, user),
    listKnowledgeSnippets(env.DB, user, mailboxId),
  ]);

  const bookingLinks = allEventTypes
    .filter((et) => et.mailboxId === mailboxId && et.isActive)
    .map((et) => ({
      id: et.id,
      mailboxId: et.mailboxId,
      title: et.title,
      slug: et.slug,
      durationMinutes: et.durationMinutes,
      bookingUrl: et.bookingUrl,
      senderMode: et.senderMode,
      locationValue: et.locationValue,
    }));

  // Strictly scope saved custom templates to the active sending mailbox so businesses never mix contracts.
  const mailboxTemplates = allTemplates.filter((t) => t.mailboxId === mailboxId);
  const savedTitlesLower = new Set(mailboxTemplates.map((t) => t.title.trim().toLowerCase()));

  const signatureTemplates: QuickInsertSignatureTemplate[] = mailboxTemplates.map((t) => ({
    id: t.id,
    starterKind: null,
    mailboxId: t.mailboxId,
    title: t.title,
    description: t.description,
    fieldCount: t.fields.length,
  }));

  if (!savedTitlesLower.has(STARTER_NDA_TITLE.toLowerCase())) {
    signatureTemplates.push({
      id: null,
      starterKind: 'starter_nda',
      mailboxId,
      title: STARTER_NDA_TITLE,
      description: STARTER_NDA_DESCRIPTION,
      fieldCount: 6,
    });
  }
  if (!savedTitlesLower.has(DEFAULT_POA_TITLE.toLowerCase())) {
    signatureTemplates.push({
      id: null,
      starterKind: 'starter_poa',
      mailboxId,
      title: DEFAULT_POA_TITLE,
      description: DEFAULT_POA_DESCRIPTION,
      fieldCount: 9,
    });
  }

  const knowledgeSnippets = allSnippets
    .filter((s) => s.isActive)
    .map((s) => ({
      id: s.id,
      mailboxId: s.mailboxId,
      title: s.title,
      keywords: s.keywords,
      content: s.content,
    }));

  return {
    mailboxId,
    bookingLinks,
    signatureTemplates,
    knowledgeSnippets,
  };
}

/**
 * Logs a Quick-Inserted booking link into booking_invite_logs (for each To: recipient)
 * and activity_logs so it appears immediately in the recipient's CRM Contact Sidebar.
 */
export async function logQuickInsertBookingLink(
  env: Env,
  user: SessionUser,
  input: {
    mailboxId: number;
    eventTypeId: number;
    recipients?: Array<{ email: string; name?: string }>;
  },
): Promise<QuickInsertBookingLogResponse> {
  await assertMailbox(env.DB, user, input.mailboxId);
  const allEventTypes = await listEventTypes(env, user);
  const ev = allEventTypes.find((et) => et.id === input.eventTypeId && et.mailboxId === input.mailboxId && et.isActive);
  if (!ev) throw notFound('Booking event type not found for this mailbox.');

  const seen = new Set<string>();
  const validRecipients: Array<{ email: string; name: string }> = [];
  for (const r of input.recipients ?? []) {
    const email = normalizeAddress(r.email ?? '');
    if (!email || !isValidAddress(email) || seen.has(email)) continue;
    seen.add(email);
    let name = (r.name ?? '').trim().slice(0, 120);
    if (!name) {
      name = (await lookupCrmContactNameForUser(env.DB, user.id, email)) ?? '';
    }
    validRecipients.push({ email, name });
    if (validRecipients.length >= 20) break;
  }

  for (const r of validRecipients) {
    await recordSentBookingInvite(env.DB, {
      userId: user.id,
      mailboxId: ev.mailboxId,
      recipientEmail: r.email,
      recipientName: r.name || null,
      inviteType: 'booking_link',
      eventTitle: ev.title,
      eventTypeId: ev.id,
      senderMode: ev.senderMode,
      companySenderPrefix: ev.companySenderPrefix,
      locationValue: ev.locationValue || null,
    });
  }

  await logActivity(env.DB, {
    userId: user.id,
    mailboxId: ev.mailboxId,
    eventType: 'booking.created',
    title: `Booking Link Inserted: ${ev.title}`,
    description: validRecipients.length
      ? `Inserted in composer for ${validRecipients
          .slice(0, 3)
          .map((r) => r.name || r.email)
          .join(', ')}${validRecipients.length > 3 ? '…' : ''}`
      : `Inserted ${ev.bookingUrl} via Composer Quick-Insert`,
    actionUrl: '/calendar',
  });

  return {
    ok: true,
    bookingUrl: ev.bookingUrl,
    eventTitle: ev.title,
    loggedRecipients: validRecipients.length,
  };
}

/**
 * Generates a live, personalized E-Signature request (without firing a duplicate standalone invite email)
 * so the user can drop the active /sign/<token> URL directly inside their email body.
 */
export async function createQuickInsertSignatureLink(
  env: Env,
  user: SessionUser,
  input: {
    mailboxId: number;
    templateId?: number | null;
    starterKind?: QuickInsertStarterKind | null;
    signerName?: string;
    signerEmail: string;
    ipAddress?: string;
    userAgent?: string;
    originUrl?: string;
  },
): Promise<QuickInsertSignatureLinkResponse> {
  const perm = await assertMailbox(env.DB, user, input.mailboxId);
  if (!perm.canSend) throw badRequest('You do not have permission to send from this mailbox.');

  const signerEmail = normalizeAddress(input.signerEmail ?? '');
  if (!isValidAddress(signerEmail)) {
    throw badRequest('Please enter a valid recipient email address.');
  }

  let resolvedTemplateId: number;
  if (input.templateId && Number.isInteger(input.templateId) && input.templateId > 0) {
    const owned = await first<{ id: number; mailbox_id: number }>(
      env.DB,
      'SELECT id, mailbox_id FROM signature_templates WHERE id = ? AND user_id = ? AND mailbox_id = ?',
      input.templateId,
      user.id,
      input.mailboxId,
    );
    if (!owned) throw notFound('Signature template not found for this mailbox.');
    resolvedTemplateId = owned.id;
  } else if (input.starterKind === 'starter_nda' || input.starterKind === 'starter_poa') {
    const { template } = await useStarterTemplate(env, user, {
      kind: input.starterKind,
      mailboxId: input.mailboxId,
    });
    resolvedTemplateId = template.id;
  } else {
    throw badRequest('Please choose an e-signature template.');
  }

  let signerName = (input.signerName ?? '').trim().slice(0, 120);
  if (!signerName) {
    signerName = (await lookupCrmContactNameForUser(env.DB, user.id, signerEmail)) ?? fallbackNameFromEmail(signerEmail);
  }

  const { request } = await createRequest(env, user, {
    templateId: resolvedTemplateId,
    mailboxId: input.mailboxId,
    signerName,
    signerEmail,
    sendEmail: false,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    originUrl: input.originUrl,
  });

  const cleanOrigin = (input.originUrl ?? '').replace(/\/+$/, '');
  const signingUrl =
    /^https?:\/\//i.test(request.signingUrl) || !cleanOrigin
      ? request.signingUrl
      : `${cleanOrigin}${request.signingPath}`;

  await logActivity(env.DB, {
    userId: user.id,
    mailboxId: input.mailboxId,
    eventType: 'document.viewed',
    title: `Signing Link Created: ${request.templateTitle}`,
    description: `Prepared for ${signerName} (${signerEmail}) via Composer Quick-Insert`,
    actionUrl: '/esign',
  });

  return {
    requestId: request.id,
    templateId: request.templateId,
    templateTitle: request.templateTitle,
    signerName: request.signerName,
    signerEmail: request.signerEmail,
    signingUrl,
    signingPath: request.signingPath,
  };
}
