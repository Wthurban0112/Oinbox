// Pure helpers for Composer Quick-Insert slash-command detection, catalog filtering, and HTML formatting.
// Kept framework-free so it can be shared across the web editor and unit tests.
import type {
  ComposerQuickInsertCatalog,
  QuickInsertBookingLink,
  QuickInsertKnowledgeSnippet,
  QuickInsertSignatureTemplate,
} from './types';

export interface SlashTriggerMatch {
  /** Text typed immediately after `/` (excluding the `/` itself). */
  query: string;
  /** Zero-based offset of the `/` character within `textBeforeCursor`. */
  startOffset: number;
}

// Matches a `/` at the start of a line/block OR immediately preceded by whitespace,
// followed by zero or more non-whitespace, non-slash characters up to the cursor.
// This guarantees URLs like `https://example.com/book` or words like `foo/bar` never trigger.
const SLASH_TRIGGER_RE = /(?:^|[\s\u00A0])(\/[^\s/]*)$/;

export function matchSlashQueryBeforeCursor(textBeforeCursor: string): SlashTriggerMatch | null {
  if (!textBeforeCursor) return null;
  const m = SLASH_TRIGGER_RE.exec(textBeforeCursor);
  if (!m) return null;
  const token = m[1]; // starts with '/'
  const startOffset = textBeforeCursor.length - token.length;
  return {
    query: token.slice(1),
    startOffset,
  };
}

export type QuickInsertItem =
  | { kind: 'booking'; key: string; item: QuickInsertBookingLink }
  | { kind: 'signature'; key: string; item: QuickInsertSignatureTemplate }
  | { kind: 'knowledge'; key: string; item: QuickInsertKnowledgeSnippet };

export interface FilteredQuickInsertCatalog {
  bookingLinks: QuickInsertBookingLink[];
  signatureTemplates: QuickInsertSignatureTemplate[];
  knowledgeSnippets: QuickInsertKnowledgeSnippet[];
  /** Flattened ordered list for ArrowUp / ArrowDown keyboard navigation. */
  flat: QuickInsertItem[];
}

const BOOKING_ALIASES = 'book booking calendar schedule meet meeting call link invite';
const SIGNATURE_ALIASES = 'sign esign signature contract document doc agreement';
const KNOWLEDGE_ALIASES = 'snippet knowledge kb faq info answer';

function matchesTokens(haystack: string, tokens: string[]): boolean {
  const lower = haystack.toLowerCase();
  return tokens.every((t) => lower.includes(t));
}

export function filterQuickInsertCatalog(
  catalog: ComposerQuickInsertCatalog | undefined,
  rawQuery: string,
): FilteredQuickInsertCatalog {
  if (!catalog) {
    return { bookingLinks: [], signatureTemplates: [], knowledgeSnippets: [], flat: [] };
  }
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const bookingLinks = !tokens.length
    ? catalog.bookingLinks
    : catalog.bookingLinks.filter((b) =>
        matchesTokens(`${b.title} ${b.slug} ${b.durationMinutes} min ${b.locationValue} ${BOOKING_ALIASES}`, tokens),
      );

  const signatureTemplates = !tokens.length
    ? catalog.signatureTemplates
    : catalog.signatureTemplates.filter((t) => {
        const starterHint =
          t.starterKind === 'starter_nda'
            ? 'nda non-disclosure'
            : t.starterKind === 'starter_poa'
              ? 'poa power of attorney'
              : '';
        return matchesTokens(`${t.title} ${t.description} ${starterHint} ${SIGNATURE_ALIASES}`, tokens);
      });

  const knowledgeSnippets = !tokens.length
    ? catalog.knowledgeSnippets
    : catalog.knowledgeSnippets.filter((s) =>
        matchesTokens(`${s.title} ${s.keywords} ${s.content} ${KNOWLEDGE_ALIASES}`, tokens),
      );

  const flat: QuickInsertItem[] = [
    ...bookingLinks.map((item) => ({ kind: 'booking' as const, key: `booking:${item.id}`, item })),
    ...signatureTemplates.map((item) => ({
      kind: 'signature' as const,
      key: `sig:${item.id ?? item.starterKind ?? item.title}`,
      item,
    })),
    ...knowledgeSnippets.map((item) => ({ kind: 'knowledge' as const, key: `kb:${item.id}`, item })),
  ];

  return { bookingLinks, signatureTemplates, knowledgeSnippets, flat };
}

function escapeHtmlBasic(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Formats a saved plain-text knowledge snippet as clean HTML paragraphs/breaks for TipTap. */
export function snippetToInsertHtml(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  const paragraphs = normalized.split(/\n{2,}/);
  if (paragraphs.length === 1) {
    return escapeHtmlBasic(paragraphs[0]).replace(/\n/g, '<br>');
  }
  return paragraphs
    .map((p) => `<p>${escapeHtmlBasic(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** Builds clean inline HTML for an inserted booking link. */
export function bookingLinkToInsertHtml(title: string, durationMinutes: number, bookingUrl: string): string {
  const safeTitle = escapeHtmlBasic(title);
  const safeUrl = escapeHtmlBasic(bookingUrl);
  const label = durationMinutes > 0 ? `${safeTitle} (${durationMinutes} min)` : safeTitle;
  return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${label} — ${safeUrl}</a> `;
}

/** Builds clean inline HTML for an inserted personalized e-signature link. */
export function signatureLinkToInsertHtml(templateTitle: string, signingUrl: string): string {
  const safeTitle = escapeHtmlBasic(templateTitle);
  const safeUrl = escapeHtmlBasic(signingUrl);
  return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">Review &amp; Sign: ${safeTitle}</a> (${safeUrl}) `;
}
