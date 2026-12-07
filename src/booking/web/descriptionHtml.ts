// Client-side defense-in-depth HTML sanitization (DOMPurify) and plain-text preview
// helpers for Booking Event Type rich descriptions.
import DOMPurify from 'dompurify';
import {
  BOOKING_ALLOWED_TAGS,
  BOOKING_DROP_WITH_CONTENT,
  cleanBookingStyle,
  descriptionHtmlToPlainText,
  isSafeBookingUrl,
  looksLikeHtml,
  plainTextDescriptionToHtml,
} from '../shared/description';

export function sanitizeBookingDescriptionClient(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';

  const inputHtml = looksLikeHtml(trimmed) ? trimmed : plainTextDescriptionToHtml(trimmed);
  if (typeof window === 'undefined') return inputHtml;

  const hook = (node: Element) => {
    const rawStyle = node.getAttribute('style');
    if (rawStyle !== null) {
      const cleanedStyle = cleanBookingStyle(rawStyle);
      if (cleanedStyle) node.setAttribute('style', cleanedStyle);
      else node.removeAttribute('style');
    }
    if (node.tagName === 'A') {
      const href = node.getAttribute('href')?.trim() ?? '';
      if (!href || !isSafeBookingUrl(href)) {
        node.removeAttribute('href');
        node.removeAttribute('target');
        node.removeAttribute('rel');
      } else {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    }
  };

  DOMPurify.addHook('afterSanitizeAttributes', hook);
  try {
    const clean = DOMPurify.sanitize(inputHtml, {
      ALLOWED_TAGS: [...BOOKING_ALLOWED_TAGS],
      ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'style'],
      FORBID_TAGS: [...BOOKING_DROP_WITH_CONTENT],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });
    return descriptionHtmlToPlainText(clean) ? clean : '';
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes');
  }
}

// Compact plain-text summary for Event Type cards (avoids displaying raw HTML tags).
export function descriptionToPlainPreview(raw: string | undefined | null): string {
  if (!raw?.trim()) return '';
  return descriptionHtmlToPlainText(raw).replace(/\s+/g, ' ').trim();
}
