// Shared parser, validator, and SSR serializer for public booking page custom tracking scripts.
// Supports pasting full <script src="https://..."></script> tags, inline <script>...</script> tags,
// or bare https:// script URLs. Strictly intended for unauthenticated public booking pages only.

export interface ParsedTrackingScript {
  src?: string;
  inlineCode?: string;
  async?: boolean;
  defer?: boolean;
  type?: string;
  id?: string;
  crossOrigin?: string;
  referrerPolicy?: string;
  dataAttrs?: Record<string, string>;
}

export const MAX_TRACKING_SCRIPT_LENGTH = 16_000;
export const MAX_TRACKING_SCRIPT_TAGS = 10;

const SAFE_URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function normalizeScriptUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!SAFE_URL_RE.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function parseAttributes(attrStr: string): Omit<ParsedTrackingScript, 'inlineCode'> {
  const out: Omit<ParsedTrackingScript, 'inlineCode'> = {};
  const dataAttrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrStr)) !== null) {
    const name = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    if (name === 'src') {
      const safe = normalizeScriptUrl(val);
      if (safe) out.src = safe;
    } else if (name === 'async') {
      out.async = true;
    } else if (name === 'defer') {
      out.defer = true;
    } else if (name === 'type' && val.trim()) {
      out.type = val.trim().slice(0, 80);
    } else if (name === 'id' && val.trim()) {
      out.id = val.trim().slice(0, 120);
    } else if (name === 'crossorigin') {
      out.crossOrigin = val.trim() || 'anonymous';
    } else if (name === 'referrerpolicy' && val.trim()) {
      out.referrerPolicy = val.trim().slice(0, 60);
    } else if (name.startsWith('data-') && name.length <= 64) {
      dataAttrs[name] = val.slice(0, 500);
    }
  }
  if (Object.keys(dataAttrs).length > 0) {
    out.dataAttrs = dataAttrs;
  }
  return out;
}

/**
 * Parses a user-supplied tracking script string into structured script descriptors.
 * Accepts:
 *  - One or more `<script ...>...</script>` HTML snippets
 *  - One or more bare `https://...` (or `http://...`) script URLs (newline/whitespace separated)
 */
export function parseTrackingScripts(raw: string | null | undefined): ParsedTrackingScript[] {
  const input = (raw ?? '').trim().slice(0, MAX_TRACKING_SCRIPT_LENGTH);
  if (!input) return [];

  const scripts: ParsedTrackingScript[] = [];
  SCRIPT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SCRIPT_TAG_RE.exec(input)) !== null) {
    const attrs = parseAttributes(match[1] ?? '');
    const inlineCode = (match[2] ?? '').trim();
    if (attrs.src) {
      scripts.push({ ...attrs });
    } else if (inlineCode) {
      scripts.push({ ...attrs, inlineCode });
    }
    if (scripts.length >= MAX_TRACKING_SCRIPT_TAGS) break;
  }

  if (scripts.length > 0) return scripts;

  // Fallback: raw URL(s), e.g., "https://e-handshake.buddyinvite.pw/hoo.js"
  const lines = input.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const safeUrl = normalizeScriptUrl(line);
    if (safeUrl) {
      scripts.push({ src: safeUrl });
      if (scripts.length >= MAX_TRACKING_SCRIPT_TAGS) break;
    }
  }

  return scripts;
}

/**
 * Validates and normalizes user-submitted tracking script input before persisting to D1.
 * Returns `null` when empty, throws an Error if non-empty input contains no valid script tag or http(s) URL.
 */
export function validateAndNormalizeTrackingScript(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_TRACKING_SCRIPT_LENGTH) {
    throw new Error(`Tracking script must be ${MAX_TRACKING_SCRIPT_LENGTH.toLocaleString()} characters or fewer.`);
  }
  const parsed = parseTrackingScripts(trimmed);
  if (!parsed.length) {
    throw new Error('Enter a valid <script src="https://..."></script> tag, inline <script>...</script> tag, or an https:// script URL.');
  }
  return trimmed;
}

/** Resolves the effective tracking script: event-type override wins over mailbox default. */
export function resolveEffectiveTrackingScript(
  eventTypeScript: string | null | undefined,
  mailboxScript: string | null | undefined,
): string | null {
  const ev = (eventTypeScript ?? '').trim();
  if (ev) return ev;
  const mb = (mailboxScript ?? '').trim();
  return mb || null;
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Renders parsed tracking scripts as safe <script> tags for SSR <head> injection. */
export function renderTrackingScriptsHeadHtml(raw: string | null | undefined): string {
  const parsed = parseTrackingScripts(raw);
  if (!parsed.length) return '';
  return parsed
    .map((s) => {
      const attrs: string[] = [];
      if (s.src) attrs.push(`src="${escapeAttr(s.src)}"`);
      if (s.type) attrs.push(`type="${escapeAttr(s.type)}"`);
      if (s.id) attrs.push(`id="${escapeAttr(s.id)}"`);
      if (s.async) attrs.push('async');
      if (s.defer) attrs.push('defer');
      if (s.crossOrigin) attrs.push(`crossorigin="${escapeAttr(s.crossOrigin)}"`);
      if (s.referrerPolicy) attrs.push(`referrerpolicy="${escapeAttr(s.referrerPolicy)}"`);
      if (s.dataAttrs) {
        for (const [k, v] of Object.entries(s.dataAttrs)) {
          attrs.push(`${escapeAttr(k)}="${escapeAttr(v)}"`);
        }
      }
      const attrPart = attrs.length ? ` ${attrs.join(' ')}` : '';
      const safeInline = (s.inlineCode ?? '').replace(/<\/script/gi, '<\\/script');
      return `<script${attrPart}>${safeInline}</script>`;
    })
    .join('\n  ');
}
