import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { Calendar, CheckCircle2, User, XCircle } from 'lucide-react';
import { errorText, get, post } from '../../web/lib/api';
import { Button } from '../../web/components/ui/button';
import { Field, Textarea } from '../../web/components/ui/form';
import { Alert, Card, PageSpinner } from '../../web/components/ui/misc';
import { LogoMark } from '../../web/components/Logo';
import type { PublicCancelBookingInfo } from '../shared/types';

function formatBookingTime(startUtc: number, endUtc: number, tz: string): string {
  try {
    const d = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(startUtc));
    const t = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    return `${d} · ${t.format(new Date(startUtc))} – ${t.format(new Date(endUtc))}`;
  } catch {
    return new Date(startUtc).toLocaleString();
  }
}

export default function PublicCancelPage() {
  const { cancel_token = '' } = useParams();
  const [info, setInfo] = useState<PublicCancelBookingInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError('');
    get<PublicCancelBookingInfo>(`/public/book/cancel/${encodeURIComponent(cancel_token)}`)
      .then((data) => {
        if (!alive) return;
        setInfo(data);
        document.title = `Cancel ${data.eventTypeTitle} · ${data.brandName || data.instanceName}`;
        setDone(data.status === 'cancelled');
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(errorText(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [cancel_token]);

  const confirmCancel = async () => {
    setBusy(true);
    setError('');
    try {
      await post(`/public/book/cancel/${encodeURIComponent(cancel_token)}`, { reason });
      setDone(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg">
        <PageSpinner />
      </div>
    );
  }

  if (loadError || !info) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg p-6">
        <Card className="w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-3 grid h-11 w-11 place-items-center rounded-xl bg-danger-soft text-danger">
            <XCircle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold">Booking not found</h1>
          <p className="mt-1 text-sm text-muted">{loadError || 'This cancellation link is invalid.'}</p>
        </Card>
      </div>
    );
  }

  const displayBrand = info.brandName || info.instanceName;

  return (
    <div className="min-h-screen bg-bg px-4 py-12">
      <div className="mx-auto max-w-lg">
        <div className="mb-5 flex items-center gap-2.5 text-sm font-semibold">
          {info.brandLogoUrl ? (
            <img src={info.brandLogoUrl} alt={displayBrand} className="h-8 max-w-[180px] w-auto shrink-0 rounded object-contain" />
          ) : (
            <LogoMark size={22} name={displayBrand} />
          )}
          <span className="truncate">{displayBrand}</span>
        </div>

        <Card className="p-6">
          {done ? (
            <div className="space-y-3 text-center">
              <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-success-soft text-success">
                <CheckCircle2 className="h-5 w-5" />
              </div>
              <h1 className="text-lg font-semibold">Booking Cancelled</h1>
              <p className="text-sm text-muted">
                <strong>{info.eventTypeTitle}</strong> with {info.hostName} has been cancelled and a cancellation calendar update (.ics) has been sent to both parties.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <h1 className="text-lg font-semibold">Cancel Booking</h1>
                <p className="mt-1 text-sm text-muted">Confirm cancellation to notify {info.hostName} and release this time slot.</p>
              </div>

              <div className="space-y-2 rounded-xl border border-border bg-surface-2/60 p-4 text-sm">
                <div className="font-semibold text-fg">{info.eventTypeTitle}</div>
                <div className="flex items-center gap-2 text-muted">
                  <User className="h-4 w-4 shrink-0 text-faint" />
                  <span>
                    {info.hostName} &amp; {info.guestName}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-muted">
                  <Calendar className="h-4 w-4 shrink-0 text-faint" />
                  <span>{formatBookingTime(info.startTimeUtc, info.endTimeUtc, info.guestTimezone)}</span>
                </div>
              </div>

              {error && <Alert tone="danger">{error}</Alert>}

              <Field label="Reason (optional)">
                <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Need to reschedule for another day..." />
              </Field>

              <div className="flex justify-end">
                <Button variant="danger" loading={busy} onClick={confirmCancel}>
                  Confirm Cancellation
                </Button>
              </div>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
