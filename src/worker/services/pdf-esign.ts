// Phase 2: pdf-lib NDA template generator, signature stamping, and SHA-256 Certificate of Completion.
import { Buffer } from 'node:buffer';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { sha256Hex } from '../lib/crypto';

// Standard PDF WinAnsi fonts reject characters outside Windows-1252 (e.g. emojis, CJK, some symbols).
// Normalize common punctuation and strip unsupported codepoints so PDF generation never throws.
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

export interface NdaPdfInput {
  title?: string;
  senderName: string;
  senderEmail: string;
  senderCompany?: string;
  signerName: string;
  signerEmail: string;
  counterpartyCompany?: string;
  effectiveDate?: string;
  governingLaw?: string;
  termYears?: number;
  purpose?: string;
  customTerms?: string;
}

export async function generateNdaPdf(input: NdaPdfInput): Promise<{ bytes: Uint8Array; sha256: string }> {
  const doc = await PDFDocument.create();
  const title = input.title?.trim() || 'Mutual Non-Disclosure Agreement';
  doc.setTitle(pdfSafeText(title));
  doc.setCreator('OpenInbox E-Sign');
  doc.setProducer('OpenInbox (pdf-lib)');

  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const margin = 56;
  const pageWidth = 612;
  const pageHeight = 792;
  const contentWidth = pageWidth - margin * 2;

  const effectiveDate = input.effectiveDate?.trim() || new Date().toISOString().slice(0, 10);
  const partyA = input.senderCompany?.trim()
    ? `${input.senderCompany.trim()} (${input.senderName}, ${input.senderEmail})`
    : `${input.senderName} (${input.senderEmail})`;
  const partyB = input.counterpartyCompany?.trim()
    ? `${input.counterpartyCompany.trim()} (${input.signerName}, ${input.signerEmail})`
    : `${input.signerName} (${input.signerEmail})`;
  const governingLaw = input.governingLaw?.trim() || 'State of Delaware, USA';
  const termYears = Math.min(Math.max(Number(input.termYears) || 2, 1), 10);
  const purpose = input.purpose?.trim() || 'evaluating and engaging in a potential business, technical, or commercial relationship';

  // Page 1: Header & Core Terms
  const p1 = doc.addPage([pageWidth, pageHeight]);
  p1.drawRectangle({ x: 0, y: pageHeight - 76, width: pageWidth, height: 76, color: rgb(0.08, 0.1, 0.16) });
  p1.drawText(pdfSafeText(title.toUpperCase()), { x: margin, y: pageHeight - 44, size: 15, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText(pdfSafeText(`Effective Date: ${effectiveDate}`), { x: margin, y: pageHeight - 62, size: 9.5, font: fontRegular, color: rgb(0.78, 0.82, 0.9) });

  let y = pageHeight - 106;
  y = drawWrapped(
    p1,
    `This Mutual Non-Disclosure Agreement ("Agreement") is entered into as of ${effectiveDate} by and between:\n` +
      `Party A (Disclosing/Receiving Party): ${partyA}\n` +
      `Party B (Disclosing/Receiving Party): ${partyB}\n` +
      `(each a "Party" and collectively the "Parties").`,
    { x: margin, y, maxWidth: contentWidth, font: fontRegular, size: 10 },
  );
  y -= 10;

  const sections: Array<[string, string]> = [
    [
      '1. Purpose',
      `The Parties wish to exchange certain confidential and proprietary information solely for the purpose of ${purpose} ("Purpose").`,
    ],
    [
      '2. Definition of Confidential Information',
      '"Confidential Information" means any non-public technical, commercial, financial, customer, product, or business information disclosed by one Party ("Discloser") to the other Party ("Recipient") in written, electronic, visual, or oral form that is designated as confidential or that reasonably should be understood to be confidential given the nature of the information and circumstances of disclosure.',
    ],
    [
      '3. Obligations of Confidentiality',
      'Recipient agrees to: (a) hold Discloser\'s Confidential Information in strict confidence using at least the same degree of care it uses to protect its own confidential information, and never less than reasonable care; (b) use Confidential Information solely for the Purpose; and (c) not disclose Confidential Information to any third party except employees, contractors, or advisors with a strict need to know who are bound by comparable confidentiality obligations.',
    ],
    [
      '4. Exclusions',
      'Confidential Information does not include information that Recipient can demonstrate: (a) is or becomes publicly available without breach of this Agreement; (b) was lawfully known to Recipient prior to disclosure; (c) is independently developed without use of Discloser\'s Confidential Information; or (d) is rightfully received from a third party without confidentiality restrictions.',
    ],
    [
      '5. Compelled Disclosure & Return of Materials',
      'If Recipient is legally compelled to disclose Confidential Information, Recipient will provide prompt notice (where legally permitted) and disclose only the minimum required. Upon written request, Recipient will promptly return or destroy all Confidential Information.',
    ],
    [
      '6. Term & Survival',
      `This Agreement remains in effect for ${termYears} year(s) from the Effective Date unless earlier terminated upon 30 days' written notice. Confidentiality obligations with respect to disclosed Confidential Information survive for ${termYears} year(s) following termination or expiration.`,
    ],
    [
      '7. No License; Governing Law',
      `No license or intellectual property rights are granted except the limited right to use Confidential Information for the Purpose. This Agreement is governed by the laws of ${governingLaw}, without regard to conflict-of-law rules. Electronic signatures executed via OpenInbox are legally binding and carry full force and effect.`,
    ],
  ];

  if (input.customTerms?.trim()) {
    sections.push(['8. Additional Terms', input.customTerms.trim()]);
  }

  let currentPage = p1;
  for (const [heading, body] of sections) {
    if (y < 140) {
      currentPage = doc.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin;
    }
    currentPage.drawText(pdfSafeText(heading), { x: margin, y, size: 10.5, font: fontBold, color: rgb(0.08, 0.1, 0.16) });
    y -= 15;
    y = drawWrapped(currentPage, body, { x: margin, y, maxWidth: contentWidth, font: fontRegular, size: 9.5, lineHeight: 13.5 });
    y -= 8;
  }

  // Ensure the signature block sits cleanly on the final page with dedicated signing space.
  if (y < 210) {
    currentPage = doc.addPage([pageWidth, pageHeight]);
    y = pageHeight - margin;
  } else {
    y -= 10;
  }

  currentPage.drawLine({ start: { x: margin, y }, end: { x: pageWidth - margin, y }, thickness: 0.75, color: rgb(0.82, 0.85, 0.9) });
  y -= 22;
  currentPage.drawText('IN WITNESS WHEREOF, the Parties have executed this Agreement as of the Effective Date.', {
    x: margin,
    y,
    size: 9.5,
    font: fontBold,
    color: rgb(0.12, 0.14, 0.18),
  });
  y -= 26;

  // Two-column execution block (Party A pre-filled, Party B awaiting signature)
  const colWidth = (contentWidth - 28) / 2;
  const leftX = margin;
  const rightX = margin + colWidth + 28;

  // Party A (Sender)
  currentPage.drawText('PARTY A (SENDER)', { x: leftX, y, size: 8.5, font: fontBold, color: rgb(0.4, 0.45, 0.52) });
  currentPage.drawText('PARTY B (SIGNER)', { x: rightX, y, size: 8.5, font: fontBold, color: rgb(0.4, 0.45, 0.52) });

  const boxTop = y - 10;
  const boxHeight = 64;
  currentPage.drawRectangle({ x: leftX, y: boxTop - boxHeight, width: colWidth, height: boxHeight, borderColor: rgb(0.84, 0.87, 0.91), borderWidth: 0.8, color: rgb(0.98, 0.985, 0.995) });
  currentPage.drawRectangle({ x: rightX, y: boxTop - boxHeight, width: colWidth, height: boxHeight, borderColor: rgb(0.35, 0.45, 0.85), borderWidth: 1, color: rgb(0.97, 0.98, 1) });

  const fontItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  currentPage.drawText(pdfSafeText(input.senderName), { x: leftX + 10, y: boxTop - 36, size: 17, font: fontItalic, color: rgb(0.12, 0.16, 0.25) });
  currentPage.drawText(pdfSafeText(`Issued ${effectiveDate}`), { x: leftX + 10, y: boxTop - 54, size: 7.5, font: fontRegular, color: rgb(0.42, 0.46, 0.53) });

  currentPage.drawText('Awaiting electronic signature', { x: rightX + 10, y: boxTop - 36, size: 9, font: fontRegular, color: rgb(0.45, 0.5, 0.62) });

  const metaY = boxTop - boxHeight - 16;
  currentPage.drawText(pdfSafeText(`Name: ${input.senderName}`), { x: leftX, y: metaY, size: 8.5, font: fontRegular, color: rgb(0.2, 0.22, 0.27) });
  currentPage.drawText(pdfSafeText(`Email: ${input.senderEmail}`), { x: leftX, y: metaY - 13, size: 8.5, font: fontRegular, color: rgb(0.35, 0.39, 0.45) });

  currentPage.drawText(pdfSafeText(`Name: ${input.signerName}`), { x: rightX, y: metaY, size: 8.5, font: fontRegular, color: rgb(0.2, 0.22, 0.27) });
  currentPage.drawText(pdfSafeText(`Email: ${input.signerEmail}`), { x: rightX, y: metaY - 13, size: 8.5, font: fontRegular, color: rgb(0.35, 0.39, 0.45) });

  const bytes = await doc.save();
  const sha256 = await sha256Hex(bytes);
  return { bytes, sha256 };
}

export interface AuditEventSnapshot {
  eventType: string;
  actorName: string;
  actorEmail: string;
  ipAddress: string;
  userAgent: string;
  documentSha256: string;
  createdAt: number;
}

export interface SignAndCertifyInput {
  envelopeId: string;
  title: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  signatureType: 'drawn' | 'typed';
  signatureData: string; // data:image/png;base64,... for drawn, or typed name
  signedAt: number;
  signerIp: string;
  signerUserAgent: string;
  originalSha256: string;
  auditEvents: AuditEventSnapshot[];
}

function decodePngDataUrl(dataUrl: string): Uint8Array {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) throw new Error('Drawn signature must be a valid PNG data URL.');
  return new Uint8Array(Buffer.from(match[1], 'base64'));
}

export async function applySignatureAndAuditCertificate(
  originalPdfBytes: Uint8Array,
  input: SignAndCertifyInput,
): Promise<{ signedBytes: Uint8Array; signedSha256: string; certificateSha256: string }> {
  const doc = await PDFDocument.load(originalPdfBytes);
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const fontMono = await doc.embedFont(StandardFonts.Courier);

  const pages = doc.getPages();
  const targetPage = pages[pages.length - 1];
  const { width } = targetPage.getSize();
  const signedIso = new Date(input.signedAt).toISOString();

  // Stamp signature cleanly in the lower-right execution box area (works for both generated NDAs & uploaded PDFs).
  const stampW = Math.min(240, width - 96);
  const stampH = 74;
  const stampX = width - 56 - stampW;
  const stampY = 44;

  targetPage.drawRectangle({
    x: stampX,
    y: stampY,
    width: stampW,
    height: stampH,
    color: rgb(0.975, 0.985, 1),
    borderColor: rgb(0.22, 0.36, 0.78),
    borderWidth: 1,
  });

  targetPage.drawText('ELECTRONICALLY SIGNED', {
    x: stampX + 8,
    y: stampY + stampH - 12,
    size: 6.5,
    font: fontBold,
    color: rgb(0.22, 0.36, 0.78),
  });

  if (input.signatureType === 'drawn') {
    const pngBytes = decodePngDataUrl(input.signatureData);
    const pngImage = await doc.embedPng(pngBytes);
    const maxW = stampW - 16;
    const maxH = 34;
    const scale = Math.min(maxW / pngImage.width, maxH / pngImage.height, 1);
    const drawW = pngImage.width * scale;
    const drawH = pngImage.height * scale;
    targetPage.drawImage(pngImage, {
      x: stampX + 8,
      y: stampY + 24 + (maxH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
  } else {
    const displaySig = pdfSafeText((input.signatureData || input.signerName).trim()).slice(0, 40);
    targetPage.drawText(displaySig, {
      x: stampX + 10,
      y: stampY + 32,
      size: 18,
      font: fontItalic,
      color: rgb(0.08, 0.12, 0.24),
    });
  }

  targetPage.drawText(pdfSafeText(`${input.signerName} (${input.signerEmail})`), {
    x: stampX + 8,
    y: stampY + 14,
    size: 6.8,
    font: fontRegular,
    color: rgb(0.25, 0.28, 0.35),
  });
  targetPage.drawText(pdfSafeText(`${signedIso}  |  ${input.envelopeId}`), {
    x: stampX + 8,
    y: stampY + 5,
    size: 6.2,
    font: fontMono,
    color: rgb(0.4, 0.44, 0.5),
  });

  // Canonical audit record digest (deterministic SHA-256 over the full audit metadata + event log).
  const canonicalAuditPayload = JSON.stringify({
    envelopeId: input.envelopeId,
    title: input.title,
    originalSha256: input.originalSha256,
    sender: { name: input.senderName, email: input.senderEmail },
    signer: { name: input.signerName, email: input.signerEmail, ip: input.signerIp, userAgent: input.signerUserAgent },
    signatureType: input.signatureType,
    signedAt: signedIso,
    events: input.auditEvents.map((e) => ({
      type: e.eventType,
      actor: `${e.actorName} <${e.actorEmail}>`,
      ip: e.ipAddress,
      at: new Date(e.createdAt).toISOString(),
      sha256: e.documentSha256,
    })),
  });
  const certificateSha256 = await sha256Hex(canonicalAuditPayload);

  // Append Certificate of Completion & Audit Trail page
  const certPage = doc.addPage([612, 792]);
  const margin = 48;
  const cw = 612 - margin * 2;

  certPage.drawRectangle({ x: 0, y: 716, width: 612, height: 76, color: rgb(0.07, 0.11, 0.19) });
  certPage.drawText('CERTIFICATE OF COMPLETION & AUDIT TRAIL', {
    x: margin,
    y: 752,
    size: 13.5,
    font: fontBold,
    color: rgb(1, 1, 1),
  });
  certPage.drawText(pdfSafeText(`Envelope ID: ${input.envelopeId}   |   Status: COMPLETED   |   Completed: ${signedIso}`), {
    x: margin,
    y: 732,
    size: 8.5,
    font: fontMono,
    color: rgb(0.76, 0.84, 0.95),
  });

  let cy = 690;
  certPage.drawText('DOCUMENT & PARTIES', { x: margin, y: cy, size: 9, font: fontBold, color: rgb(0.35, 0.4, 0.48) });
  cy -= 16;
  const metaRows: Array<[string, string]> = [
    ['Document Title', input.title],
    ['Sender', `${input.senderName} <${input.senderEmail}>`],
    ['Signer', `${input.signerName} <${input.signerEmail}>`],
    ['Signature Method', input.signatureType === 'drawn' ? 'Electronic Drawn Signature (Canvas PNG)' : `Electronic Typed Signature ("${input.signatureData || input.signerName}")`],
    ['Signer IP Address', input.signerIp || 'unknown'],
    ['Signer User-Agent', (input.signerUserAgent || 'unknown').slice(0, 95)],
  ];
  for (const [label, value] of metaRows) {
    certPage.drawText(pdfSafeText(`${label}:`), { x: margin, y: cy, size: 8.5, font: fontBold, color: rgb(0.2, 0.24, 0.3) });
    certPage.drawText(pdfSafeText(value), { x: margin + 118, y: cy, size: 8.5, font: fontRegular, color: rgb(0.12, 0.14, 0.18) });
    cy -= 15;
  }

  cy -= 8;
  certPage.drawRectangle({ x: margin, y: cy - 66, width: cw, height: 74, color: rgb(0.96, 0.97, 0.99), borderColor: rgb(0.82, 0.86, 0.92), borderWidth: 0.8 });
  certPage.drawText('CRYPTOGRAPHIC INTEGRITY (SHA-256)', { x: margin + 12, y: cy - 8, size: 8.5, font: fontBold, color: rgb(0.18, 0.26, 0.46) });
  certPage.drawText('Original PDF SHA-256:', { x: margin + 12, y: cy - 26, size: 8, font: fontBold, color: rgb(0.25, 0.28, 0.34) });
  certPage.drawText(input.originalSha256, { x: margin + 128, y: cy - 26, size: 7.4, font: fontMono, color: rgb(0.1, 0.12, 0.16) });
  certPage.drawText('Audit Record SHA-256:', { x: margin + 12, y: cy - 42, size: 8, font: fontBold, color: rgb(0.25, 0.28, 0.34) });
  certPage.drawText(certificateSha256, { x: margin + 128, y: cy - 42, size: 7.4, font: fontMono, color: rgb(0.1, 0.12, 0.16) });
  certPage.drawText('Verify final sealed PDF hash with: sha256sum <signed-document.pdf> and compare against OpenInbox audit log.', {
    x: margin + 12,
    y: cy - 58,
    size: 7,
    font: fontRegular,
    color: rgb(0.4, 0.45, 0.52),
  });
  cy -= 88;

  certPage.drawText('CHRONOLOGICAL AUDIT LOG', { x: margin, y: cy, size: 9, font: fontBold, color: rgb(0.35, 0.4, 0.48) });
  cy -= 16;

  // Table header
  certPage.drawRectangle({ x: margin, y: cy - 4, width: cw, height: 18, color: rgb(0.93, 0.94, 0.97) });
  certPage.drawText('TIMESTAMP (UTC)', { x: margin + 6, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('EVENT', { x: margin + 126, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('ACTOR', { x: margin + 190, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  certPage.drawText('IP ADDRESS', { x: margin + 390, y: cy + 1, size: 7.5, font: fontBold, color: rgb(0.22, 0.25, 0.32) });
  cy -= 18;

  for (const ev of input.auditEvents.slice(0, 16)) {
    if (cy < 95) break;
    const ts = new Date(ev.createdAt).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
    certPage.drawText(ts, { x: margin + 6, y: cy, size: 7.4, font: fontMono, color: rgb(0.2, 0.22, 0.26) });
    certPage.drawText(ev.eventType.toUpperCase(), { x: margin + 126, y: cy, size: 7.4, font: fontBold, color: rgb(0.14, 0.22, 0.4) });
    certPage.drawText(pdfSafeText(`${ev.actorName} <${ev.actorEmail}>`).slice(0, 36), { x: margin + 190, y: cy, size: 7.4, font: fontRegular, color: rgb(0.15, 0.17, 0.22) });
    certPage.drawText(pdfSafeText(ev.ipAddress || '-').slice(0, 22), { x: margin + 390, y: cy, size: 7.4, font: fontMono, color: rgb(0.35, 0.38, 0.44) });
    cy -= 15;
  }

  // Legal disclosure footer
  certPage.drawLine({ start: { x: margin, y: 78 }, end: { x: 612 - margin, y: 78 }, thickness: 0.6, color: rgb(0.84, 0.87, 0.91) });
  drawWrapped(
    certPage,
    'Electronic Record & Signature Disclosure: The signer affirmatively consented to conduct this transaction electronically under applicable electronic signature laws (ESIGN Act / UETA / eIDAS). Any modification to this PDF invalidates its recorded SHA-256 digest.',
    { x: margin, y: 66, maxWidth: cw, font: fontRegular, size: 7.2, lineHeight: 10.5, color: rgb(0.42, 0.46, 0.52) },
  );

  const signedBytes = await doc.save();
  const signedSha256 = await sha256Hex(signedBytes);
  return { signedBytes, signedSha256, certificateSha256 };
}
