// Shared types for the modular DocuSeal-style Contracts & E-Sign module,
// including multi-party signing (Recipient / Party B + Countersigner / Party A)
// and post-signing custom packet delivery + Chain to Booking.

export type SignatureFieldType = 'signature' | 'initials' | 'date' | 'text';
export type SignerRole = 'recipient' | 'sender';
export type PostSignDeliveryMode = 'separate_attachment' | 'merge_into_pdf';

// Coordinates x, y, width, height are normalized fractions (0..1) relative to each page's
// top-left origin so browser canvas placement and pdf-lib stamping match accurately across all page sizes.
export interface SignatureField {
  id: string;
  type: SignatureFieldType;
  role?: SignerRole; // defaults to 'recipient' (external Party B); 'sender' = internal countersigner (Party A)
  page: number; // 1-indexed page number
  x: number; // 0..1 from left
  y: number; // 0..1 from top
  width: number; // 0..1 fraction of page width
  height: number; // 0..1 fraction of page height
  label: string;
  required: boolean;
}

export interface AuditLogEntry {
  event: 'created' | 'sent' | 'email_failed' | 'viewed' | 'signed' | 'countersign_requested' | 'completed' | 'declined';
  timestampUtc: string;
  actorName: string;
  actorEmail: string;
  actorRole?: SignerRole;
  ipAddress: string;
  userAgent: string;
  note?: string;
}

export interface SignatureTemplate {
  id: number;
  userId: number;
  mailboxId: number;
  mailboxAddress: string;
  title: string;
  description: string;
  fileKey: string;
  storageKind: 'r2' | 'r2_s3' | 'd1';
  fields: SignatureField[];
  pdfUrl: string;
  requestCount: number;
  postSignAttachmentName: string | null;
  postSignAttachmentContentType: string | null;
  postSignDeliveryMode: PostSignDeliveryMode;
  postSignBookingUrl: string | null;
  postSignMessage: string;
  hasPostSignAttachment: boolean;
  createdAt: number;
}

export type SignatureRequestStatus = 'pending' | 'viewed' | 'completed' | 'declined';
export type SignerStatus = 'waiting' | 'pending' | 'viewed' | 'signed' | 'declined';

export interface SignatureRequestSigner {
  id: number;
  role: SignerRole;
  signingOrder: number;
  signerName: string;
  signerEmail: string;
  signingToken?: string; // included only on authenticated host views, omitted for other signers on public views
  signingPath?: string;
  signingUrl?: string;
  status: SignerStatus;
  viewedAt: number | null;
  signedAt: number | null;
}

export interface SignatureRequest {
  id: number;
  templateId: number;
  templateTitle: string;
  userId: number;
  mailboxId: number;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  signingToken: string;
  signingPath: string; // /sign/:signing_token (primary recipient)
  signingUrl: string;
  status: SignatureRequestStatus;
  awaitingCountersign: boolean;
  signers: SignatureRequestSigner[];
  signedFileKey: string | null;
  documentHashSha256: string | null;
  auditLog: AuditLogEntry[];
  viewedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  originalPdfUrl: string;
  signedPdfUrl: string | null;
  hasPostSignAttachment: boolean;
  postSignAttachmentName: string | null;
  postSignDeliveryMode: PostSignDeliveryMode;
  postSignBookingUrl: string | null;
  bccEmails: string[];
}

export interface FieldSubmissionValue {
  fieldId: string;
  mode?: 'drawn' | 'typed';
  value: string; // PNG data URL for drawn signature/initials, or plain text for typed/date/text
}

export interface PublicSigningRequest {
  id: number;
  templateTitle: string;
  templateDescription: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  currentSigner: {
    role: SignerRole;
    signingOrder: number;
    signerName: string;
    signerEmail: string;
    status: SignerStatus;
  };
  signers: Array<{
    role: SignerRole;
    signingOrder: number;
    signerName: string;
    signerEmail: string;
    status: SignerStatus;
    signedAt: number | null;
  }>;
  status: SignatureRequestStatus;
  awaitingCountersign: boolean;
  fields: SignatureField[];
  priorFields: SignatureField[]; // fields belonging to earlier signer(s) that are already filled
  priorSubmissions: FieldSubmissionValue[]; // already-signed values from earlier signer(s) to preview on PDF
  documentHashSha256: string | null;
  auditLog: AuditLogEntry[];
  viewedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  pdfUrl: string;
  instanceName: string;
  brandName?: string | null;
  brandLogoUrl?: string | null;
  postSignBookingUrl: string | null;
  postSignMessage: string;
  postSignAttachmentName: string | null;
  postSignDeliveryMode: PostSignDeliveryMode;
}
