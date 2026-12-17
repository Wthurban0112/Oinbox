// "Sent Invites" card for the bottom of the Contact & CRM right-hand sidebar (below Documents & NDAs).
// Shows booking links & direct calendar invites sent to the active contact with one-click Resend
// and a "+ Send Invite" header shortcut that opens SendBookingInviteDialog pre-filled for this contact.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LoaderCircle, Plus, RotateCw, Send } from 'lucide-react';
import { errorText, get, post } from '../../web/lib/api';
import type { Mailbox } from '../../web/lib/types';
import { Badge } from '../../web/components/ui/misc';
import { useToast } from '../../web/components/ui/overlay';
import type { BookingEventType } from '../../booking/shared/types';
import { SendBookingInviteDialog } from '../../booking/web/SendBookingInviteDialog';
import type { CrmSentInviteItem } from '../types';

function formatShortDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatMeetingShort(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatSentMeta(sentCount: number, lastSentAt: string): string {
  const day = formatShortDate(lastSentAt);
  if (sentCount > 1) {
    return day ? `Sent ${sentCount}x · ${day}` : `Sent ${sentCount}x`;
  }
  return day ? `Sent ${day}` : 'Sent';
}

export function SentInvitesCard({
  contactEmail,
  contactName,
  contactCompany,
  isSavedCrmContact,
  activeMailboxId,
  mailboxes,
  invites,
}: {
  contactEmail: string;
  contactName: string;
  contactCompany?: string;
  isSavedCrmContact: boolean;
  activeMailboxId?: number;
  mailboxes: Mailbox[];
  invites: CrmSentInviteItem[];
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [modalOpen, setModalOpen] = useState(false);
  const [resendingId, setResendingId] = useState<string | null>(null);

  // Lazily load Event Types & host availability timezone only when the host clicks "+ Send Invite".
  const eventTypesQ = useQuery({
    queryKey: ['booking', 'event-types'],
    queryFn: () => get<{ eventTypes: BookingEventType[] }>('/booking/event-types'),
    enabled: modalOpen,
    staleTime: 30_000,
  });

  const availabilityQ = useQuery({
    queryKey: ['booking', 'availability'],
    queryFn: () => get<{ timezone: string }>('/booking/availability'),
    enabled: modalOpen,
    staleTime: 60_000,
  });

  const handleResend = async (invite: CrmSentInviteItem) => {
    setResendingId(invite.id);
    try {
      await post<{ ok: true; invite: CrmSentInviteItem }>(
        `/bookings/invites/${encodeURIComponent(invite.id)}/resend`,
      );
      await qc.invalidateQueries({ queryKey: ['crm', 'contact', contactEmail] });
      const label = contactName.trim() || invite.recipientName.trim() || contactEmail;
      toast.success(`Invite resent to ${label}`);
    } catch (e) {
      toast.error(`Could not resend invite: ${errorText(e)}`);
    } finally {
      setResendingId(null);
    }
  };

  const modalReady = modalOpen && !eventTypesQ.isLoading && !availabilityQ.isLoading;

  return (
    <>
      <div className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-semibold text-fg">
            <Send className="h-3.5 w-3.5 text-muted" />
            Sent Invites
          </span>
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            disabled={modalOpen && !modalReady}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-primary-text hover:underline disabled:opacity-60"
          >
            {modalOpen && !modalReady ? (
              <LoaderCircle className="h-2.5 w-2.5 animate-spin" />
            ) : (
              <Plus className="h-3 w-3" />
            )}
            Send Invite
          </button>
        </div>

        {invites.length > 0 ? (
          <div className="space-y-1.5">
            {invites.map((inv) => {
              const busy = resendingId === inv.id;
              const isDirect = inv.inviteType === 'direct_invite';
              return (
                <div key={inv.id} className="rounded-lg bg-bg/70 px-2.5 py-2 text-xs">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-medium text-fg">{inv.eventTitle}</span>
                    <Badge tone={isDirect ? 'success' : 'primary'}>
                      {isDirect ? 'Calendar Invite' : 'Link Sent'}
                    </Badge>
                  </div>
                  {isDirect && inv.meetingStartUtc && (
                    <div className="mt-0.5 truncate text-[11px] text-muted">
                      {formatMeetingShort(inv.meetingStartUtc)}
                    </div>
                  )}
                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] text-muted">
                      {formatSentMeta(inv.sentCount, inv.lastSentAt)}
                    </span>
                    <button
                      type="button"
                      disabled={resendingId !== null}
                      onClick={() => void handleResend(inv)}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] font-medium text-fg transition-colors hover:border-primary/50 hover:bg-primary-soft/40 hover:text-primary-text disabled:opacity-50"
                    >
                      <RotateCw className={`h-2.5 w-2.5 ${busy ? 'animate-spin' : ''}`} />
                      {busy ? 'Sending…' : 'Resend'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-faint">No invites sent to this contact yet.</p>
        )}
      </div>

      {modalReady && (
        <SendBookingInviteDialog
          eventTypes={eventTypesQ.data?.eventTypes ?? []}
          mailboxes={mailboxes}
          initialMailboxId={activeMailboxId}
          initialRecipients={[
            {
              email: contactEmail,
              name: contactName,
              fromCrm: isSavedCrmContact,
              company: contactCompany || undefined,
            },
          ]}
          defaultTimezone={availabilityQ.data?.timezone}
          onClose={() => setModalOpen(false)}
          onDone={(summary) => {
            setModalOpen(false);
            toast.success(summary);
            void qc.invalidateQueries({ queryKey: ['crm', 'contact', contactEmail] });
          }}
        />
      )}
    </>
  );
}
