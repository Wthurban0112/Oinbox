// Shared types and constants for the modular OpenInbox Scheduling & Booking feature.

export type BookingLocationType = 'custom_link' | 'phone' | 'in_person';
export type BookingSenderMode = 'user' | 'company';
export const DEFAULT_COMPANY_SENDER_PREFIX = 'booking+invite';

/**
 * Formats the company display name used in the From header & .ics ORGANIZER CN
 * when sender_mode === 'company': uses custom brand_label if set, otherwise strips
 * everything from the first '.' onward from the domain and capitalizes the first letter.
 */
export function formatCompanyDisplayName(brandLabel: string | null | undefined, domain: string): string {
  const custom = (brandLabel ?? '').trim();
  if (custom) return custom;
  const cleanDomain = domain.trim().toLowerCase();
  const dotIdx = cleanDomain.indexOf('.');
  const stem = (dotIdx > 0 ? cleanDomain.slice(0, dotIdx) : cleanDomain).trim();
  if (!stem) return cleanDomain;
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}

export const BOOKING_LOCATION_LABELS: Record<BookingLocationType, string> = {
  custom_link: 'Video / Custom Link',
  phone: 'Phone Call',
  in_person: 'In-Person',
};

export const COMMON_TIMEZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Amsterdam',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
] as const;

export const BUFFER_MINUTE_OPTIONS = [0, 10, 15, 30] as const;

export interface AvailabilityInterval {
  startTime: string; // "HH:MM" (00:00 .. 23:45)
  endTime: string; // "HH:MM" (00:15 .. 24:00)
}

export interface AvailabilityDay {
  dayOfWeek: number; // 0 (Sun) .. 6 (Sat)
  startTime: string; // "HH:MM" (first interval start for backwards compatibility)
  endTime: string; // "HH:MM" (last interval end for backwards compatibility)
  isEnabled: boolean;
  intervals?: AvailabilityInterval[]; // split shifts/breaks on the same day
}

export interface UserAvailability {
  username: string;
  timezone: string;
  bufferMinutes: number;
  days: AvailabilityDay[];
  isConfigured?: boolean;
}

export interface BookingEventAttachment {
  id: string;
  file_name: string;
  r2_key: string;
  mime_type: string;
  size_bytes: number;
}

export const MAX_BOOKING_EVENT_ATTACHMENTS = 3;
export const MAX_BOOKING_EVENT_ATTACHMENTS_BYTES = 5 * 1024 * 1024; // 5 MB total per event type

export interface BookingEventType {
  id: number;
  userId: number;
  mailboxId: number;
  domainId: number;
  mailboxAddress: string;
  mailboxBrandLabel: string | null;
  bookingsSubdomainActive: boolean;
  hostName: string;
  username: string;
  slug: string;
  title: string;
  description: string;
  durationMinutes: number;
  locationType: BookingLocationType;
  locationValue: string;
  isActive: boolean;
  senderMode: BookingSenderMode;
  companySenderPrefix: string;
  attachments: BookingEventAttachment[];
  linkedSignatureTemplateId: string | null;
  linkedSignatureTemplateTitle: string | null;
  trackingScript: string | null;
  mailboxTrackingScript: string | null;
  upcomingCount: number;
  bookingPath: string; // /book/:username/:slug
  bookingUrl: string;
  createdAt: number;
}

export interface BookingDomainStatusInfo {
  domainId: number;
  domainName: string;
  expectedHostname: string;
  bookingsHostname: string | null;
  active: boolean;
}

export interface BookingRecord {
  id: number;
  eventTypeId: number | null;
  eventTypeTitle: string;
  eventTypeSlug: string;
  locationType: BookingLocationType;
  locationValue: string;
  durationMinutes: number;
  hostTimezone: string;
  guestName: string;
  guestEmail: string;
  guestNotes: string;
  guestTimezone: string;
  additionalGuests: string[];
  senderMode: BookingSenderMode;
  companySenderPrefix: string;
  startTimeUtc: number;
  endTimeUtc: number;
  startIso: string;
  endIso: string;
  status: 'confirmed' | 'cancelled';
  cancelToken: string;
  cancelPath: string; // /book/cancel/:cancel_token
  icsDownloadUrl: string;
  createdAt: number;
}

export interface AvailableSlot {
  startTimeUtc: number;
  endTimeUtc: number;
  startIso: string;
  endIso: string;
  date: string; // YYYY-MM-DD in host timezone
}

export interface PublicBookingEventInfo {
  id: number;
  username: string;
  slug: string;
  title: string;
  description: string;
  durationMinutes: number;
  locationType: BookingLocationType;
  locationValue: string;
  hostName: string;
  hostEmail: string;
  hostTimezone: string;
  enabledDays: number[];
  instanceName: string;
  brandName?: string | null;
  brandLogoUrl?: string | null;
  trackingScript?: string | null;
}

export interface PublicBookingDirectory {
  domainName: string;
  brandName: string;
  brandLogoUrl: string | null;
  instanceName: string;
  trackingScript?: string | null;
  eventTypes: Array<{
    id: number;
    username: string;
    slug: string;
    title: string;
    description: string;
    durationMinutes: number;
    locationType: BookingLocationType;
    locationValue: string;
    hostName: string;
    bookingPath: string;
  }>;
}

export interface BookingConfirmation {
  id: number;
  eventTypeTitle: string;
  hostName: string;
  hostEmail: string;
  guestName: string;
  guestEmail: string;
  guestTimezone: string;
  guestNotes: string;
  additionalGuests: string[];
  locationType: BookingLocationType;
  locationValue: string;
  startTimeUtc: number;
  endTimeUtc: number;
  startIso: string;
  endIso: string;
  status: 'confirmed' | 'cancelled';
  cancelToken: string;
  cancelUrl: string;
  icsDownloadUrl: string;
  emailSent: boolean;
  attachedFilesCount?: number;
  signatureRequest?: {
    id: number;
    templateTitle: string;
    signingPath: string;
    signingUrl: string;
  } | null;
}

export interface PublicCancelBookingInfo {
  id: number;
  eventTypeTitle: string;
  hostName: string;
  guestName: string;
  guestEmail: string;
  guestTimezone: string;
  locationType: BookingLocationType;
  locationValue: string;
  startTimeUtc: number;
  endTimeUtc: number;
  status: 'confirmed' | 'cancelled';
  instanceName: string;
  brandName?: string | null;
  brandLogoUrl?: string | null;
}
