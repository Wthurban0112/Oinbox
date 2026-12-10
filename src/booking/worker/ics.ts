// Pure TypeScript RFC 5545 iCalendar (.ics) generator for Cloudflare Workers.
// Produces folded CRLF-delimited VCALENDAR invites for both REQUEST and CANCEL methods.

function icsTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  return (
    String(d.getUTCFullYear()).padStart(4, '0') +
    String(d.getUTCMonth() + 1).padStart(2, '0') +
    String(d.getUTCDate()).padStart(2, '0') +
    'T' +
    String(d.getUTCHours()).padStart(2, '0') +
    String(d.getUTCMinutes()).padStart(2, '0') +
    String(d.getUTCSeconds()).padStart(2, '0') +
    'Z'
  );
}

function icsEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function foldIcsLine(line: string): string {
  const max = 72;
  if (line.length <= max) return line;
  const parts: string[] = [];
  let i = 0;
  while (i < line.length) {
    const chunkLen = i === 0 ? max : max - 1;
    parts.push((i === 0 ? '' : ' ') + line.slice(i, i + chunkLen));
    i += chunkLen;
  }
  return parts.join('\r\n');
}

export interface IcsInviteInput {
  uid: string;
  method: 'REQUEST' | 'CANCEL';
  sequence?: number;
  startTimeUtc: number;
  endTimeUtc: number;
  summary: string;
  description: string;
  location?: string;
  organizerName: string;
  organizerEmail: string;
  attendeeName: string;
  attendeeEmail: string;
  additionalAttendees?: Array<{ name?: string; email: string; partstat?: 'ACCEPTED' | 'NEEDS-ACTION' | 'DECLINED' }>;
}

export function buildIcsInvite(input: IcsInviteInput): string {
  const isCancel = input.method === 'CANCEL';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//OpenInbox//Calendar & Booking//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${input.method}`,
    'BEGIN:VEVENT',
    `UID:${input.uid}`,
    `DTSTAMP:${icsTimestamp(Date.now())}`,
    `DTSTART:${icsTimestamp(input.startTimeUtc)}`,
    `DTEND:${icsTimestamp(input.endTimeUtc)}`,
    `SEQUENCE:${input.sequence ?? (isCancel ? 1 : 0)}`,
    `STATUS:${isCancel ? 'CANCELLED' : 'CONFIRMED'}`,
    `SUMMARY:${icsEscape(input.summary)}`,
    `DESCRIPTION:${icsEscape(input.description)}`,
  ];
  if (input.location?.trim()) {
    lines.push(`LOCATION:${icsEscape(input.location.trim())}`);
  }
  lines.push(
    `ORGANIZER;CN="${input.organizerName.replace(/"/g, '')}":mailto:${input.organizerEmail}`,
    `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=${isCancel ? 'DECLINED' : 'ACCEPTED'};CN="${input.attendeeName.replace(/"/g, '')}":mailto:${input.attendeeEmail}`,
  );
  const seen = new Set<string>([input.organizerEmail.toLowerCase(), input.attendeeEmail.toLowerCase()]);
  for (const extra of input.additionalAttendees ?? []) {
    const email = extra.email.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    const cn = (extra.name?.trim() || email).replace(/"/g, '');
    const partstat = isCancel ? 'DECLINED' : (extra.partstat ?? 'NEEDS-ACTION');
    lines.push(
      `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=${partstat};CN="${cn}":mailto:${email}`,
    );
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}
