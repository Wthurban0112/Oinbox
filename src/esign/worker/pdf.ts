// Pure-JS server-side PDF generator, multi-party coordinate-accurate field stamper,
// post-signing PDF merger, and SHA-256 Certificate of Completion builder using pdf-lib + Web Crypto.
import { Buffer } from 'node:buffer';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { sha256Hex } from '../../worker/lib/crypto';
import { resolveDefaultAppName } from '../../worker/db/settings';
import type { AuditLogEntry, FieldSubmissionValue, SignatureField, SignerRole } from '../shared/types';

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

export function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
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

export function drawWrapped(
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

export async function embedBrandLogo(
  doc: PDFDocument,
  bytes?: Uint8Array | null,
  mime?: 'image/png' | 'image/jpeg' | null,
) {
  if (!bytes || !bytes.byteLength) return null;
  try {
    return mime === 'image/jpeg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
  } catch {
    try {
      return mime === 'image/jpeg' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
    } catch {
      return null;
    }
  }
}

// Generates a clean 1-page Mutual NDA starter PDF with pre-placed normalized fields for BOTH
// Party B (Recipient) and Party A (Sender / Countersigner).
export async function generateStarterNdaPdf(input: {
  title?: string;
  senderName: string;
  senderEmail: string;
  governingLaw?: string;
  brandName?: string | null;
  brandLogoBytes?: Uint8Array | null;
  brandLogoMime?: 'image/png' | 'image/jpeg' | null;
}): Promise<{ bytes: Uint8Array; defaultFields: SignatureField[] }> {
  const doc = await PDFDocument.create();
  const title = input.title?.trim() || 'Mutual Non-Disclosure Agreement';
  const brandLabel = input.brandName?.trim() || '';
  const defaultBrand = resolveDefaultAppName();
  doc.setTitle(pdfSafeText(title));
  doc.setCreator(pdfSafeText(`${brandLabel || defaultBrand} Contracts & E-Sign`));
  doc.setProducer(pdfSafeText(`${brandLabel || defaultBrand} (pdf-lib)`));

  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const logoImg = await embedBrandLogo(doc, input.brandLogoBytes, input.brandLogoMime);

  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 52;
  const cw = pageWidth - margin * 2;
  const page = doc.addPage([pageWidth, pageHeight]);

  page.drawRectangle({ x: 0, y: pageHeight - 74, width: pageWidth, height: 74, color: rgb(0.08, 0.11, 0.18) });
  let headerTextX = margin;
  if (logoImg) {
    const boxH = 44;
    const maxBoxW = 112;
    const scale = Math.min((maxBoxW - 12) / logoImg.width, (boxH - 10) / logoImg.height);
    const drawW = logoImg.width * scale;
    const drawH = logoImg.height * scale;
    const boxW = Math.max(44, Math.min(maxBoxW, drawW + 12));
    const boxY = pageHeight - 59;
    page.drawRectangle({
      x: margin,
      y: boxY,
      width: boxW,
      height: boxH,
      color: rgb(1, 1, 1),
      borderColor: rgb(0.84, 0.87, 0.92),
      borderWidth: 0.6,
    });
    page.drawImage(logoImg, {
      x: margin + (boxW - drawW) / 2,
      y: boxY + (boxH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
    headerTextX = margin + boxW + 14;
  }

  const maxTitleChars = logoImg ? 42 : 56;
  page.drawText(pdfSafeText(title.toUpperCase()).slice(0, maxTitleChars), {
    x: headerTextX,
    y: pageHeight - 38,
    size: logoImg ? 13 : 14.5,
    font: fontBold,
    color: rgb(1, 1, 1),
  });
  const issuedByText = brandLabel
    ? `Issued by ${brandLabel} (${input.senderName} <${input.senderEmail}>)`
    : `Issued by ${input.senderName} <${input.senderEmail}>`;
  page.drawText(pdfSafeText(issuedByText).slice(0, logoImg ? 64 : 84), {
    x: headerTextX,
    y: pageHeight - 56,
    size: 8.8,
    font: fontRegular,
    color: rgb(0.76, 0.82, 0.92),
  });

  const law = input.governingLaw?.trim() || 'State of Delaware, USA';
  const esignPlatform = brandLabel || defaultBrand;
  let y = pageHeight - 98;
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
      `This Agreement remains in effect for two (2) years from execution and confidentiality obligations survive for two (2) years thereafter. Upon request, materials will be promptly returned or destroyed. This Agreement is governed by the laws of ${law}. Electronic signatures executed via ${esignPlatform} are legally binding.`,
    ],
  ];

  for (const [heading, body] of sections) {
    page.drawText(pdfSafeText(heading), { x: margin, y, size: 10, font: fontBold, color: rgb(0.08, 0.11, 0.18) });
    y -= 14;
    y = drawWrapped(page, body, { x: margin, y, maxWidth: cw, font: fontRegular, size: 9.2, lineHeight: 13 });
    y -= 10;
  }

  // Dual-party execution block at bottom of page 1
  const blockTop = 250;
  page.drawLine({ start: { x: margin, y: blockTop + 14 }, end: { x: pageWidth - margin, y: blockTop + 14 }, thickness: 0.75, color: rgb(0.82, 0.85, 0.9) });
  page.drawText('IN WITNESS WHEREOF, the Parties execute this Agreement electronically.', {
    x: margin,
    y: blockTop - 2,
    size: 9.2,
    font: fontBold,
    color: rgb(0.12, 0.14, 0.18),
  });

  // Left side: Party A (Sender / Countersigner)
  page.drawText('PARTY A (SENDING COMPANY)', { x: margin, y: blockTop - 26, size: 8, font: fontBold, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Authorized Signature:', { x: margin, y: blockTop - 40, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Representative Name / Title:', { x: margin, y: blockTop - 116, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Date:', { x: margin, y: blockTop - 160, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });

  // Right side: Party B (External Recipient)
  page.drawText('PARTY B (COUNTERPARTY / RECIPIENT)', { x: 318, y: blockTop - 26, size: 8, font: fontBold, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Signature:', { x: 318, y: blockTop - 40, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Full Name / Company:', { x: 318, y: blockTop - 116, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Initials:', { x: 318, y: blockTop - 160, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });
  page.drawText('Date:', { x: 430, y: blockTop - 160, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.54) });

  const defaultFields: SignatureField[] = [
    // Party B (Recipient) fields
    {
      id: 'sig-1',
      type: 'signature',
      role: 'recipient',
      page: 1,
      x: 318 / pageWidth,
      y: (pageHeight - (blockTop - 44)) / pageHeight,
      width: 240 / pageWidth,
      height: 54 / pageHeight,
      label: 'Recipient Signature',
      required: true,
    },
    {
      id: 'text-1',
      type: 'text',
      role: 'recipient',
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
      role: 'recipient',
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
      role: 'recipient',
      page: 1,
      x: 430 / pageWidth,
      y: (pageHeight - (blockTop - 164)) / pageHeight,
      width: 128 / pageWidth,
      height: 28 / pageHeight,
      label: 'Date Signed',
      required: true,
    },
    // Party A (Sender / Countersigner) fields — required only when a countersigner is included
    {
      id: 'sender-sig-1',
      type: 'signature',
      role: 'sender',
      page: 1,
      x: margin / pageWidth,
      y: (pageHeight - (blockTop - 44)) / pageHeight,
      width: 230 / pageWidth,
      height: 54 / pageHeight,
      label: 'Countersigner Signature',
      required: true,
    },
    {
      id: 'sender-text-1',
      type: 'text',
      role: 'sender',
      page: 1,
      x: margin / pageWidth,
      y: (pageHeight - (blockTop - 120)) / pageHeight,
      width: 230 / pageWidth,
      height: 26 / pageHeight,
      label: 'Representative Name / Title',
      required: true,
    },
    {
      id: 'sender-date-1',
      type: 'date',
      role: 'sender',
      page: 1,
      x: margin / pageWidth,
      y: (pageHeight - (blockTop - 164)) / pageHeight,
      width: 128 / pageWidth,
      height: 28 / pageHeight,
      label: 'Countersign Date',
      required: true,
    },
  ];

  const bytes = await doc.save();
  return { bytes, defaultFields };
}

export interface SealSignerSummary {
  role: SignerRole;
  signerName: string;
  signerEmail: string;
  signerIp: string;
  signerUserAgent: string;
  viewedAt: number | null;
  signedAt: number | null;
}

export interface SealPdfInput {
  documentId: string;
  title: string;
  senderName: string;
  senderEmail: string;
  signers: SealSignerSummary[];
  fields: SignatureField[];
  submissions: FieldSubmissionValue[];
  createdAt: number;
  completedAt: number;
  auditLog: AuditLogEntry[];
  mergeAttachmentPdfBytes?: Uint8Array | null;
  mergeAttachmentName?: string | null;
  separateAttachmentName?: string | null;
  brandName?: string | null;
  brandLogoBytes?: Uint8Array | null;
  brandLogoMime?: 'image/png' | 'image/jpeg' | null;
}

export async function sealPdfWithFieldsAndCertificate(
  originalPdfBytes: Uint8Array,
  input: SealPdfInput,
): Promise<{
  sealedBytes: Uint8Array;
  documentHashSha256: string;
  originalHashSha256: string;
  contentHashSha256: string;
  mergedPagesCount: number;
}> {
  const originalHashSha256 = await sha256Hex(originalPdfBytes);
  const doc = await PDFDocument.load(originalPdfBytes);
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const fontMono = await doc.embedFont(StandardFonts.Courier);

  const pages = doc.getPages();
  const subMap = new Map(input.submissions.map((s) => [s.fieldId, s]));

  // Stamp every placed field across all parties onto its exact page coordinates
  for (const field of input.fields) {
    const sub = subMap.get(field.id);
    if (!sub || !sub.value.trim()) continue;
    const pageIndex = Math.min(Math.max(field.page - 1, 0), pages.length - 1);
    const page = pages[pageIndex];
    const { width: pw, height: ph } = page.getSize();

    const fx = Math.max(0, Math.min(1, field.x)) * pw;
    const fw = Math.max(0.04, Math.min(1, field.width)) * pw;
    const fh = Math.max(0.02, Math.min(1, field.height)) * ph;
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
    } else if (field.type === 'text' && fh >= 38) {
      const text = pdfSafeText(sub.value.trim()).slice(0, 1200);
      const fontSize = 9.2;
      const lineHeight = 12.5;
      const maxLines = Math.max(1, Math.floor((fh - 8) / lineHeight));
      const lines = wrapText(text, fontRegular, fontSize, Math.max(20, fw - 10)).slice(0, maxLines);
      let ty = fy + fh - 13;
      for (const line of lines) {
        if (line) {
          page.drawText(line, {
            x: fx + 5,
            y: ty,
            size: fontSize,
            font: fontRegular,
            color: rgb(0.1, 0.12, 0.16),
          });
        }
        ty -= lineHeight;
      }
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

  // Fallback visible stamp if a template had zero placed fields
  if (input.fields.length === 0 && input.submissions.length > 0) {
    const lastPage = pages[pages.length - 1];
    const { width: pw } = lastPage.getSize();
    input.submissions.slice(0, 2).forEach(async () => undefined);
    for (let idx = 0; idx < Math.min(input.submissions.length, 2); idx++) {
      const sub = input.submissions[idx];
      const signer = input.signers[idx] ?? input.signers[0];
      const boxW = 225;
      const boxH = 64;
      const bx = idx === 0 ? pw - 52 - boxW : 52;
      const by = 44;
      lastPage.drawRectangle({ x: bx, y: by, width: boxW, height: boxH, color: rgb(0.975, 0.985, 1), borderColor: rgb(0.24, 0.38, 0.8), borderWidth: 1 });
      if (sub.value.startsWith('data:image/png;base64,')) {
        const pngImg = await doc.embedPng(decodePngDataUrl(sub.value));
        const scale = Math.min((boxW - 16) / pngImg.width, 32 / pngImg.height);
        lastPage.drawImage(pngImg, { x: bx + 8, y: by + 22, width: pngImg.width * scale, height: pngImg.height * scale });
      } else {
        lastPage.drawText(pdfSafeText(sub.value.trim() || signer?.signerName || 'Signed'), {
          x: bx + 10,
          y: by + 28,
          size: 16,
          font: fontItalic,
          color: rgb(0.07, 0.12, 0.26),
        });
      }
      if (signer) {
        lastPage.drawText(pdfSafeText(`${signer.signerName} (${new Date(signer.signedAt ?? input.completedAt).toISOString()})`), {
          x: bx + 8,
          y: by + 8,
          size: 6.2,
          font: fontRegular,
          color: rgb(0.35, 0.4, 0.48),
        });
      }
    }
  }

  // Merge post-signing custom PDF packet right after the signed agreement and BEFORE the Audit Certificate!
  let mergedPagesCount = 0;
  if (input.mergeAttachmentPdfBytes && input.mergeAttachmentPdfBytes.byteLength > 0) {
    const attachedPdf = await PDFDocument.load(input.mergeAttachmentPdfBytes);
    const copied = await doc.copyPages(attachedPdf, attachedPdf.getPageIndices());
    for (const p of copied) {
      doc.addPage(p);
      mergedPagesCount++;
    }
  }

  // Hash the finalized content (signed agreement + merged post-sign packet if any) right before appending certificate.
  const stampedContentBytes = await doc.save();
  const contentHashSha256 = await sha256Hex(stampedContentBytes);

  // Append formal "Certificate of Completion & Audit Trail" page
  const certPage = doc.addPage([612, 792]);
  const margin = 48;
  const cw = 612 - margin * 2;
  const createdIso = new Date(input.createdAt).toISOString();
  const completedIso = new Date(input.completedAt).toISOString();
  const certBrandName = input.brandName?.trim() || '';
  const certLogoImg = await embedBrandLogo(doc, input.brandLogoBytes, input.brandLogoMime);

  certPage.drawRectangle({ x: 0, y: 716, width: 612, height: 76, color: rgb(0.07, 0.11, 0.19) });
  if (certLogoImg) {
    const boxH = 48;
    const maxBoxW = 108;
    const scale = Math.min((maxBoxW - 12) / certLogoImg.width, (boxH - 10) / certLogoImg.height);
    const drawW = certLogoImg.width * scale;
    const drawH = certLogoImg.height * scale;
    const boxW = Math.max(48, Math.min(maxBoxW, drawW + 12));
    const boxX = 612 - margin - boxW;
    const boxY = 730;
    certPage.drawRectangle({
      x: boxX,
      y: boxY,
      width: boxW,
      height: boxH,
      color: rgb(1, 1, 1),
      borderColor: rgb(0.84, 0.87, 0.92),
      borderWidth: 0.6,
    });
    certPage.drawImage(certLogoImg, {
      x: boxX + (boxW - drawW) / 2,
      y: boxY + (boxH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
  }

  certPage.drawText('CERTIFICATE OF COMPLETION & AUDIT TRAIL', {
    x: margin,
    y: certBrandName ? 757 : 752,
    size: certLogoImg ? 12.2 : 13.5,
    font: fontBold,
    color: rgb(1, 1, 1),
  });
  if (certBrandName) {
    certPage.drawText(pdfSafeText(certBrandName).slice(0, 56), {
      x: margin,
      y: 742,
      size: 8.6,
      font: fontBold,
      color: rgb(0.86, 0.91, 0.98),
    });
  }
  certPage.drawText(pdfSafeText(`Document ID: ${input.documentId}  |  COMPLETED  |  ${completedIso}`), {
    x: margin,
    y: certBrandName ? 727 : 732,
    size: certLogoImg ? 7.4 : 8.2,
    font: fontMono,
    color: rgb(0.76, 0.84, 0.95),
  });

  let cy = 692;
  certPage.drawText('DOCUMENT DETAILS', { x: margin, y: cy, size: 8.8, font: fontBold, color: rgb(0.35, 0.4, 0.48) });
  cy -= 15;

  const docRows: Array<[string, string]> = [
    ['Document Title', input.title],
    ...(certBrandName ? [['Issuing Company', certBrandName] as [string, string]] : []),
    ['Sender Mailbox', `${input.senderName} <${input.senderEmail}>`],
    ['Created (UTC)', createdIso],
    ['Completed (UTC)', completedIso],
  ];
  if (mergedPagesCount > 0 && input.mergeAttachmentName) {
    docRows.push(['Merged Packet', `${input.mergeAttachmentName} (+${mergedPagesCount} page${mergedPagesCount === 1 ? '' : 's'} merged before certificate)`]);
  } else if (input.separateAttachmentName) {
    docRows.push(['Delivered Attachment', `${input.separateAttachmentName} (attached separately with completion email)`]);
  }
  for (const [label, value] of docRows) {
    certPage.drawText(pdfSafeText(`${label}:`), { x: margin, y: cy, size: 8.2, font: fontBold, color: rgb(0.2, 0.24, 0.3) });
    certPage.drawText(pdfSafeText(value), { x: margin + 122, y: cy, size: 8.2, font: fontRegular, color: rgb(0.12, 0.14, 0.18) });
    cy -= 14;
  }

  cy -= 6;
  certPage.drawText(`SIGNING PARTIES (${input.signers.length})`, { x: margin, y: cy, size: 8.8, font: fontBold, color: rgb(0.35, 0.4, 0.48) });
  cy -= 14;
  for (const s of input.signers) {
    const roleLabel = s.role === 'sender' ? 'Party A (Countersigner)' : 'Party B (Recipient)';
    const sViewed = s.viewedAt ? new Date(s.viewedAt).toISOString() : 'N/A';
    const sSigned = s.signedAt ? new Date(s.signedAt).toISOString() : completedIso;
    certPage.drawRectangle({ x: margin, y: cy - 34, width: cw, height: 42, color: rgb(0.975, 0.98, 0.995), borderColor: rgb(0.86, 0.89, 0.94), borderWidth: 0.6 });
    certPage.drawText(pdfSafeText(`${roleLabel}: ${s.signerName} <${s.signerEmail}>`), {
      x: margin + 8,
      y: cy - 4,
      size: 8.1,
      font: fontBold,
      color: rgb(0.12, 0.14, 0.18),
    });
    certPage.drawText(pdfSafeText(`Viewed: ${sViewed}   |   Signed: ${sSigned}   |   IP: ${s.signerIp || 'unknown'}`), {
      x: margin + 8,
      y: cy - 17,
      size: 7.2,
      font: fontMono,
      color: rgb(0.28, 0.32, 0.38),
    });
    certPage.drawText(pdfSafeText(`UA: ${(s.signerUserAgent || 'unknown').slice(0, 100)}`), {
      x: margin + 8,
      y: cy - 29,
      size: 6.8,
      font: fontRegular,
      color: rgb(0.42, 0.46, 0.52),
    });
    cy -= 48;
  }

  cy -= 4;
  certPage.drawRectangle({ x: margin, y: cy - 58, width: cw, height: 66, color: rgb(0.96, 0.97, 0.99), borderColor: rgb(0.82, 0.86, 0.92), borderWidth: 0.8 });
  certPage.drawText('CRYPTOGRAPHIC INTEGRITY (SHA-256)', { x: margin + 10, y: cy - 8, size: 8.2, font: fontBold, color: rgb(0.18, 0.26, 0.46) });
  certPage.drawText('Original PDF SHA-256:', { x: margin + 10, y: cy - 24, size: 7.6, font: fontBold, color: rgb(0.25, 0.28, 0.34) });
  certPage.drawText(originalHashSha256, { x: margin + 144, y: cy - 24, size: 7.1, font: fontMono, color: rgb(0.1, 0.12, 0.16) });
  certPage.drawText('Signed Content SHA-256:', { x: margin + 10, y: cy - 38, size: 7.6, font: fontBold, color: rgb(0.25, 0.28, 0.34) });
  certPage.drawText(contentHashSha256, { x: margin + 144, y: cy - 38, size: 7.1, font: fontMono, color: rgb(0.1, 0.12, 0.16) });
  certPage.drawText(
    pdfSafeText(
      certBrandName
        ? `Final sealed PDF SHA-256 is recorded by ${certBrandName} and delivered in all completion emails.`
        : `Final sealed PDF SHA-256 is recorded by ${resolveDefaultAppName()} and delivered in all completion emails.`,
    ),
    {
      x: margin + 10,
      y: cy - 52,
      size: 6.8,
      font: fontRegular,
      color: rgb(0.4, 0.45, 0.52),
    },
  );
  cy -= 78;

  certPage.drawText('CHRONOLOGICAL AUDIT TRAIL', { x: margin, y: cy, size: 8.8, font: fontBold, color: rgb(0.35, 0.4, 0.48) });
  cy -= 14;

  certPage.drawRectangle({ x: margin, y: cy - 4, width: cw, height: 16, color: rgb(0.93, 0.94, 0.97) });
  certPage.drawText('TIMESTAMP (UTC)', { x: margin + 6, y: cy, size: 7.2, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('EVENT', { x: margin + 124, y: cy, size: 7.2, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('ACTOR', { x: margin + 216, y: cy, size: 7.2, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('IP ADDRESS', { x: margin + 404, y: cy, size: 7.2, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  cy -= 16;

  for (const ev of input.auditLog.slice(0, 12)) {
    if (cy < 86) break;
    certPage.drawText(ev.timestampUtc.replace('T', ' ').slice(0, 19) + 'Z', { x: margin + 6, y: cy, size: 7.1, font: fontMono, color: rgb(0.2, 0.22, 0.26) });
    certPage.drawText(ev.event.toUpperCase().slice(0, 18), { x: margin + 124, y: cy, size: 7.1, font: fontBold, color: rgb(0.14, 0.22, 0.4) });
    certPage.drawText(pdfSafeText(`${ev.actorName} <${ev.actorEmail}>`).slice(0, 34), { x: margin + 216, y: cy, size: 7.1, font: fontRegular, color: rgb(0.15, 0.17, 0.22) });
    certPage.drawText(pdfSafeText(ev.ipAddress || '-').slice(0, 20), { x: margin + 404, y: cy, size: 7.1, font: fontMono, color: rgb(0.35, 0.38, 0.44) });
    cy -= 13.5;
  }

  certPage.drawLine({ start: { x: margin, y: 74 }, end: { x: 612 - margin, y: 74 }, thickness: 0.6, color: rgb(0.84, 0.87, 0.91) });
  drawWrapped(
    certPage,
    'Electronic Record & Signature Disclosure: Each party affirmatively adopted their electronic signature under applicable electronic signature laws (ESIGN Act / UETA / eIDAS). Any modification to this finalized PDF invalidates its recorded SHA-256 digest.',
    { x: margin, y: 63, maxWidth: cw, font: fontRegular, size: 7.1, lineHeight: 10.2, color: rgb(0.42, 0.46, 0.52) },
  );

  const sealedBytes = await doc.save();
  const documentHashSha256 = await sha256Hex(sealedBytes);
  return { sealedBytes, documentHashSha256, originalHashSha256, contentHashSha256, mergedPagesCount };
}
