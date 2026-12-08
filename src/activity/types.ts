// Shared types for OpenInbox's unified Activity Center & Proactive Follow-Up engine.

export type ActivityEventType =
  | 'ai.draft_created'
  | 'booking.created'
  | 'booking.cancelled'
  | 'document.viewed'
  | 'document.signed'
  | 'followup.nudged'
  | 'email.received';

export type ActivityFilter = 'all' | 'ai' | 'bookings' | 'signatures' | 'followups';

export interface ActivityLogItem {
  id: string;
  userId: string;
  mailboxId: string | null;
  mailboxAddress?: string | null;
  brandLabel?: string | null;
  brandColor?: string | null;
  eventType: ActivityEventType;
  title: string;
  description: string;
  actionUrl: string | null;
  isRead: boolean;
  createdAt: string; // ISO-8601 UTC timestamp
}

export interface ActivityFeedResponse {
  items: ActivityLogItem[];
  unreadCount: number;
}

export interface ActivityUnreadResponse {
  unreadCount: number;
  latest: ActivityLogItem[];
}

export interface RunFollowupsResult {
  unsignedDocumentsNudged: number;
  threadsDrafted: number;
  skippedDuplicates: number;
  aiModelUsed: string | null;
}

export const ACTIVITY_FILTER_EVENT_TYPES: Record<Exclude<ActivityFilter, 'all'>, ActivityEventType[]> = {
  ai: ['ai.draft_created'],
  bookings: ['booking.created', 'booking.cancelled'],
  signatures: ['document.viewed', 'document.signed'],
  followups: ['followup.nudged'],
};
