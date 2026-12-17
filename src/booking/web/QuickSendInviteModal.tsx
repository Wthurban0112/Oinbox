// Reusable launcher modal that lazily fetches host Event Types & availability timezone
// and opens SendBookingInviteDialog pre-filled for a specific contact + business mailbox.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get } from '../../web/lib/api';
import type { Mailbox } from '../../web/lib/types';
import { PageSpinner } from '../../web/components/ui/misc';
import { Dialog, useToast } from '../../web/components/ui/overlay';
import type { BookingEventType } from '../shared/types';
import { SendBookingInviteDialog } from './SendBookingInviteDialog';

export interface QuickInviteTarget {
  email: string;
  name: string;
  company?: string;
  fromCrm?: boolean;
}

export function QuickSendInviteModal({
  target,
  mailboxId,
  mailboxes,
  onClose,
}: {
  target: QuickInviteTarget | null;
  mailboxId?: number;
  mailboxes: Mailbox[];
  onClose: () => void;
}) {
  const open = Boolean(target);
  const qc = useQueryClient();
  const toast = useToast();

  const eventTypesQ = useQuery({
    queryKey: ['booking', 'event-types'],
    queryFn: () => get<{ eventTypes: BookingEventType[] }>('/booking/event-types'),
    enabled: open,
    staleTime: 30_000,
  });

  const availabilityQ = useQuery({
    queryKey: ['booking', 'availability'],
    queryFn: () => get<{ timezone: string }>('/booking/availability'),
    enabled: open,
    staleTime: 60_000,
  });

  if (!target) return null;

  if (eventTypesQ.isLoading || availabilityQ.isLoading) {
    return (
      <Dialog open onClose={onClose} title="Send Booking / Invite" size="sm">
        <div className="py-6">
          <PageSpinner />
        </div>
      </Dialog>
    );
  }

  return (
    <SendBookingInviteDialog
      eventTypes={eventTypesQ.data?.eventTypes ?? []}
      mailboxes={mailboxes}
      initialMailboxId={mailboxId}
      initialRecipients={[
        {
          email: target.email,
          name: target.name,
          fromCrm: target.fromCrm,
          company: target.company,
        },
      ]}
      defaultTimezone={availabilityQ.data?.timezone}
      onClose={onClose}
      onDone={(summary) => {
        onClose();
        toast.success(summary);
        void qc.invalidateQueries({ queryKey: ['crm', 'contact', target.email.trim().toLowerCase()] });
      }}
    />
  );
}
