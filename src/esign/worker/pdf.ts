// Pure-JS server-side PDF generator, coordinate-accurate field stamper, and SHA-256
// Certificate of Completion builder using pdf-lib + Web Crypto (Cloudflare Workers compatible).
import { Buffer } from 'node:buffer';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { sha256Hex } from '../../worker/lib/crypto';
import type { AuditLogEntry, FieldSubmissionValue, SignatureField } from '../shared/types';

// Standard WinAnsi fonts reject codepoints outside Windows-1252; normalize safely.
export function pdfSafeText(raw: string): string {
  return raw
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF\n]/g, '');
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const safe = pdfSafeText(text);
  const out: string[] = [];
  for (const para of safe.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      out.push('');
      continue;
    }
    let line = words[0];
    for (let i = 1; i < words.length; i++) {
      const candidate = `${line} ${words[i]}`;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
      } else {
        out.push(line);
        line = words[i];
      }
    }
    out.push(line);
  }
  return out;
}

function drawWrapped(
  page: PDFPage,
  text: string,
  opts: { x: number; y: number; maxWidth: number; font: PDFFont; size: number; lineHeight?: number; color?: ReturnType<typeof rgb> },
): number {
  const lines = wrapText(text, opts.font, opts.size, opts.maxWidth);
  const lh = opts.lineHeight ?? opts.size * 1.45;
  let y = opts.y;
  for (const line of lines) {
    if (line) {
      page.drawText(line, { x: opts.x, y, size: opts.size, font: opts.font, color: opts.color ?? rgb(0.12, 0.14, 0.18) });
    }
    y -= lh;
  }
  return y;
}

function decodePngDataUrl(dataUrl: string): Uint8Array {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) throw new Error('Drawn signature or initials must be a valid PNG data URL.');
  return new Uint8Array(Buffer.from(match[1], 'base64'));
}

// Generates a clean 1-page Mutual NDA starter PDF with pre-placed normalized Signature, Initials,
// Date, and Full Name / Title fields so users and AI tools can start immediately.
export async function generateStarterNdaPdf(input: {
  title?: string;
  senderName: string;
  senderEmail: string;
  governingLaw?: string;
}): Promise<{ bytes: Uint8Array; defaultFields: SignatureField[] }> {
  const doc = await PDFDocument.create();
  const title = input.title?.trim() || 'Mutual Non-Disclosure Agreement';
  doc.setTitle(pdfSafeText(title));
  doc.setCreator('OpenInbox Contracts & E-Sign');
  doc.setProducer('OpenInbox (pdf-lib)');

  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);

  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 52;
  const cw = pageWidth - margin * 2;
  const page = doc.addPage([pageWidth, pageHeight]);

  page.drawRectangle({ x: 0, y: pageHeight - 70, width: pageWidth, height: 70, color: rgb(0.08, 0.11, 0.18) });
  page.drawText(pdfSafeText(title.toUpperCase()), { x: margin, y: pageHeight - 40, size: 14.5, font: fontBold, color: rgb(1, 1, 1) });
  page.drawText(pdfSafeText(`Issued by ${input.senderName} <${input.senderEmail}>`), {
    x: margin,
    y: pageHeight - 57,
    size: 9,
    font: fontRegular,
    color: rgb(0.76, 0.82, 0.92),
  });

  const law = input.governingLaw?.trim() || 'State of Delaware, USA';
  let y = pageHeight - 96;
  const sections: Array<[string, string]> = [
    [
      '1. Purpose & Confidential Information',
      'This Mutual Non-Disclosure Agreement ("Agreement") governs the disclosure of non-public business, technical, commercial, customer, and financial information ("Confidential Information") shared between the Parties solely to evaluate and pursue a potential commercial or technical relationship ("Purpose").',
    ],
    [
      '2. Obligations of Confidentiality',
      'Each receiving Party agrees to protect Confidential Information with at least reasonable care, use it strictly for the Purpose, and limit disclosure to personnel and advisors with a need to know who are bound by comparable confidentiality obligations.',
    ],
    [
      '3. Exclusions & Compelled Disclosure',
      'Confidential Information excludes information that is or becomes publicly available without breach, was lawfully known prior to receipt, is independently developed, or is rightfully obtained from a third party. If compelled by law, the receiving Party will provide prompt notice where permitted.',
    ],
    [
      '4. Term, Return & Governing Law',
      `This Agreement remains in effect for two (2) years from execution and confidentiality obligations survive for two (2) years thereafter. Upon request, materials will be promptly returned or destroyed. This Agreement is governed by the laws of ${law}. Electronic signatures executed via OpenInbox are legally binding.`,
    ],
  ];

  for (const [heading, body] of sections) {
    page.drawText(pdfSafeText(heading), { x: margin, y, size: 10, font: fontBold, color: rgb(0.08, 0.11, 0.18) });
    y -= 14;
    y = drawWrapped(page, body, { x: margin, y, maxWidth: cw, font: fontRegular, size: 9.2, lineHeight: 13 });
    y -= 10;
  }

  // Execution block near bottom of page 1 matching normalized field coordinates below
  const blockTop = 250;
  page.drawLine({ start: { x: margin, y: blockTop + 14 }, end: { x: pageWidth - margin, y: blockTop + 14 }, thickness: 0.75, color: rgb(0.82, 0.85, 0.9) });
  page.drawText('IN WITNESS WHEREOF, the Parties execute this Agreement electronically.', {
    x: margin,
    y: blockTop - 2,
    size: 9.2,
    font: fontBold,
    color: rgb(0.12, 0.14, 0.18),
  });

  // Left side: Sender pre-signed
  page.drawText('DISCLOSING PARTY (SENDER)', { x: margin, y: blockTop - 26, size: 8, font: fontBold, color: rgb(0.42, 0.46, 0.54) });
  page.drawRectangle({ x: margin, y: blockTop - 94, width: 228, height: 58, borderColor: rgb(0.84, 0.87, 0.91), borderWidth: 0.8, color: rgb(0.98, 0.985, 0.995) });
  page.drawText(pdfSafeText(input.senderName), { x: margin + 10, y: blockTop - 68, size: 17, font: fontItalic, color: rgb(0.12, 0.16, 0.25) });
  page.drawText(pdfSafeText(input.senderEmail), { x: margin + 10, y: blockTop - 86, size: 8, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });

  // Right side: Recipient fields (exact coordinates correspond to defaultFields below)
  page.drawText('COUNTERPARTY (RECIPIENT)', { x: 318, y: blockTop - 26, size: 8, font: fontBold, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Signature:', { x: 318, y: blockTop - 40, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Full Name / Company:', { x: 318, y: blockTop - 116, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Initials:', { x: 318, y: blockTop - 160, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Date:', { x: 430, y: blockTop - 160, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });

  // Normalized coordinates (top-left origin): y_top = (pageHeight - pdfY_top) / pageHeight
  const defaultFields: SignatureField[] = [
    {
      id: 'sig-1',
      type: 'signature',
      page: 1,
      x: 318 / pageWidth,
      y: (pageHeight - (blockTop - 44)) / pageHeight,
      width: 240 / pageWidth,
      height: 54 / pageHeight,
      label: 'Signature',
      required: true,
    },
    {
      id: 'text-1',
      type: 'text',
      page: 1,
      x: 318 / pageWidth,
      y: (pageHeight - (blockTop - 120)) / pageHeight,
      width: 240 / pageWidth,
      height: 26 / pageHeight,
      label: 'Full Name / Company',
      required: true,
    },
    {
      id: 'init-1',
      type: 'initials',
      page: 1,
      x: 318 / pageWidth,
      y: (pageHeight - (blockTop - 164)) / pageHeight,
      width: 96 / pageWidth,
      height: 28 / pageHeight,
      label: 'Initials',
      required: false,
    },
    {
      id: 'date-1',
      type: 'date',
      page: 1,
      x: 430 / pageWidth,
      y: (pageHeight - (blockTop - 164)) / pageHeight,
      width: 128 / pageWidth,
      height: 28 / pageHeight,
      label: 'Date Signed',
      required: true,
    },
  ];

  const bytes = await doc.save();
  return { bytes, defaultFields };
}

export interface SealPdfInput {
  documentId: string;
  title: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  fields: SignatureField[];
  submissions: FieldSubmissionValue[];
  createdAt: number;
  viewedAt: number | null;
  completedAt: number;
  signerIp: string;
  signerUserAgent: string;
  auditLog: AuditLogEntry[];
}

export async function sealPdfWithFieldsAndCertificate(
  originalPdfBytes: Uint8Array,
  input: SealPdfInput,
): Promise<{
  sealedBytes: Uint8Array;
  documentHashSha256: string;
  originalHashSha256: string;
  contentHashSha256: string;
}> {
  const originalHashSha256 = await sha256Hex(originalPdfBytes);
  const doc = await PDFDocument.load(originalPdfBytes);
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const fontMono = await doc.embedFont(StandardFonts.Courier);

  const pages = doc.getPages();
  const subMap = new Map(input.submissions.map((s) => [s.fieldId, s]));

  // Stamp every placed field onto its exact page coordinates
  for (const field of input.fields) {
    const sub = subMap.get(field.id);
    if (!sub || !sub.value.trim()) continue;
    const pageIndex = Math.min(Math.max(field.page - 1, 0), pages.length - 1);
    const page = pages[pageIndex];
    const { width: pw, height: ph } = page.getSize();

    const fx = Math.max(0, Math.min(1, field.x)) * pw;
    const fw = Math.max(0.04, Math.min(1, field.width)) * pw;
    const fh = Math.max(0.02, Math.min(1, field.height)) * ph;
    // Convert top-left normalized Y to pdf-lib bottom-left Y
    const fy = ph - (Math.max(0, Math.min(1, field.y)) * ph + fh);

    if ((field.type === 'signature' || field.type === 'initials') && sub.value.startsWith('data:image/png;base64,')) {
      const pngBytes = decodePngDataUrl(sub.value);
      const pngImg = await doc.embedPng(pngBytes);
      const pad = 2;
      const maxW = Math.max(10, fw - pad * 2);
      const maxH = Math.max(10, fh - pad * 2);
      const scale = Math.min(maxW / pngImg.width, maxH / pngImg.height);
      const drawW = pngImg.width * scale;
      const drawH = pngImg.height * scale;
      page.drawImage(pngImg, {
        x: fx + (fw - drawW) / 2,
        y: fy + (fh - drawH) / 2,
        width: drawW,
        height: drawH,
      });
    } else if (field.type === 'signature' || field.type === 'initials') {
      const text = pdfSafeText(sub.value.trim()).slice(0, 60);
      const fontSize = Math.max(11, Math.min(22, fh * 0.55));
      page.drawText(text, {
        x: fx + 4,
        y: fy + (fh - fontSize) / 2 + 2,
        size: fontSize,
        font: fontItalic,
        color: rgb(0.07, 0.12, 0.26),
      });
    } else {
      const text = pdfSafeText(sub.value.trim()).slice(0, 200);
      const fontSize = Math.max(8.5, Math.min(12, fh * 0.48));
      page.drawText(text, {
        x: fx + 4,
        y: fy + (fh - fontSize) / 2 + 2,
        size: fontSize,
        font: fontRegular,
        color: rgb(0.1, 0.12, 0.16),
      });
    }
  }

  // Fallback stamp if the template had zero placed fields, ensuring the signature is always visibly applied.
  if (input.fields.length === 0 && input.submissions.length > 0) {
    const lastPage = pages[pages.length - 1];
    const { width: pw } = lastPage.getSize();
    const firstSub = input.submissions[0];
    const boxW = 230;
    const boxH = 66;
    const bx = pw - 52 - boxW;
    const by = 44;
    lastPage.drawRectangle({ x: bx, y: by, width: boxW, height: boxH, color: rgb(0.975, 0.985, 1), borderColor: rgb(0.24, 0.38, 0.8), borderWidth: 1 });
    if (firstSub.value.startsWith('data:image/png;base64,')) {
      const pngImg = await doc.embedPng(decodePngDataUrl(firstSub.value));
      const scale = Math.min((boxW - 16) / pngImg.width, 34 / pngImg.height);
      lastPage.drawImage(pngImg, { x: bx + 8, y: by + 22, width: pngImg.width * scale, height: pngImg.height * scale });
    } else {
      lastPage.drawText(pdfSafeText(firstSub.value.trim() || input.signerName), {
        x: bx + 10,
        y: by + 30,
        size: 17,
        font: fontItalic,
        color: rgb(0.07, 0.12, 0.26),
      });
    }
    lastPage.drawText(pdfSafeText(`Signed by ${input.signerName} (${new Date(input.completedAt).toISOString()})`), {
      x: bx + 8,
      y: by + 8,
      size: 6.5,
      font: fontRegular,
      color: rgb(0.35, 0.4, 0.48),
    });
  }

  // Hash the stamped document content right before appending the Certificate of Completion page.
  const stampedContentBytes = await doc.save();
  const contentHashSha256 = await sha256Hex(stampedContentBytes);

  // Append formal "Certificate of Completion & Audit Trail" page
  const certPage = doc.addPage([612, 792]);
  const margin = 48;
  const cw = 612 - margin * 2;
  const createdIso = new Date(input.createdAt).toISOString();
  const viewedIso = input.viewedAt ? new Date(input.viewedAt).toISOString() : 'N/A';
  const completedIso = new Date(input.completedAt).toISOString();

  certPage.drawRectangle({ x: 0, y: 716, width: 612, height: 76, color: rgb(0.07, 0.11, 0.19) });
  certPage.drawText('CERTIFICATE OF COMPLETION & AUDIT TRAIL', {
    x: margin,
    y: 752,
    size: 13.5,
    font: fontBold,
    color: rgb(1, 1, 1),
  });
  certPage.drawText(pdfSafeText(`Document ID: ${input.documentId}   |   Status: COMPLETED   |   Signed: ${completedIso}`), {
    x: margin,
    y: 732,
    size: 8.2,
    font: fontMono,
    color: rgb(0.76, 0.84, 0.95),
  });

  let cy = 690;
  certPage.drawText('DOCUMENT & SIGNER DETAILS', { x: margin, y: cy, size: 9, font: fontBold, color: rgb(0.35, 0.4, 0.48) });
  cy -= 16;

  const details: Array<[string, string]> = [
    ['Document ID', input.documentId],
    ['Document Title', input.title],
    ['Sender Mailbox', `${input.senderName} <${input.senderEmail}>`],
    ['Signer', `${input.signerName} <${input.signerEmail}>`],
    ['Created (UTC)', createdIso],
    ['Viewed (UTC)', viewedIso],
    ['Signed (UTC)', completedIso],
    ['Signer IP Address', input.signerIp || 'unknown'],
    ['Browser User-Agent', (input.signerUserAgent || 'unknown').slice(0, 96)],
  ];
  for (const [label, value] of details) {
    certPage.drawText(pdfSafeText(`${label}:`), { x: margin, y: cy, size: 8.4, font: fontBold, color: rgb(0.2, 0.24, 0.3) });
    certPage.drawText(pdfSafeText(value), { x: margin + 122, y: cy, size: 8.4, font: fontRegular, color: rgb(0.12, 0.14, 0.18) });
    cy -= 15;
  }

  cy -= 8;
  certPage.drawRectangle({ x: margin, y: cy - 66, width: cw, height: 74, color: rgb(0.96, 0.97, 0.99), borderColor: rgb(0.82, 0.86, 0.92), borderWidth: 0.8 });
  certPage.drawText('CRYPTOGRAPHIC INTEGRITY (SHA-256)', { x: margin + 12, y: cy - 8, size: 8.5, font: fontBold, color: rgb(0.18, 0.26, 0.46) });
  certPage.drawText('Original PDF SHA-256:', { x: margin + 12, y: cy - 26, size: 7.8, font: fontBold, color: rgb(0.25, 0.28, 0.34) });
  certPage.drawText(originalHashSha256, { x: margin + 148, y: cy - 26, size: 7.2, font: fontMono, color: rgb(0.1, 0.12, 0.16) });
  certPage.drawText('Signed Content SHA-256:', { x: margin + 12, y: cy - 42, size: 7.8, font: fontBold, color: rgb(0.25, 0.28, 0.34) });
  certPage.drawText(contentHashSha256, { x: margin + 148, y: cy - 42, size: 7.2, font: fontMono, color: rgb(0.1, 0.12, 0.16) });
  certPage.drawText('Final sealed PDF SHA-256 is recorded in OpenInbox D1 and included in both parties\' completion emails.', {
    x: margin + 12,
    y: cy - 58,
    size: 7,
    font: fontRegular,
    color: rgb(0.4, 0.45, 0.52),
  });
  cy -= 88;

  certPage.drawText('CHRONOLOGICAL AUDIT TRAIL', { x: margin, y: cy, size: 9, font: fontBold, color: rgb(0.35, 0.4, 0.48) });
  cy -= 16;

  certPage.drawRectangle({ x: margin, y: cy - 4, width: cw, height: 18, color: rgb(0.93, 0.94, 0.97) });
  certPage.drawText('TIMESTAMP (UTC)', { x: margin + 6, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('EVENT', { x: margin + 128, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('ACTOR', { x: margin + 196, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('IP ADDRESS', { x: margin + 394, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  cy -= 18;

  for (const ev of input.auditLog.slice(0, 14)) {
    if (cy < 92) break;
    certPage.drawText(ev.timestampUtc.replace('T', ' ').slice(0, 19) + 'Z', { x: margin + 6, y: cy, size: 7.3, font: fontMono, color: rgb(0.2, 0.22, 0.26) });
    certPage.drawText(ev.event.toUpperCase(), { x: margin + 128, y: cy, size: 7.3, font: fontBold, color: rgb(0.14, 0.22, 0.4) });
    certPage.drawText(pdfSafeText(`${ev.actorName} <${ev.actorEmail}>`).slice(0, 35), { x: margin + 196, y: cy, size: 7.3, font: fontRegular, color: rgb(0.15, 0.17, 0.22) });
    certPage.drawText(pdfSafeText(ev.ipAddress || '-').slice(0, 22), { x: margin + 394, y: cy, size: 7.3, font: fontMono, color: rgb(0.35, 0.38, 0.44) });
    cy -= 15;
  }

  certPage.drawLine({ start: { x: margin, y: 76 }, end: { x: 612 - margin, y: 76 }, thickness: 0.6, color: rgb(0.84, 0.87, 0.91) });
  drawWrapped(
    certPage,
    'Electronic Record & Signature Disclosure: The signer affirmatively adopted their electronic signature under applicable electronic signature laws (ESIGN Act / UETA / eIDAS). Any modification to this finalized PDF invalidates its recorded SHA-256 digest.',
    { x: margin, y: 64, maxWidth: cw, font: fontRegular, size: 7.2, lineHeight: 10.5, color: rgb(0.42, 0.46, 0.52) },
  );

  const sealedBytes = await doc.save();
  const documentHashSha256 = await sha256Hex(sealedBytes);
  return { sealedBytes, documentHashSha256, originalHashSha256, contentHashSha256 };
}
