// Worker-side HTML sanitization and email HTML rendering for booking event descriptions
// using Cloudflare Workers' native HTMLRewriter (zero Node/DOM dependencies).
import {
  BOOKING_ALLOWED_TAGS,
  BOOKING_DROP_WITH_CONTENT,
  cleanBookingStyle,
  descriptionHtmlToPlainText,
  isSafeBookingUrl,
  looksLikeHtml,
  plainTextDescriptionToHtml,
} from '../shared/description';

const ALLOWED_TAGS = new Set<string>(BOOKING_ALLOWED_TAGS);
const DROP_TAGS = new Set<string>(BOOKING_DROP_WITH_CONTENT);

export const MAX_BOOKING_DESCRIPTION_LENGTH = 8000;

function mergeEmailStyle(baseStyle: string, userStyle: string): string {
  if (!baseStyle) return userStyle;
  if (!userStyle) return baseStyle;
  return `${baseStyle.replace(/;$/, '')};${userStyle}`;
}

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

        const userStyle = cleanBookingStyle(first.get('style') ?? '');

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
          const style = emailStyles
            ? mergeEmailStyle('color:#4f46e5;text-decoration:underline;font-weight:500;', userStyle)
            : userStyle;
          if (style) el.setAttribute('style', style);
          return;
        }

        let baseEmailStyle = '';
        if (emailStyles) {
          if (tag === 'p') baseEmailStyle = 'margin:0 0 8px 0;';
          else if (tag === 'h1') baseEmailStyle = 'margin:0 0 8px 0;font-weight:600;line-height:1.25;font-size:24px;';
          else if (tag === 'h2') baseEmailStyle = 'margin:0 0 8px 0;font-weight:600;line-height:1.25;font-size:20px;';
          else if (tag === 'h3') baseEmailStyle = 'margin:0 0 6px 0;font-weight:600;line-height:1.3;font-size:17px;';
          else if (tag === 'h4' || tag === 'h5' || tag === 'h6') {
            baseEmailStyle = 'margin:0 0 6px 0;font-weight:600;line-height:1.3;font-size:15px;';
          } else if (tag === 'ul' || tag === 'ol') baseEmailStyle = 'margin:4px 0 8px 0;padding-left:20px;';
          else if (tag === 'li') baseEmailStyle = 'margin:2px 0;';
          else if (tag === 'blockquote') {
            baseEmailStyle = 'margin:6px 0;padding-left:10px;border-left:3px solid #d1d5db;color:#4b5563;';
          } else if (tag === 'code') {
            baseEmailStyle = 'font-family:monospace;background:#f3f4f6;padding:1px 4px;border-radius:3px;font-size:13px;';
          }
        }

        const finalStyle = emailStyles ? mergeEmailStyle(baseEmailStyle, userStyle) : userStyle;
        if (finalStyle) el.setAttribute('style', finalStyle);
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
