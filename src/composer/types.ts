// Shared types for the Composer Quick-Insert (slash command & toolbar) feature.

export type QuickInsertStarterKind = 'starter_nda' | 'starter_poa';

export interface QuickInsertBookingLink {
  id: number;
  mailboxId: number;
  title: string;
  slug: string;
  durationMinutes: number;
  bookingUrl: string;
  senderMode: 'user' | 'company';
  locationValue: string;
}

export interface QuickInsertSignatureTemplate {
  /** Saved signature_templates.id, or null when representing a built-in starter not yet seeded for this mailbox. */
  id: number | null;
  starterKind: QuickInsertStarterKind | null;
  mailboxId: number;
  title: string;
  description: string;
  fieldCount: number;
}

export interface QuickInsertKnowledgeSnippet {
  id: string;
  mailboxId: string;
  title: string;
  keywords: string;
  content: string;
}

export interface ComposerQuickInsertCatalog {
  mailboxId: number;
  bookingLinks: QuickInsertBookingLink[];
  signatureTemplates: QuickInsertSignatureTemplate[];
  knowledgeSnippets: QuickInsertKnowledgeSnippet[];
}

export interface QuickInsertBookingLogResponse {
  ok: true;
  bookingUrl: string;
  eventTitle: string;
  loggedRecipients: number;
}

export interface QuickInsertSignatureLinkResponse {
  requestId: number;
  templateId: number;
  templateTitle: string;
  signerName: string;
  signerEmail: string;
  signingUrl: string;
  signingPath: string;
}
