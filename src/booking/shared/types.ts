// Shared types and constants for the modular OpenInbox Scheduling & Booking feature.

export type BookingLocationType = 'custom_link' | 'phone' | 'in_person';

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

export interface AvailabilityDay {
  dayOfWeek: number; // 0 (Sun) .. 6 (Sat)
  startTime: string; // "HH:MM"
  endTime: string; // "HH:MM"
  isEnabled: boolean;
}

export interface UserAvailability {
  username: string;
  timezone: string;
  days: AvailabilityDay[];
}

export interface BookingEventType {
  id: number;
  userId: number;
  mailboxId: number;
  mailboxAddress: string;
  hostName: string;
  username: string;
  slug: string;
  title: string;
  description: string;
  durationMinutes: number;
  locationType: BookingLocationType;
  locationValue: string;
  isActive: boolean;
  upcomingCount: number;
  bookingPath: string; // /book/:username/:slug
  bookingUrl: string;
  createdAt: number;
}

export interface BookingRecord {
  id: number;
  eventTypeId: number;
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
}
