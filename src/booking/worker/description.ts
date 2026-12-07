// Worker-side HTML sanitization and email HTML rendering for booking event descriptions
// using Cloudflare Workers' native HTMLRewriter (zero Node/DOM dependencies).
import {
  BOOKING_ALLOWED_TAGS,
  BOOKING_DROP_WITH_CONTENT,
  descriptionHtmlToPlainText,
  isSafeBookingUrl,
  looksLikeHtml,
  plainTextDescriptionToHtml,
} from '../shared/description';

const ALLOWED_TAGS = new Set<string>(BOOKING_ALLOWED_TAGS);
const DROP_TAGS = new Set<string>(BOOKING_DROP_WITH_CONTENT);

export const MAX_BOOKING_DESCRIPTION_LENGTH = 8000;

async function rewriteSafeHtml(html: string, opts?: { emailStyles?: boolean }): Promise<string> {
  const emailStyles = Boolean(opts?.emailStyles);
  const rewriter = new HTMLRewriter()
    .on('*', {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (DROP_TAGS.has(tag)) {
          el.remove();
          return;
        }
        if (!ALLOWED_TAGS.has(tag)) {
          el.removeAndKeepContent();
          return;
        }

        // Rebuild attributes from first occurrence only (mirrors browser parsing rules).
        const first = new Map<string, string>();
        for (const [name, value] of [...el.attributes]) {
          const lower = name.toLowerCase();
          if (!first.has(lower)) first.set(lower, value);
          el.removeAttribute(name);
        }

        if (tag === 'a') {
          const href = first.get('href')?.trim() ?? '';
          if (!href || !isSafeBookingUrl(href)) {
            el.removeAndKeepContent();
            return;
          }
          el.setAttribute('href', href);
          const title = first.get('title')?.trim();
          if (title) el.setAttribute('title', title.slice(0, 200));
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
          if (emailStyles) {
            el.setAttribute('style', 'color:#4f46e5;text-decoration:underline;font-weight:500;');
          }
          return;
        }

        if (emailStyles) {
          if (tag === 'p') el.setAttribute('style', 'margin:0 0 8px 0;');
          else if (tag === 'ul' || tag === 'ol') el.setAttribute('style', 'margin:4px 0 8px 0;padding-left:20px;');
          else if (tag === 'li') el.setAttribute('style', 'margin:2px 0;');
          else if (tag === 'blockquote') {
            el.setAttribute('style', 'margin:6px 0;padding-left:10px;border-left:3px solid #d1d5db;color:#4b5563;');
          } else if (tag === 'code') {
            el.setAttribute('style', 'font-family:monospace;background:#f3f4f6;padding:1px 4px;border-radius:3px;font-size:13px;');
          }
        }
      },
    })
    .onDocument({
      comments(c) {
        c.remove();
      },
    });

  return rewriter.transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })).text();
}

// Sanitizes a booking event type description before saving to D1.
// Plain text is preserved cleanly as plain text (for backward compatibility); HTML is strictly
// sanitized with HTMLRewriter and empty rich-text shells like "<p></p>" collapse to "".
export async function sanitizeBookingDescription(raw: string | undefined | null): Promise<string> {
  const trimmed = (raw ?? '').trim().slice(0, MAX_BOOKING_DESCRIPTION_LENGTH);
  if (!trimmed) return '';
  if (!looksLikeHtml(trimmed)) return trimmed;
  const cleaned = (await rewriteSafeHtml(trimmed)).trim();
  if (!descriptionHtmlToPlainText(cleaned)) return '';
  return cleaned.slice(0, MAX_BOOKING_DESCRIPTION_LENGTH);
}

// Produces email-client-ready sanitized HTML for guest/host confirmation emails,
// converting legacy plain text into clean paragraphs and styling links & lists inline.
export async function renderBookingDescriptionEmailHtml(raw: string | undefined | null): Promise<string> {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const html = looksLikeHtml(trimmed) ? trimmed : plainTextDescriptionToHtml(trimmed);
  const styled = (await rewriteSafeHtml(html, { emailStyles: true })).trim();
  if (!descriptionHtmlToPlainText(styled)) return '';
  return styled;
}
