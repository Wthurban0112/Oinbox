// Shared helpers for parsing named booking recipients ("John Doe <john@example.com>" or plain email)
// and formatting personalized email greetings ("Hi John Doe," or "Hi,").

export interface NamedRecipientInput {
  email: string;
  name?: string;
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/**
 * Splits a raw string on commas, semicolons, or newlines (respecting quoted names)
 * and extracts `{ email, name? }` entries from either `John Doe <john@example.com>`
 * or plain `john@example.com`.
 */
export function parseNamedRecipientString(raw: string): NamedRecipientInput[] {
  const out: NamedRecipientInput[] = [];
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (!inQuotes && (ch === ',' || ch === ';' || ch === '\n')) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  for (const token of parts) {
    const angleMatch = /^(.*?)<\s*([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)\s*>$/.exec(token);
    if (angleMatch) {
      const name = angleMatch[1].trim().replace(/^["']+|["']+$/g, '').trim().slice(0, 120);
      const email = angleMatch[2].trim().toLowerCase();
      if (EMAIL_RE.test(email)) {
        out.push(name ? { email, name } : { email });
      }
      continue;
    }

    // Fallback: handle whitespace-separated plain emails inside a token without angle brackets
    const subTokens = token.split(/\s+/).filter(Boolean);
    if (subTokens.length === 1 && EMAIL_RE.test(subTokens[0].toLowerCase())) {
      out.push({ email: subTokens[0].toLowerCase() });
    } else if (subTokens.length > 1) {
      const last = subTokens[subTokens.length - 1].toLowerCase();
      if (EMAIL_RE.test(last) && subTokens.slice(0, -1).every((t) => !t.includes('@'))) {
        // e.g. "John Doe john@example.com"
        const name = subTokens.slice(0, -1).join(' ').replace(/^["']+|["']+$/g, '').trim().slice(0, 120);
        out.push(name ? { email: last, name } : { email: last });
      } else {
        for (const st of subTokens) {
          const clean = st.replace(/^[<("']+|[>)"']+$/g, '').toLowerCase();
          if (EMAIL_RE.test(clean)) out.push({ email: clean });
        }
      }
    }
  }

  return out;
}

/**
 * Formats a clean personalized greeting ("Hi John Doe,") when a valid display name is available,
 * or falls back cleanly to "Hi," without extra whitespace.
 */
export function formatPersonalGreeting(name: string | null | undefined): string {
  const clean = (name ?? '').trim();
  if (!clean || clean.includes('@')) return 'Hi,';
  return `Hi ${clean},`;
}
