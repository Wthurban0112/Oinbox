// Shared HTML allowlist, URL safety checks, and HTML <-> plain-text helpers for
// Booking Event Type rich descriptions (used by both Cloudflare Worker and browser).

export const BOOKING_ALLOWED_TAGS = [
  'p',
  'br',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'ul',
  'ol',
  'li',
  'a',
  'blockquote',
  'code',
  'span',
  'div',
  'h3',
  'h4',
  'hr',
] as const;

export const BOOKING_DROP_WITH_CONTENT = [
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'template',
  'noscript',
  'title',
  'head',
  'textarea',
  'select',
  'option',
  'form',
  'input',
  'button',
  'xmp',
  'noembed',
  'noframes',
  'plaintext',
] as const;

// Strip ASCII control chars and spaces before checking URL schemes so obfuscations like
// "java\nscript:" or "  javascript:" are always rejected.
export function isSafeBookingUrl(url: string): boolean {
  // eslint-disable-next-line no-control-regex
  const normalized = url.replace(/[\u0000-\u0020]+/g, '');
  return /^(https?:|mailto:|tel:)/i.test(normalized);
}

// Normalizes user-typed URLs in the link dialog (e.g. "cal.com/prep" -> "https://cal.com/prep").
export function normalizeUserLinkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(https?:|mailto:|tel:)/i.test(trimmed)) {
    return isSafeBookingUrl(trimmed) ? trimmed : null;
  }
  // Reject explicit unsafe schemes like javascript:, data:, vbscript:
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  const withScheme = trimmed.includes('@') && !trimmed.includes('/') ? `mailto:${trimmed}` : `https://${trimmed}`;
  return isSafeBookingUrl(withScheme) ? withScheme : null;
}

// True when a description string contains HTML markup rather than legacy plain text.
export function looksLikeHtml(value: string): boolean {
  return /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/i.test(value);
}

export function escapeHtmlBasic(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Converts legacy plain-text descriptions into clean <p> + <br> HTML while preserving line breaks.
export function plainTextDescriptionToHtml(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  return normalized
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtmlBasic(para).replace(/\n/g, '<br />')}</p>`)
    .join('');
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39') return "'";
    if (lower === 'nbsp') return ' ';
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

function extractAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const m = re.exec(attrs);
  if (!m) return null;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
}

function stripTagsInline(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function formatLinkAsPlainText(label: string, href: string | null): string {
  if (!href || !isSafeBookingUrl(href)) return label;
  const cleanHref = href.trim();
  const displayHref = cleanHref.replace(/^mailto:/i, '');
  if (!label) return displayHref;
  const normLabel = label.replace(/\/+$/, '').toLowerCase();
  const normHref = cleanHref.replace(/\/+$/, '').toLowerCase();
  const normDisplay = displayHref.replace(/\/+$/, '').toLowerCase();
  if (normLabel === normHref || normLabel === normDisplay) return label;
  return `${label} (${displayHref})`;
}

// Converts rich HTML (or legacy plain text) into readable plain text for RFC 5545 .ics
// DESCRIPTION fields and plain-text email bodies while preserving clickable URLs and lists.
export function descriptionHtmlToPlainText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!looksLikeHtml(trimmed)) {
    return trimmed.replace(/\r\n?/g, '\n');
  }

  let s = trimmed.replace(/\r\n?/g, '\n');

  // Drop active/non-content blocks completely before text extraction.
  for (const tag of BOOKING_DROP_WITH_CONTENT) {
    s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
    s = s.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '');
  }
  s = s.replace(/<!--[\s\S]*?-->/g, '');

  // Convert anchors first so link URLs survive even inside list items or paragraphs.
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, inner: string) => {
    const href = extractAttr(attrs, 'href');
    const label = stripTagsInline(inner);
    return formatLinkAsPlainText(label, href);
  });

  // Convert ordered lists to numbered lines ("1. ...").
  s = s.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_m, inner: string) => {
    let idx = 0;
    const items = inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_li, body: string) => {
      idx += 1;
      const cleaned = body
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .trim();
      return `${idx}. ${cleaned}\n`;
    });
    return `\n${items}\n`;
  });

  // Convert unordered lists to bullet lines ("- ...").
  s = s.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_m, inner: string) => {
    const items = inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_li, body: string) => {
      const cleaned = body
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .trim();
      return `- ${cleaned}\n`;
    });
    return `\n${items}\n`;
  });

  // Fallback for any standalone <li> outside a list container.
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, body: string) => `\n- ${body.replace(/<[^>]+>/g, '').trim()}\n`);

  // Convert breaks & block boundaries.
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<hr\s*\/?>/gi, '\n---\n');
  s = s.replace(/<\/(?:p|div|blockquote|h[1-6])>/gi, '\n\n');
  s = s.replace(/<(?:p|div|blockquote|h[1-6])\b[^>]*>/gi, '');

  // Strip remaining inline formatting tags and decode entities.
  s = decodeHtmlEntities(s.replace(/<[^>]+>/g, ''));

  // Clean up line whitespace while preserving intentional breaks & list indents.
  return s
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
