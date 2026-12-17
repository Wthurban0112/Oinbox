export interface CrmContact {
  id: string | null;
  userId: string;
  email: string;
  fullName: string;
  company: string;
  phone: string;
  tags: string[];
  privateNotes: string;
  updatedAt: string | null;
}

export interface CrmContactSummary {
  id: string;
  email: string;
  fullName: string;
  full_name: string;
  company: string;
  phone: string;
  tags: string[];
  updatedAt: string;
}

export interface CrmThreadItem {
  id: number;
  mailboxId: number;
  subject: string;
  snippet: string;
  folder: string;
  unreadCount: number;
  lastMessageAt: number;
}

export interface CrmBookingItem {
  id: number;
  eventTitle: string;
  startTimeUtc: number;
  endTimeUtc: number;
  status: 'confirmed' | 'cancelled';
  guestTimezone: string;
}

export interface CrmDocumentItem {
  id: number;
  templateTitle: string;
  status: string;
  createdAt: number;
  completedAt: number | null;
}

export interface CrmSentInviteItem {
  id: string;
  mailboxId: number;
  recipientEmail: string;
  recipientName: string;
  inviteType: 'booking_link' | 'direct_invite';
  eventTitle: string;
  eventTypeId: number | null;
  bookingId: number | null;
  senderMode: 'user' | 'company';
  meetingStartUtc: string | null;
  meetingEndUtc: string | null;
  locationValue: string;
  sentCount: number;
  lastSentAt: string;
}

export interface CrmContactProfile {
  contact: CrmContact;
  history: {
    threadCount: number;
    threads: CrmThreadItem[];
    bookings: CrmBookingItem[];
    documents: CrmDocumentItem[];
    sentInvites: CrmSentInviteItem[];
  };
}
