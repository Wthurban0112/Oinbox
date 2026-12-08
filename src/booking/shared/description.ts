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
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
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

// Strict inline CSS sanitizer for booking descriptions.
// Allows safe typography & alignment styles (such as font-size:32px) while blocking layout
// escapes (position, z-index) and active/remote CSS (url(), expression(), javascript:, @import).
const UNSAFE_STYLE_VALUE = /url\s*\(|image(-set)?\s*\(|element\s*\(|src\s*\(|expression|javascript:|@import|\\|[<>&]/i;
const SAFE_COLOR = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{6})|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|[a-z]{3,20})$/i;

export const MIN_BOOKING_FONT_PX = 10;
export const MAX_BOOKING_FONT_PX = 72;

const KEYWORD_FONT_PX: Record<string, number> = {
  'xx-small': 10,
  'x-small': 11,
  small: 12,
  smaller: 12,
  medium: 14,
  large: 18,
  larger: 18,
  'x-large': 24,
  'xx-large': 32,
  'xxx-large': 42,
};

// Normalizes a CSS font-size value (e.g. "32px", "1.5rem", "150%", "x-large") within safe bounds, or returns null.
export function normalizeFontSizeValue(raw: string): string | null {
  const v = raw.trim().toLowerCase().replace(/\s*!important\s*$/i, '').trim();
  if (!v || UNSAFE_STYLE_VALUE.test(v)) return null;
  if (v in KEYWORD_FONT_PX) return `${KEYWORD_FONT_PX[v]}px`;
  const m = /^(\d+(?:\.\d+)?)(px|rem|em|pt|%)$/.exec(v);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = m[2];
  if (!Number.isFinite(num) || num <= 0) return null;
  if (unit === 'px') {
    const clamped = Math.min(MAX_BOOKING_FONT_PX, Math.max(MIN_BOOKING_FONT_PX, Math.round(num * 10) / 10));
    return `${clamped}px`;
  }
  if (unit === 'pt') {
    const px = Math.min(MAX_BOOKING_FONT_PX, Math.max(MIN_BOOKING_FONT_PX, Math.round(num * (4 / 3))));
    return `${px}px`;
  }
  if (unit === 'rem' || unit === 'em') {
    const clamped = Math.min(4.5, Math.max(0.625, Math.round(num * 100) / 100));
    return `${clamped}${unit}`;
  }
  if (unit === '%') {
    const clamped = Math.min(350, Math.max(60, Math.round(num)));
    return `${clamped}%`;
  }
  return null;
}

// Converts a CSS font-size string (e.g. "32px", "2rem", "150%", "x-large") to an approximate pixel integer for toolbar controls.
export function parseFontSizePx(raw: string | null | undefined, basePx = 14): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed in KEYWORD_FONT_PX) return KEYWORD_FONT_PX[trimmed];
  const m = /^(\d+(?:\.\d+)?)(px|rem|em|pt|%)$/i.exec(trimmed);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(num) || num <= 0) return null;
  if (unit === 'px') return Math.round(num);
  if (unit === 'pt') return Math.round(num * (4 / 3));
  if (unit === 'rem') return Math.round(num * 16);
  if (unit === 'em') return Math.round(num * basePx);
  if (unit === '%') return Math.round((num / 100) * basePx);
  return null;
}

export function cleanBookingStyle(style: string): string {
  if (!style.trim()) return '';
  const kept: string[] = [];
  for (const decl of style.split(';')) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const rawVal = decl.slice(colon + 1).trim();
    if (!rawVal || UNSAFE_STYLE_VALUE.test(rawVal)) continue;

    if (prop === 'font-size') {
      const normalized = normalizeFontSizeValue(rawVal);
      if (normalized) kept.push(`font-size:${normalized}`);
    } else if (prop === 'font-weight') {
      if (/^(?:normal|bold|bolder|lighter|[1-9]00)$/i.test(rawVal)) {
        kept.push(`font-weight:${rawVal.toLowerCase()}`);
      }
    } else if (prop === 'font-style') {
      if (/^(?:normal|italic|oblique)$/i.test(rawVal)) {
        kept.push(`font-style:${rawVal.toLowerCase()}`);
      }
    } else if (prop === 'text-align') {
      if (/^(?:left|center|right|justify)$/i.test(rawVal)) {
        kept.push(`text-align:${rawVal.toLowerCase()}`);
      }
    } else if (prop === 'text-decoration') {
      if (/^(?:none|underline|line-through)$/i.test(rawVal)) {
        kept.push(`text-decoration:${rawVal.toLowerCase()}`);
      }
    } else if (prop === 'line-height') {
      if (/^(?:normal|\d+(?:\.\d+)?(?:px|em|rem|%)?)$/i.test(rawVal)) {
        kept.push(`line-height:${rawVal.toLowerCase()}`);
      }
    } else if (prop === 'color' && SAFE_COLOR.test(rawVal)) {
      kept.push(`color:${rawVal}`);
    }
  }
  return kept.join(';');
}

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
