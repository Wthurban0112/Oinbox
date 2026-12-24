// Public Booking Directory Page served at `https://bookings.<domain>/` (no login required).
// Displays the company's custom logo/brand label and all active Event Types for that domain.
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { ArrowRight, Clock, MapPin, Phone, User, Video, XCircle } from 'lucide-react';
import { errorText, get } from '../../web/lib/api';
import { Badge, Card, PageSpinner } from '../../web/components/ui/misc';
import { LogoMark } from '../../web/components/Logo';
import { BOOKING_LOCATION_LABELS, type BookingLocationType, type PublicBookingDirectory } from '../shared/types';
import { descriptionToPlainPreview } from './descriptionHtml';
import { useBookingTrackingScripts } from './useTrackingScripts';

function LocationIcon({ type }: { type: BookingLocationType }) {
  if (type === 'phone') return <Phone className="h-3.5 w-3.5 shrink-0 text-faint" />;
  if (type === 'in_person') return <MapPin className="h-3.5 w-3.5 shrink-0 text-faint" />;
  return <Video className="h-3.5 w-3.5 shrink-0 text-faint" />;
}

export default function PublicBookingDirectoryPage({ domain }: { domain: string }) {
  const [dir, setDir] = useState<PublicBookingDirectory | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  useBookingTrackingScripts(dir?.trackingScript);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError('');
    get<PublicBookingDirectory>(`/public/book/portal?domain=${encodeURIComponent(domain)}`)
      .then((data) => {
        if (!alive) return;
        setDir(data);
        document.title = `${data.brandName || data.domainName} · Bookings`;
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
  }, [domain]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg">
        <PageSpinner />
      </div>
    );
  }

  if (loadError || !dir) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg p-6">
        <Card className="w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-3 grid h-11 w-11 place-items-center rounded-xl bg-danger-soft text-danger">
            <XCircle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold">Booking portal unavailable</h1>
          <p className="mt-1 text-sm text-muted">{loadError || `No active booking portal found for ${domain}.`}</p>
        </Card>
      </div>
    );
  }

  const displayBrand = dir.brandName || dir.domainName || dir.instanceName;

  return (
    <div className="min-h-screen bg-bg px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-3xl">
        <div className="mb-6 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5 text-sm font-semibold">
            {dir.brandLogoUrl ? (
              <img src={dir.brandLogoUrl} alt={displayBrand} className="h-9 max-w-[180px] w-auto shrink-0 rounded object-contain" />
            ) : (
              <LogoMark size={24} name={displayBrand} />
            )}
            <span className="truncate text-base">{displayBrand}</span>
          </div>
          <Badge tone="neutral">Bookings</Badge>
        </div>

        <div className="mb-6">
          <h1 className="text-xl font-semibold tracking-tight">Schedule a Meeting</h1>
          <p className="mt-1 text-sm text-muted">Choose an event type below to pick a time that works for you.</p>
        </div>

        {dir.eventTypes.length === 0 ? (
          <Card className="p-8 text-center">
            <p className="text-sm text-muted">No active booking event types are currently published for {displayBrand}.</p>
          </Card>
        ) : (
          <div className="grid gap-3.5 sm:grid-cols-2">
            {dir.eventTypes.map((et) => {
              const preview = descriptionToPlainPreview(et.description);
              return (
                <Link
                  key={et.id}
                  to={`/${encodeURIComponent(et.slug)}`}
                  className="group block rounded-xl border border-border bg-surface p-5 shadow-card transition-colors hover:border-primary"
                >
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="text-sm font-semibold text-fg group-hover:text-primary-text">{et.title}</h2>
                    <ArrowRight className="h-4 w-4 shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-primary-text" />
                  </div>
                  {preview && <p className="mt-1.5 line-clamp-2 text-xs text-muted">{preview}</p>}
                  <div className="mt-3.5 flex flex-wrap gap-x-3.5 gap-y-1.5 text-xs text-muted">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5 text-faint" />
                      {et.durationMinutes} min
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <LocationIcon type={et.locationType} />
                      <span className="max-w-44 truncate">{et.locationValue || BOOKING_LOCATION_LABELS[et.locationType]}</span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <User className="h-3.5 w-3.5 text-faint" />
                      {et.hostName}
                    </span>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
