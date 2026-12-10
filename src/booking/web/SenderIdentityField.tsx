// Reusable "Send as User" vs "Send as Company" sender identity selector for Event Type settings
// and the host "Send Booking / Invite" modal.
import { Building2, User } from 'lucide-react';
import { Field, Input } from '../../web/components/ui/form';
import {
  DEFAULT_COMPANY_SENDER_PREFIX,
  formatCompanyDisplayName,
  type BookingSenderMode,
} from '../shared/types';

function extractDomain(email: string): string {
  const idx = email.lastIndexOf('@');
  return idx >= 0 ? email.slice(idx + 1).trim().toLowerCase() : '';
}

function previewPrefix(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9._+-]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
  return cleaned || DEFAULT_COMPANY_SENDER_PREFIX;
}

export function SenderIdentityField({
  senderMode,
  onSenderModeChange,
  companySenderPrefix,
  onCompanySenderPrefixChange,
  mailboxAddress,
  hostName,
  brandLabel,
  className,
}: {
  senderMode: BookingSenderMode;
  onSenderModeChange: (mode: BookingSenderMode) => void;
  companySenderPrefix: string;
  onCompanySenderPrefixChange: (prefix: string) => void;
  mailboxAddress: string;
  hostName?: string;
  brandLabel?: string | null;
  className?: string;
}) {
  const domain = extractDomain(mailboxAddress) || 'yourdomain.com';
  const cleanPrefix = previewPrefix(companySenderPrefix);
  const companyAddress = `${cleanPrefix}@${domain}`;
  const companyName = formatCompanyDisplayName(brandLabel, domain);
  const userLabel = hostName?.trim() ? `${hostName.trim()} <${mailboxAddress}>` : mailboxAddress;
  const baseLocalPart = cleanPrefix.split('+')[0] || 'booking';

  return (
    <Field
      label="Invite Sender Identity"
      hint="Choose whether booking emails and .ics calendar invites come from your personal mailbox or an automated company address."
      className={className}
    >
      <div className="space-y-2.5">
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Invite Sender Identity">
          <button
            type="button"
            role="radio"
            aria-checked={senderMode === 'user'}
            onClick={() => onSenderModeChange('user')}
            className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
              senderMode === 'user'
                ? 'border-primary bg-primary-soft/60'
                : 'border-border bg-surface hover:border-border-strong'
            }`}
          >
            <User className={`mt-0.5 h-4 w-4 shrink-0 ${senderMode === 'user' ? 'text-primary-text' : 'text-faint'}`} />
            <div className="min-w-0">
              <div className="text-xs font-semibold">Send as User (Default)</div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-muted" title={userLabel}>
                {mailboxAddress || 'host@yourdomain.com'}
              </div>
              <div className="mt-0.5 text-[11px] text-muted">Sends with your display name and mailbox address.</div>
            </div>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={senderMode === 'company'}
            onClick={() => onSenderModeChange('company')}
            className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
              senderMode === 'company'
                ? 'border-primary bg-primary-soft/60'
                : 'border-border bg-surface hover:border-border-strong'
            }`}
          >
            <Building2 className={`mt-0.5 h-4 w-4 shrink-0 ${senderMode === 'company' ? 'text-primary-text' : 'text-faint'}`} />
            <div className="min-w-0">
              <div className="text-xs font-semibold">Send as Company</div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-muted" title={`${companyName} <${companyAddress}>`}>
                {companyAddress}
              </div>
              <div className="mt-0.5 text-[11px] text-muted">
                Uses <span className="font-medium text-fg">{companyName}</span> as From &amp; .ics Organizer; replies route to you.
              </div>
            </div>
          </button>
        </div>

        {senderMode === 'company' && (
          <div className="space-y-2.5 rounded-xl border border-border bg-surface-2/40 p-3">
            <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
              <Field label="Company sender prefix" hint="Customize the local-part before @domain (default: booking+invite).">
                <div className="flex items-center">
                  <Input
                    value={companySenderPrefix}
                    onChange={(e) => onCompanySenderPrefixChange(e.target.value)}
                    placeholder={DEFAULT_COMPANY_SENDER_PREFIX}
                    maxLength={64}
                    className="rounded-r-none font-mono text-[12.5px]"
                  />
                  <span className="inline-flex h-9 shrink-0 items-center rounded-r-lg border border-l-0 border-border bg-surface-2 px-2.5 font-mono text-xs text-muted">
                    @{domain}
                  </span>
                </div>
              </Field>
            </div>
            <div className="space-y-0.5 rounded-lg border border-border/70 bg-surface px-2.5 py-2 text-[11.5px] text-muted">
              <div className="truncate">
                <span className="font-medium text-fg">From &amp; .ics Organizer:</span>{' '}
                <span className="font-mono">{companyName} &lt;{companyAddress}&gt;</span>
              </div>
              <div className="truncate">
                <span className="font-medium text-fg">Reply-To &amp; Host Attendee:</span>{' '}
                <span className="font-mono">{mailboxAddress}</span>
              </div>
            </div>
            <p className="text-[11.5px] leading-relaxed text-muted">
              Tip: Ensure Cloudflare Email Routing has a rule or catch-all for{' '}
              <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px] text-fg">{baseLocalPart}@{domain}</code>{' '}
              (which automatically covers{' '}
              <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px] text-fg">{companyAddress}</code>) if
              recipients reply directly.
            </p>
          </div>
        )}
      </div>
    </Field>
  );
}
