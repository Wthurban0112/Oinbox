import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  Building2,
  Calendar,
  CalendarPlus,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileSignature,
  Globe,
  MapPin,
  Paperclip,
  Pencil,
  Phone,
  Send,
  Trash2,
  Upload,
  Users,
  Video,
  X,
  XCircle,
} from 'lucide-react';
import { api, del, errorText, get, patch, post, put } from '../../web/lib/api';
import { bytes } from '../../web/lib/format';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import { copyText } from '../../web/lib/utils';
import type { Mailbox } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Field, Input, Select, Switch } from '../../web/components/ui/form';
import { Alert, Badge, Card, CardHeader, EmptyState, PageHeader, PageSpinner, StatusPill } from '../../web/components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../web/components/ui/overlay';
import {
  BOOKING_LOCATION_LABELS,
  COMMON_TIMEZONES,
  DEFAULT_COMPANY_SENDER_PREFIX,
  formatCompanyDisplayName,
  MAX_BOOKING_EVENT_ATTACHMENTS,
  MAX_BOOKING_EVENT_ATTACHMENTS_BYTES,
  type AvailabilityDay,
  type BookingDomainStatusInfo,
  type BookingEventAttachment,
  type BookingEventType,
  type BookingLocationType,
  type BookingRecord,
  type BookingSenderMode,
  type UserAvailability,
} from '../shared/types';
import { DescriptionEditor } from './DescriptionEditor';
import { descriptionToPlainPreview } from './descriptionHtml';
import { SendBookingInviteDialog } from './SendBookingInviteDialog';
import { SenderIdentityField } from './SenderIdentityField';

const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function formatBookingTime(startUtc: number, endUtc: number, tz: string): string {
  try {
    const d = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(startUtc));
    const t = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    return `${d} · ${t.format(new Date(startUtc))} – ${t.format(new Date(endUtc))}`;
  } catch {
    return new Date(startUtc).toLocaleString();
  }
}

function LocationIcon({ type }: { type: BookingLocationType }) {
  if (type === 'phone') return <Phone className="h-3.5 w-3.5 text-faint" />;
  if (type === 'in_person') return <MapPin className="h-3.5 w-3.5 text-faint" />;
  return <Video className="h-3.5 w-3.5 text-faint" />;
}

export default function CalendarBookingPage() {
  const [searchParams] = useSearchParams();
  const initialTab = (() => {
    const t = searchParams.get('tab');
    return t === 'bookings' || t === 'availability' ? t : 'events';
  })();
  const [tab, setTab] = useState<'events' | 'availability' | 'bookings'>(initialTab);
  const [bookingScope, setBookingScope] = useState<'upcoming' | 'past'>('upcoming');
  const [editing, setEditing] = useState<BookingEventType | 'new' | null>(null);
  const [sendInviteFor, setSendInviteFor] = useState<BookingEventType | 'pick' | null>(null);
  const [deleting, setDeleting] = useState<BookingEventType | null>(null);
  const [cancelling, setCancelling] = useState<BookingRecord | null>(null);

  useEffect(() => {
    const t = searchParams.get('tab');
    if (t === 'bookings' || t === 'availability' || t === 'events') setTab(t);
  }, [searchParams]);

  const toast = useToast();
  const invalidate = useInvalidate();
  const { run, busy } = useAction();

  const [activatingDomainId, setActivatingDomainId] = useState<number | null>(null);
  const [subdomainNotice, setSubdomainNotice] = useState<{ tone: 'danger' | 'warning'; text: string } | null>(null);

  const availQ = useQuery({ queryKey: ['booking', 'availability'], queryFn: () => get<UserAvailability>('/booking/availability') });
  const typesQ = useQuery({ queryKey: ['booking', 'event-types'], queryFn: () => get<{ eventTypes: BookingEventType[] }>('/booking/event-types') });
  const domainsQ = useQuery({ queryKey: ['booking', 'domains'], queryFn: () => get<{ domains: BookingDomainStatusInfo[] }>('/booking/domains') });
  const bookingsQ = useQuery({
    queryKey: ['booking', 'bookings', bookingScope],
    queryFn: () => get<{ bookings: BookingRecord[] }>(`/booking/bookings?scope=${bookingScope}`),
  });
  const mailboxesQ = useQuery({ queryKey: ['mailboxes'], queryFn: () => get<Mailbox[]>('/mailboxes') });
  const esignTemplatesQ = useQuery({
    queryKey: ['esign', 'templates'],
    queryFn: () => get<{ templates: Array<{ id: number; title: string }> }>('/esign/templates').catch(() => ({ templates: [] })),
  });

  const refresh = () =>
    invalidate(
      ['booking', 'availability'],
      ['booking', 'event-types'],
      ['booking', 'domains'],
      ['booking', 'bookings', 'upcoming'],
      ['booking', 'bookings', 'past'],
    );

  const eventTypes = typesQ.data?.eventTypes ?? [];
  const bookingDomains = domainsQ.data?.domains ?? [];
  const bookings = bookingsQ.data?.bookings ?? [];
  const mailboxes = mailboxesQ.data ?? [];
  const signatureTemplates = esignTemplatesQ.data?.templates ?? [];
  const username = availQ.data?.username ?? 'host';

  const activateSubdomain = async (d: BookingDomainStatusInfo) => {
    setActivatingDomainId(d.domainId);
    setSubdomainNotice(null);
    try {
      const res = await post<{ hostname: string; active: boolean; status: string; warning?: string }>(
        `/booking/domains/${d.domainId}/activate-subdomain`,
        {},
      );
      await refresh();
      if (res.warning) {
        setSubdomainNotice({ tone: 'warning', text: res.warning });
      } else {
        toast.success(`Activated https://${res.hostname} on Cloudflare`);
      }
    } catch (err) {
      setSubdomainNotice({ tone: 'danger', text: errorText(err) });
    } finally {
      setActivatingDomainId(null);
    }
  };

  const fullLink = (urlOrPath: string) => (/^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${window.location.origin}${urlOrPath}`);

  return (
    <div className="h-full overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-5xl flex-col gap-5 px-5 py-6">
        <PageHeader
          title="Calendar & Booking"
          description="Set your weekly working hours, publish clean bookings.<domain> links with automatic .ics invites, and manage bookings."
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {mailboxes.some((m) => m.canSend) && (
                <Button size="sm" icon={<Send className="h-4 w-4" />} onClick={() => setSendInviteFor('pick')}>
                  Send Booking / Invite
                </Button>
              )}
              <Button variant="primary" size="sm" icon={<CalendarPlus className="h-4 w-4" />} onClick={() => setEditing('new')} disabled={!mailboxes.length}>
                New Event Type
              </Button>
            </div>
          }
        />

        {bookingDomains.length > 0 && (
          <Card className="p-4">
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[13px] font-semibold">
                  <Globe className="h-4 w-4 text-primary-text" />
                  Custom Booking Subdomains (<code>bookings.&lt;domain&gt;</code>)
                </div>
                <span className="text-[11.5px] text-muted">
                  Auto-provisioned via Cloudflare Custom Domains · Legacy <code>/book/{username}/&lt;slug&gt;</code> links always work
                </span>
              </div>

              {subdomainNotice && (
                <Alert tone={subdomainNotice.tone}>{subdomainNotice.text}</Alert>
              )}

              <div className="flex flex-wrap gap-2">
                {bookingDomains.map((d) => {
                  const isActive = d.active || eventTypes.some((et) => et.domainId === d.domainId && et.bookingsSubdomainActive);
                  return (
                    <div
                      key={d.domainId}
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-2/40 px-3 py-1.5 text-xs"
                    >
                      <span className="font-mono text-fg">{d.expectedHostname}</span>
                      {isActive ? (
                        <>
                          <StatusPill tone="success">Active</StatusPill>
                          <a
                            href={`https://${d.expectedHostname}/`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[11.5px] text-primary-text hover:underline"
                          >
                            Directory
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </>
                      ) : (
                        <>
                          <StatusPill tone="warning">Not active</StatusPill>
                          <Button
                            size="xs"
                            variant="primary"
                            loading={activatingDomainId === d.domainId}
                            onClick={() => void activateSubdomain(d)}
                          >
                            Activate on Cloudflare
                          </Button>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </Card>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTab('events')}
              className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${tab === 'events' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'}`}
            >
              Event Types ({eventTypes.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('availability')}
              className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${tab === 'availability' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'}`}
            >
              Weekly Availability
            </button>
            <button
              type="button"
              onClick={() => setTab('bookings')}
              className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${tab === 'bookings' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'}`}
            >
              Bookings ({bookings.length})
            </button>
          </div>
          {tab === 'bookings' && (
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant={bookingScope === 'upcoming' ? 'primary' : undefined} onClick={() => setBookingScope('upcoming')}>
                Upcoming
              </Button>
              <Button size="xs" variant={bookingScope === 'past' ? 'primary' : undefined} onClick={() => setBookingScope('past')}>
                Past &amp; Cancelled
              </Button>
            </div>
          )}
        </div>

        {tab === 'events' &&
          (typesQ.isLoading ? (
            <PageSpinner />
          ) : eventTypes.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Calendar />}
                title="No event types yet"
                action={
                  <Button variant="primary" size="sm" icon={<CalendarPlus className="h-4 w-4" />} onClick={() => setEditing('new')} disabled={!mailboxes.length}>
                    Create Event Type
                  </Button>
                }
              >
                Create an event type (e.g. &ldquo;30-Min Intro Call&rdquo;) tied to your business mailbox to publish your /book/{username}/… link.
              </EmptyState>
            </Card>
          ) : (
            <div className="grid gap-3.5 sm:grid-cols-2">
              {eventTypes.map((et) => (
                <Card key={et.id} className="flex flex-col gap-3 p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate text-sm font-semibold">{et.title}</h3>
                        <StatusPill tone={et.isActive ? 'success' : 'neutral'}>{et.isActive ? 'Active' : 'Paused'}</StatusPill>
                      </div>
                      <div className="mt-1 truncate font-mono text-xs text-primary-text" title={fullLink(et.bookingUrl || et.bookingPath)}>
                        {et.bookingUrl?.startsWith('http') ? et.bookingUrl : et.bookingPath}
                      </div>
                    </div>
                    <Switch
                      checked={et.isActive}
                      onChange={(isActive) =>
                        run(`toggle-${et.id}`, () => patch(`/booking/event-types/${et.id}`, { isActive }).then(refresh), isActive ? 'Event type enabled' : 'Event type paused')
                      }
                      label={`Toggle ${et.title}`}
                    />
                  </div>

                  {descriptionToPlainPreview(et.description) && (
                    <p className="line-clamp-2 text-xs text-muted">{descriptionToPlainPreview(et.description)}</p>
                  )}

                  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-muted">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5 text-faint" />
                      {et.durationMinutes} min
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <LocationIcon type={et.locationType} />
                      <span className="max-w-44 truncate">{et.locationValue || BOOKING_LOCATION_LABELS[et.locationType]}</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Users className="h-3.5 w-3.5 text-faint" />
                      {et.upcomingCount} upcoming
                    </span>
                  </div>

                  {(et.attachments.length > 0 || et.linkedSignatureTemplateTitle || et.senderMode === 'company') && (
                    <div className="flex flex-wrap gap-1.5">
                      {et.senderMode === 'company' && (
                        <Badge tone="primary">
                          <span className="inline-flex items-center gap-1">
                            <Building2 className="h-3 w-3" />
                            Send as Company
                          </span>
                        </Badge>
                      )}
                      {et.attachments.length > 0 && (
                        <Badge tone="neutral">
                          <span className="inline-flex items-center gap-1">
                            <Paperclip className="h-3 w-3" />
                            {et.attachments.length} {et.attachments.length === 1 ? 'attachment' : 'attachments'}
                          </span>
                        </Badge>
                      )}
                      {et.linkedSignatureTemplateTitle && (
                        <Badge tone="primary">
                          <span className="inline-flex items-center gap-1">
                            <FileSignature className="h-3 w-3" />
                            Auto-sign: {et.linkedSignatureTemplateTitle}
                          </span>
                        </Badge>
                      )}
                    </div>
                  )}

                  <div className="text-[11.5px] text-faint">
                    {et.senderMode === 'company'
                      ? `Invites sent as ${formatCompanyDisplayName(et.mailboxBrandLabel, et.mailboxAddress.split('@')[1] || '')} (${et.companySenderPrefix}@${et.mailboxAddress.split('@')[1] || ''}) · replies to ${et.mailboxAddress}`
                      : `Invites sent from ${et.mailboxAddress}`}
                  </div>

                  <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-border pt-3">
                    <Button
                      size="xs"
                      icon={<Copy className="h-3.5 w-3.5" />}
                      onClick={() => {
                        void copyText(fullLink(et.bookingUrl || et.bookingPath));
                        toast.success('Booking link copied');
                      }}
                    >
                      Copy Booking Link
                    </Button>
                    <a
                      href={et.bookingUrl?.startsWith('http') ? et.bookingUrl : et.bookingPath}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Preview
                    </a>
                    <Button size="xs" icon={<Send className="h-3.5 w-3.5" />} onClick={() => setSendInviteFor(et)}>
                      Send Invite
                    </Button>
                    <div className="flex-1" />
                    <Button size="xs" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(et)}>
                      Edit
                    </Button>
                    <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5 text-danger" />} onClick={() => setDeleting(et)} aria-label="Delete" />
                  </div>
                </Card>
              ))}
            </div>
          ))}

        {tab === 'availability' && (availQ.isLoading || !availQ.data ? <PageSpinner /> : <AvailabilityEditor initial={availQ.data} onSaved={refresh} />)}

        {tab === 'bookings' &&
          (bookingsQ.isLoading ? (
            <PageSpinner />
          ) : bookings.length === 0 ? (
            <Card>
              <EmptyState icon={<Calendar />} title={bookingScope === 'upcoming' ? 'No upcoming bookings' : 'No past or cancelled bookings'}>
                Share your /book/{username}/… link or ask the AI Assistant in Mail to insert your booking link in a reply draft.
              </EmptyState>
            </Card>
          ) : (
            <div className="flex flex-col gap-3">
              {bookings.map((b) => (
                <Card key={b.id} className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                  <div className="min-w-56 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold">{b.eventTypeTitle}</span>
                      <StatusPill tone={b.status === 'confirmed' ? 'success' : 'danger'}>{b.status === 'confirmed' ? 'Confirmed' : 'Cancelled'}</StatusPill>
                      <Badge tone="neutral">{b.durationMinutes} min</Badge>
                    </div>
                    <div className="text-xs font-medium text-fg">{formatBookingTime(b.startTimeUtc, b.endTimeUtc, b.hostTimezone)}</div>
                    <div className="text-xs text-muted">
                      Guest: <strong className="font-medium text-fg">{b.guestName}</strong> ({b.guestEmail})
                      {b.additionalGuests?.length > 0 && ` + ${b.additionalGuests.join(', ')}`}
                      {b.locationValue ? ` · ${b.locationValue}` : ''}
                    </div>
                    {b.guestNotes && <div className="text-xs text-muted">Notes: {b.guestNotes}</div>}
                  </div>
                  <div className="flex items-center gap-2">
                    <a
                      href={b.icsDownloadUrl}
                      download="invite.ics"
                      className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                    >
                      <Download className="h-3.5 w-3.5" />
                      .ics
                    </a>
                    {b.status === 'confirmed' && (
                      <Button size="xs" variant="danger" icon={<XCircle className="h-3.5 w-3.5" />} onClick={() => setCancelling(b)}>
                        Cancel
                      </Button>
                    )}
                  </div>
                </Card>
              ))}
            </div>
          ))}

        {editing && (
          <EventTypeDialog
            initial={editing === 'new' ? null : editing}
            username={username}
            mailboxes={mailboxes}
            signatureTemplates={signatureTemplates}
            onClose={() => setEditing(null)}
            onChanged={refresh}
            onSaved={() => {
              setEditing(null);
              refresh();
            }}
          />
        )}

        {sendInviteFor !== null && (
          <SendBookingInviteDialog
            eventTypes={eventTypes}
            mailboxes={mailboxes}
            initialEventTypeId={sendInviteFor === 'pick' ? undefined : sendInviteFor.id}
            defaultTimezone={availQ.data?.timezone}
            onClose={() => setSendInviteFor(null)}
            onDone={(summary) => {
              setSendInviteFor(null);
              refresh();
              toast.success(summary);
            }}
          />
        )}

        <ConfirmDialog
          open={Boolean(deleting)}
          danger
          icon={<Trash2 />}
          onClose={() => setDeleting(null)}
          title={`Delete "${deleting?.title}"?`}
          confirmLabel="Delete"
          loading={busy === 'delete-et'}
          onConfirm={() =>
            deleting &&
            run(
              'delete-et',
              () =>
                del(`/booking/event-types/${deleting.id}`).then(() => {
                  setDeleting(null);
                  refresh();
                }),
              'Event type deleted',
            )
          }
        >
          This removes {deleting?.bookingPath} and its associated booking records.
        </ConfirmDialog>

        <ConfirmDialog
          open={Boolean(cancelling)}
          danger
          icon={<XCircle />}
          onClose={() => setCancelling(null)}
          title={`Cancel booking with ${cancelling?.guestName}?`}
          confirmLabel="Cancel booking"
          loading={busy === 'cancel-booking'}
          onConfirm={() =>
            cancelling &&
            run(
              'cancel-booking',
              () =>
                post(`/booking/bookings/${cancelling.id}/cancel`, { reason: 'Cancelled by host' }).then(() => {
                  setCancelling(null);
                  refresh();
                }),
              'Booking cancelled & .ics cancellation emailed',
            )
          }
        >
          A cancellation calendar invite (.ics) will be emailed to {cancelling?.guestEmail} and your host mailbox.
        </ConfirmDialog>
      </div>
    </div>
  );
}

function AvailabilityEditor({ initial, onSaved }: { initial: UserAvailability; onSaved: () => void }) {
  const detectedTz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  })();

  const [timezone, setTimezone] = useState(initial.timezone);
  const [days, setDays] = useState<AvailabilityDay[]>(initial.days);
  const { run, busy } = useAction();

  useEffect(() => {
    setTimezone(initial.timezone);
    setDays(initial.days);
  }, [initial]);

  const tzOptions = [...new Set([detectedTz, timezone, ...COMMON_TIMEZONES])];

  return (
    <Card>
      <CardHeader
        icon={<Globe />}
        title="Weekly Working Hours & Timezone"
        description="Applied to all of your booking event types. Visitors automatically see slots converted to their local browser timezone."
      />
      <div className="space-y-5 p-5">
        <div className="max-w-sm">
          <Field label="Your timezone" hint="IANA timezone used to interpret your weekly working hours.">
            <Select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
              {tzOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="divide-y divide-border rounded-xl border border-border">
          {days.map((d) => (
            <div key={d.dayOfWeek} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
              <div className="flex w-36 items-center gap-3">
                <Switch
                  checked={d.isEnabled}
                  onChange={(isEnabled) => setDays((prev) => prev.map((item) => (item.dayOfWeek === d.dayOfWeek ? { ...item, isEnabled } : item)))}
                  label={DAY_LABELS[d.dayOfWeek]}
                />
                <span className={d.isEnabled ? 'font-medium text-fg' : 'text-muted'}>{DAY_LABELS[d.dayOfWeek]}</span>
              </div>
              {d.isEnabled ? (
                <div className="flex items-center gap-2">
                  <Input
                    type="time"
                    value={d.startTime}
                    onChange={(e) => setDays((prev) => prev.map((item) => (item.dayOfWeek === d.dayOfWeek ? { ...item, startTime: e.target.value } : item)))}
                    className="h-8 w-32 text-xs"
                  />
                  <span className="text-xs text-muted">to</span>
                  <Input
                    type="time"
                    value={d.endTime}
                    onChange={(e) => setDays((prev) => prev.map((item) => (item.dayOfWeek === d.dayOfWeek ? { ...item, endTime: e.target.value } : item)))}
                    className="h-8 w-32 text-xs"
                  />
                </div>
              ) : (
                <span className="text-xs text-faint">Unavailable</span>
              )}
            </div>
          ))}
        </div>

        <div className="flex justify-end">
          <Button
            variant="primary"
            size="sm"
            loading={busy === 'save-avail'}
            onClick={() => run('save-avail', () => put('/booking/availability', { timezone, days }).then(onSaved), 'Weekly availability saved')}
          >
            Save availability
          </Button>
        </div>
      </div>
    </Card>
  );
}

function EventTypeDialog({
  initial,
  username,
  mailboxes,
  signatureTemplates,
  onClose,
  onChanged,
  onSaved,
}: {
  initial: BookingEventType | null;
  username: string;
  mailboxes: Mailbox[];
  signatureTemplates: Array<{ id: number; title: string }>;
  onClose: () => void;
  onChanged: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [title, setTitle] = useState(initial?.title ?? '30-Min Intro Call');
  const [slug, setSlug] = useState(initial?.slug ?? '30-min-intro-call');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [mailboxId, setMailboxId] = useState<number>(initial?.mailboxId ?? mailboxes[0]?.id ?? 0);
  const [durationMinutes, setDurationMinutes] = useState(String(initial?.durationMinutes ?? 30));
  const [locationType, setLocationType] = useState<BookingLocationType>(initial?.locationType ?? 'custom_link');
  const [locationValue, setLocationValue] = useState(initial?.locationValue ?? '');
  const [senderMode, setSenderMode] = useState<BookingSenderMode>(initial?.senderMode ?? 'user');
  const [companySenderPrefix, setCompanySenderPrefix] = useState<string>(initial?.companySenderPrefix ?? DEFAULT_COMPANY_SENDER_PREFIX);
  const [linkedTemplateId, setLinkedTemplateId] = useState<string>(initial?.linkedSignatureTemplateId ?? '');

  // Stored attachments (Edit mode) + queued local Files (Create mode)
  const [attachments, setAttachments] = useState<BookingEventAttachment[]>(initial?.attachments ?? []);
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const selectedMailbox = mailboxes.find((m) => m.id === mailboxId) ?? mailboxes[0];

  const totalCount = attachments.length + queuedFiles.length;
  const totalBytes =
    attachments.reduce((sum, a) => sum + a.size_bytes, 0) +
    queuedFiles.reduce((sum, f) => sum + f.size, 0);

  const locationPlaceholder =
    locationType === 'phone' ? '+1 (555) 123-4567' : locationType === 'in_person' ? '123 Main St, Suite 400' : 'https://meet.google.com/... or Zoom link';

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || !files.length) return;
    setError('');
    const incoming = Array.from(files);
    if (fileInputRef.current) fileInputRef.current.value = '';

    if (totalCount + incoming.length > MAX_BOOKING_EVENT_ATTACHMENTS) {
      setError(`You can attach up to ${MAX_BOOKING_EVENT_ATTACHMENTS} files per event type.`);
      return;
    }

    const incomingBytes = incoming.reduce((sum, f) => sum + f.size, 0);
    if (totalBytes + incomingBytes > MAX_BOOKING_EVENT_ATTACHMENTS_BYTES) {
      setError('Total attachments per event type cannot exceed 5 MB.');
      return;
    }

    if (!initial) {
      setQueuedFiles((prev) => [...prev, ...incoming]);
      return;
    }

    // In Edit mode, upload immediately to R2 (or D1 fallback) and sync DB.
    setUploadingFile(true);
    try {
      for (const file of incoming) {
        const fd = new FormData();
        fd.append('file', file);
        const updated = await api<BookingEventType>(`/booking/event-types/${initial.id}/attachments`, {
          method: 'POST',
          raw: fd,
        });
        setAttachments(updated.attachments);
      }
      onChanged();
      toast.success(incoming.length === 1 ? 'Attachment uploaded' : `${incoming.length} attachments uploaded`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setUploadingFile(false);
    }
  };

  const handleRemoveStored = async (attachmentId: string) => {
    if (!initial) return;
    setRemovingId(attachmentId);
    setError('');
    try {
      const updated = await del<BookingEventType>(`/booking/event-types/${initial.id}/attachments/${encodeURIComponent(attachmentId)}`);
      setAttachments(updated.attachments);
      onChanged();
      toast.success('Attachment removed');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRemovingId(null);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const payload = {
        mailboxId,
        title,
        slug,
        description,
        durationMinutes: Number(durationMinutes),
        locationType,
        locationValue,
        senderMode,
        companySenderPrefix: companySenderPrefix.trim() || DEFAULT_COMPANY_SENDER_PREFIX,
        linkedSignatureTemplateId: linkedTemplateId || null,
      };
      if (initial) {
        await patch(`/booking/event-types/${initial.id}`, payload);
      } else {
        const created = await post<BookingEventType>('/booking/event-types', payload);
        for (const file of queuedFiles) {
          const fd = new FormData();
          fd.append('file', file);
          await api<BookingEventType>(`/booking/event-types/${created.id}/attachments`, {
            method: 'POST',
            raw: fd,
          });
        }
      }
      onSaved();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      title={initial ? `Edit "${initial.title}"` : 'New Event Type'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="booking-event-type-form" loading={busy} disabled={uploadingFile}>
            {initial ? 'Save changes' : 'Create Event Type'}
          </Button>
        </>
      }
    >
      <form id="booking-event-type-form" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="grid gap-3.5 sm:grid-cols-2">
          <Field label="Event title">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} required />
          </Field>
          <Field label="URL slug" hint={`Public link: /book/${username}/${slug || 'slug'}`}>
            <Input value={slug} onChange={(e) => setSlug(e.target.value)} className="font-mono text-[13px]" required />
          </Field>
          <Field label="Business mailbox" hint="Sends and receives .ics calendar confirmations.">
            <Select value={mailboxId} onChange={(e) => setMailboxId(Number(e.target.value))}>
              {mailboxes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.address}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Duration">
            <Select value={durationMinutes} onChange={(e) => setDurationMinutes(e.target.value)}>
              {[15, 30, 45, 60, 90, 120].map((m) => (
                <option key={m} value={m}>
                  {m} minutes
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Location type">
            <Select value={locationType} onChange={(e) => setLocationType(e.target.value as BookingLocationType)}>
              <option value="custom_link">Video / Custom Link</option>
              <option value="phone">Phone Call</option>
              <option value="in_person">In-Person</option>
            </Select>
          </Field>
          <Field label="Location details">
            <Input value={locationValue} onChange={(e) => setLocationValue(e.target.value)} placeholder={locationPlaceholder} />
          </Field>

          <SenderIdentityField
            senderMode={senderMode}
            onSenderModeChange={setSenderMode}
            companySenderPrefix={companySenderPrefix}
            onCompanySenderPrefixChange={setCompanySenderPrefix}
            mailboxAddress={selectedMailbox?.address ?? initial?.mailboxAddress ?? ''}
            hostName={selectedMailbox?.displayName || initial?.hostName || ''}
            brandLabel={selectedMailbox?.brandLabel ?? initial?.mailboxBrandLabel ?? null}
            className="sm:col-span-2"
          />

          <Field
            label="Description (optional)"
            hint="Supports headings, font sizes, bold, italic, underline, lists, clickable links, or raw HTML."
            className="sm:col-span-2"
          >
            <DescriptionEditor value={description} onChange={setDescription} />
          </Field>

          {/* Auto-Generate E-Signature Link on Booking */}
          <Field
            label="Auto-Generate E-Signature Link on Booking (Optional)"
            hint={
              signatureTemplates.length
                ? 'Automatically creates a personalized signing request for the guest and embeds a "Review & Sign Document" button in their booking confirmation email & .ics invite.'
                : 'Create a template in Contracts & E-Sign first to auto-send NDAs or intake agreements on booking.'
            }
            className="sm:col-span-2"
          >
            <Select value={linkedTemplateId} onChange={(e) => setLinkedTemplateId(e.target.value)}>
              <option value="">None</option>
              {signatureTemplates.map((tpl) => (
                <option key={tpl.id} value={String(tpl.id)}>
                  {tpl.title}
                </option>
              ))}
            </Select>
          </Field>

          {/* Static Confirmation Email Attachments */}
          <Field
            label="Confirmation Email Attachments (Optional)"
            hint={`Attach up to ${MAX_BOOKING_EVENT_ATTACHMENTS} static files (PDF, DOCX, PNG, JPG — max 5 MB total). Automatically bundled alongside invite.ics in the guest's confirmation email.`}
            className="sm:col-span-2"
          >
            <div className="space-y-2.5 rounded-lg border border-border bg-surface-2/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-muted">
                  {totalCount} / {MAX_BOOKING_EVENT_ATTACHMENTS} files · {bytes(totalBytes)} / 5 MB
                </div>
                <div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.doc,.png,.jpg,.jpeg,.webp"
                    className="hidden"
                    onChange={(e) => void handleFilesSelected(e.target.files)}
                  />
                  <Button
                    type="button"
                    size="xs"
                    icon={<Upload className="h-3.5 w-3.5" />}
                    loading={uploadingFile}
                    disabled={totalCount >= MAX_BOOKING_EVENT_ATTACHMENTS || uploadingFile}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    Upload file
                  </Button>
                </div>
              </div>

              {(attachments.length > 0 || queuedFiles.length > 0) && (
                <div className="space-y-1.5">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="flex items-center justify-between gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Paperclip className="h-3.5 w-3.5 shrink-0 text-primary-text" />
                        <span className="truncate font-medium text-fg">{att.file_name}</span>
                        <span className="shrink-0 text-[11px] text-faint">{bytes(att.size_bytes)}</span>
                      </span>
                      <button
                        type="button"
                        disabled={removingId === att.id}
                        onClick={() => void handleRemoveStored(att.id)}
                        aria-label={`Remove ${att.file_name}`}
                        className="rounded p-1 text-muted transition-colors hover:bg-danger-soft hover:text-danger disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  {queuedFiles.map((file, idx) => (
                    <div
                      key={`${file.name}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Paperclip className="h-3.5 w-3.5 shrink-0 text-primary-text" />
                        <span className="truncate font-medium text-fg">{file.name}</span>
                        <span className="shrink-0 text-[11px] text-faint">{bytes(file.size)} · queued</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setQueuedFiles((prev) => prev.filter((_, i) => i !== idx))}
                        aria-label={`Remove ${file.name}`}
                        className="rounded p-1 text-muted transition-colors hover:bg-danger-soft hover:text-danger"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Field>
        </div>
      </form>
    </Dialog>
  );
}
