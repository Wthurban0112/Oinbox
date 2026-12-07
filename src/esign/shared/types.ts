// Shared types for the modular DocuSeal-style Contracts & E-Sign module.

export type SignatureFieldType = 'signature' | 'initials' | 'date' | 'text';

// Coordinates x, y, width, height are normalized fractions (0..1) relative to each page's
// top-left origin so browser canvas placement and pdf-lib stamping match accurately across all page sizes.
export interface SignatureField {
  id: string;
  type: SignatureFieldType;
  page: number; // 1-indexed page number
  x: number; // 0..1 from left
  y: number; // 0..1 from top
  width: number; // 0..1 fraction of page width
  height: number; // 0..1 fraction of page height
  label: string;
  required: boolean;
}

export interface AuditLogEntry {
  event: 'created' | 'sent' | 'viewed' | 'completed' | 'declined';
  timestampUtc: string;
  actorName: string;
  actorEmail: string;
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
  createdAt: number;
}

export type SignatureRequestStatus = 'pending' | 'viewed' | 'completed' | 'declined';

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
  signingPath: string; // /sign/:signing_token
  signingUrl: string;
  status: SignatureRequestStatus;
  signedFileKey: string | null;
  documentHashSha256: string | null;
  auditLog: AuditLogEntry[];
  viewedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  originalPdfUrl: string;
  signedPdfUrl: string | null;
}

export interface PublicSigningRequest {
  id: number;
  templateTitle: string;
  templateDescription: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  status: SignatureRequestStatus;
  fields: SignatureField[];
  documentHashSha256: string | null;
  auditLog: AuditLogEntry[];
  viewedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  pdfUrl: string;
  instanceName: string;
}

export interface FieldSubmissionValue {
  fieldId: string;
  mode?: 'drawn' | 'typed';
  value: string; // PNG data URL for drawn signature/initials, or plain text for typed/date/text
}
