// Built-in 2-page Limited Business Power of Attorney (POA) PDF generator using pdf-lib.
// Produces a clean, branded PDF and returns pre-mapped normalized SignatureField coordinates
// matching every printed form box so templates can be sent immediately without manual placement.
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { resolveDefaultAppName } from '../../worker/db/settings';
import type { SignatureField, SignatureFieldType, SignerRole } from '../shared/types';
import { drawWrapped, embedBrandLogo, pdfSafeText } from './pdf';

export const DEFAULT_POA_TITLE = 'Power of Attorney (POA)';
export const DEFAULT_POA_DESCRIPTION =
  'Limited Business Power of Attorney authorizing an Agent / Attorney-in-Fact to act for specified business transactions, filings, or vendor/banking authorizations.';

export interface StarterPoaInput {
  title?: string;
  senderName: string;
  senderEmail: string;
  governingLaw?: string;
  brandName?: string | null;
  brandLogoBytes?: Uint8Array | null;
  brandLogoMime?: 'image/png' | 'image/jpeg' | null;
}

export async function generateStarterPoaPdf(
  input: StarterPoaInput,
): Promise<{ bytes: Uint8Array; defaultFields: SignatureField[] }> {
  const doc = await PDFDocument.create();
  const title = input.title?.trim() || 'Limited Business Power of Attorney';
  const brandLabel = input.brandName?.trim() || '';
  const defaultBrand = resolveDefaultAppName();
  const law = input.governingLaw?.trim() || 'State of Delaware, USA';
  const esignPlatform = brandLabel || defaultBrand;

  doc.setTitle(pdfSafeText(title));
  doc.setCreator(pdfSafeText(`${esignPlatform} Contracts & E-Sign`));
  doc.setProducer(pdfSafeText(`${esignPlatform} (pdf-lib)`));

  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const logoImg = await embedBrandLogo(doc, input.brandLogoBytes, input.brandLogoMime);

  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 52;
  const cw = pageWidth - margin * 2;

  const inkDark = rgb(0.08, 0.11, 0.18);
  const inkBody = rgb(0.14, 0.17, 0.22);
  const inkMuted = rgb(0.42, 0.46, 0.54);
  const borderLight = rgb(0.8, 0.84, 0.9);
  const boxFill = rgb(0.985, 0.99, 0.998);

  const defaultFields: SignatureField[] = [];

  // Draws a labeled input/signature box on the page and records its exact normalized field coordinates.
  function addFieldBox(
    page: PDFPage,
    opts: {
      pageNumber: number;
      id: string;
      type: SignatureFieldType;
      role: SignerRole;
      caption: string;
      label: string;
      required: boolean;
      x: number;
      topY: number; // PDF bottom-left Y coordinate of the top edge of the box
      width: number;
      height: number;
      font?: PDFFont;
    },
  ) {
    page.drawText(pdfSafeText(opts.caption), {
      x: opts.x,
      y: opts.topY + 4,
      size: 7.5,
      font: opts.font ?? fontRegular,
      color: inkMuted,
    });
    page.drawRectangle({
      x: opts.x,
      y: opts.topY - opts.height,
      width: opts.width,
      height: opts.height,
      color: boxFill,
      borderColor: borderLight,
      borderWidth: 0.75,
    });
    defaultFields.push({
      id: opts.id,
      type: opts.type,
      role: opts.role,
      page: opts.pageNumber,
      x: opts.x / pageWidth,
      y: (pageHeight - opts.topY) / pageHeight,
      width: opts.width / pageWidth,
      height: opts.height / pageHeight,
      label: opts.label,
      required: opts.required,
    });
  }

  // ── PAGE 1: Parties, Granted Powers, Effective Date, Duration & Governing Law ────────────────
  const page1 = doc.addPage([pageWidth, pageHeight]);

  // Top dark header banner (matches Starter NDA brand styling)
  page1.drawRectangle({ x: 0, y: pageHeight - 74, width: pageWidth, height: 74, color: inkDark });
  let headerTextX = margin;
  if (logoImg) {
    const boxH = 44;
    const maxBoxW = 112;
    const scale = Math.min((maxBoxW - 12) / logoImg.width, (boxH - 10) / logoImg.height);
    const drawW = logoImg.width * scale;
    const drawH = logoImg.height * scale;
    const boxW = Math.max(44, Math.min(maxBoxW, drawW + 12));
    const boxY = pageHeight - 59;
    page1.drawRectangle({
      x: margin,
      y: boxY,
      width: boxW,
      height: boxH,
      color: rgb(1, 1, 1),
      borderColor: rgb(0.84, 0.87, 0.92),
      borderWidth: 0.6,
    });
    page1.drawImage(logoImg, {
      x: margin + (boxW - drawW) / 2,
      y: boxY + (boxH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
    headerTextX = margin + boxW + 14;
  }

  const maxTitleChars = logoImg ? 42 : 56;
  const headerTitle = title.toUpperCase().includes('POWER OF ATTORNEY')
    ? title.toUpperCase()
    : `LIMITED BUSINESS POWER OF ATTORNEY - ${title.toUpperCase()}`;
  page1.drawText(pdfSafeText(headerTitle).slice(0, maxTitleChars), {
    x: headerTextX,
    y: pageHeight - 38,
    size: logoImg ? 12.5 : 14,
    font: fontBold,
    color: rgb(1, 1, 1),
  });
  const issuedByText = brandLabel
    ? `Issued by ${brandLabel} (${input.senderName} <${input.senderEmail}>)`
    : `Issued by ${input.senderName} <${input.senderEmail}>`;
  page1.drawText(pdfSafeText(issuedByText).slice(0, logoImg ? 64 : 84), {
    x: headerTextX,
    y: pageHeight - 56,
    size: 8.8,
    font: fontRegular,
    color: rgb(0.76, 0.82, 0.92),
  });

  // Introductory recital
  drawWrapped(
    page1,
    'KNOW ALL PERSONS BY THESE PRESENTS, that the undersigned Principal hereby designates and appoints the Agent (Attorney-in-Fact) identified below to act on behalf of the Principal strictly for the limited business purposes and scope of authority set forth herein.',
    { x: margin, y: 698, maxWidth: cw, font: fontRegular, size: 9, lineHeight: 12.8, color: inkBody },
  );

  // Section 1: Principal Identification
  page1.drawText('1. PRINCIPAL IDENTIFICATION', { x: margin, y: 656, size: 9.8, font: fontBold, color: inkDark });
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-principal-name',
    type: 'text',
    role: 'recipient',
    caption: 'Principal Full Legal Name *',
    label: 'Principal Name',
    required: true,
    x: margin,
    topY: 636,
    width: 248,
    height: 26,
  });
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-principal-entity',
    type: 'text',
    role: 'recipient',
    caption: 'Business Entity / Company (Optional)',
    label: 'Principal Business Entity',
    required: false,
    x: margin + 260,
    topY: 636,
    width: 248,
    height: 26,
  });
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-principal-address',
    type: 'text',
    role: 'recipient',
    caption: 'Principal Business / Mailing Address',
    label: 'Principal Address',
    required: false,
    x: margin,
    topY: 592,
    width: cw,
    height: 26,
  });

  // Section 2: Agent / Attorney-in-Fact Identification
  page1.drawText('2. AGENT / ATTORNEY-IN-FACT IDENTIFICATION', { x: margin, y: 546, size: 9.8, font: fontBold, color: inkDark });
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-agent-name',
    type: 'text',
    role: 'recipient',
    caption: 'Agent / Attorney-in-Fact Full Name *',
    label: 'Agent Name',
    required: true,
    x: margin,
    topY: 526,
    width: 248,
    height: 26,
  });
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-agent-title',
    type: 'text',
    role: 'recipient',
    caption: 'Agent Title / Business Entity (Optional)',
    label: 'Agent Title / Entity',
    required: false,
    x: margin + 260,
    topY: 526,
    width: 248,
    height: 26,
  });

  // Section 3: Scope of Granted Powers
  page1.drawText('3. SCOPE OF GRANTED POWERS', { x: margin, y: 480, size: 9.8, font: fontBold, color: inkDark });
  drawWrapped(
    page1,
    'The Principal hereby grants to the Agent full power and authority to act on behalf of the Principal in connection with the specific business transactions, government or administrative filings, banking/vendor authorizations, contract execution, or business operations described below, and to sign, deliver, and receive documents reasonably necessary to carry out those powers:',
    { x: margin, y: 465, maxWidth: cw, font: fontRegular, size: 8.9, lineHeight: 12.5, color: inkBody },
  );
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-scope',
    type: 'text',
    role: 'recipient',
    caption: 'Scope of Authority (specific transactions, filings, banking/vendor authorizations, or operations) *',
    label: 'Scope of Authority',
    required: true,
    x: margin,
    topY: 400,
    width: cw,
    height: 82,
  });

  // Section 4: Effective Date, Duration & Revocation
  page1.drawText('4. EFFECTIVE DATE, DURATION & REVOCATION', { x: margin, y: 296, size: 9.8, font: fontBold, color: inkDark });
  drawWrapped(
    page1,
    'This Limited Business Power of Attorney becomes effective on the Effective Date indicated below and remains in effect until the authorized matter(s) above are completed or until earlier written revocation is delivered by the Principal to the Agent. Revocation shall not invalidate any lawful act taken by the Agent in good-faith reliance prior to receiving actual written notice of revocation.',
    { x: margin, y: 281, maxWidth: cw, font: fontRegular, size: 8.9, lineHeight: 12.5, color: inkBody },
  );
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-effective-date',
    type: 'date',
    role: 'recipient',
    caption: 'Effective Date *',
    label: 'Effective Date',
    required: true,
    x: margin,
    topY: 222,
    width: 170,
    height: 28,
  });
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-governing-state',
    type: 'text',
    role: 'recipient',
    caption: 'Governing State / Jurisdiction *',
    label: 'Governing State',
    required: true,
    x: margin + 184,
    topY: 222,
    width: 214,
    height: 28,
  });
  addFieldBox(page1, {
    pageNumber: 1,
    id: 'poa-principal-initials',
    type: 'initials',
    role: 'recipient',
    caption: 'Principal Initials',
    label: 'Principal Initials',
    required: false,
    x: margin + 412,
    topY: 222,
    width: 96,
    height: 28,
  });

  // Section 5: Governing Law, Third-Party Reliance & Electronic Signatures
  page1.drawText('5. GOVERNING LAW, RELIANCE & ELECTRONIC EXECUTION', { x: margin, y: 172, size: 9.8, font: fontBold, color: inkDark });
  drawWrapped(
    page1,
    `This Power of Attorney shall be governed by and construed under the laws of the Governing State specified above (default reference jurisdiction: ${law}). Any bank, vendor, agency, or other third party may rely on a signed copy of this instrument as conclusive evidence of the Agent's authority. Electronic signatures executed through ${esignPlatform} are intended to be legally binding to the fullest extent permitted by applicable law.`,
    { x: margin, y: 157, maxWidth: cw, font: fontRegular, size: 8.9, lineHeight: 12.5, color: inkBody },
  );

  // Page 1 footer
  page1.drawLine({ start: { x: margin, y: 56 }, end: { x: pageWidth - margin, y: 56 }, thickness: 0.5, color: borderLight });
  page1.drawText(pdfSafeText('Page 1 of 2  |  Limited Business Power of Attorney  |  Signatures & Acknowledgments on Page 2'), {
    x: margin,
    y: 42,
    size: 7.8,
    font: fontRegular,
    color: inkMuted,
  });

  // ── PAGE 2: Execution, Principal Signature, Agent Acceptance & Witness/Notary Block ──────────
  const page2 = doc.addPage([pageWidth, pageHeight]);

  page2.drawRectangle({ x: 0, y: pageHeight - 44, width: pageWidth, height: 44, color: inkDark });
  page2.drawText(pdfSafeText('LIMITED BUSINESS POWER OF ATTORNEY - EXECUTION & ACKNOWLEDGMENTS'), {
    x: margin,
    y: pageHeight - 26,
    size: 10.5,
    font: fontBold,
    color: rgb(1, 1, 1),
  });
  page2.drawText('Page 2 of 2', {
    x: pageWidth - margin - 52,
    y: pageHeight - 26,
    size: 8.5,
    font: fontRegular,
    color: rgb(0.76, 0.82, 0.92),
  });

  // Section 6: Principal Execution
  page2.drawText('6. PRINCIPAL EXECUTION', { x: margin, y: 718, size: 10, font: fontBold, color: inkDark });
  drawWrapped(
    page2,
    'IN WITNESS WHEREOF, I, the Principal identified on Page 1, have voluntarily executed this Limited Business Power of Attorney and affirm that I understand and grant the powers stated herein.',
    { x: margin, y: 702, maxWidth: cw, font: fontRegular, size: 9, lineHeight: 12.8, color: inkBody },
  );
  addFieldBox(page2, {
    pageNumber: 2,
    id: 'poa-principal-sig',
    type: 'signature',
    role: 'recipient',
    caption: 'Principal Signature *',
    label: 'Principal Signature',
    required: true,
    x: margin,
    topY: 658,
    width: 320,
    height: 54,
  });
  addFieldBox(page2, {
    pageNumber: 2,
    id: 'poa-principal-date',
    type: 'date',
    role: 'recipient',
    caption: 'Principal Date *',
    label: 'Principal Date',
    required: true,
    x: margin + 338,
    topY: 658,
    width: 170,
    height: 32,
  });

  // Divider
  page2.drawLine({ start: { x: margin, y: 582 }, end: { x: pageWidth - margin, y: 582 }, thickness: 0.75, color: borderLight });

  // Section 7: Agent Acceptance (Party A / Optional Countersigner)
  page2.drawText('7. AGENT / ATTORNEY-IN-FACT ACCEPTANCE', { x: margin, y: 562, size: 10, font: fontBold, color: inkDark });
  drawWrapped(
    page2,
    'I, the undersigned Agent / Attorney-in-Fact, hereby accept my appointment under this Limited Business Power of Attorney and agree to act in good faith, keep accurate records, and remain strictly within the Scope of Authority granted by the Principal.',
    { x: margin, y: 546, maxWidth: cw, font: fontRegular, size: 9, lineHeight: 12.8, color: inkBody },
  );
  addFieldBox(page2, {
    pageNumber: 2,
    id: 'poa-agent-sig',
    type: 'signature',
    role: 'sender',
    caption: 'Agent / Attorney-in-Fact Signature (Countersigner)',
    label: 'Agent Signature',
    required: true,
    x: margin,
    topY: 492,
    width: 320,
    height: 54,
  });
  addFieldBox(page2, {
    pageNumber: 2,
    id: 'poa-agent-date',
    type: 'date',
    role: 'sender',
    caption: 'Agent Acceptance Date',
    label: 'Agent Acceptance Date',
    required: true,
    x: margin + 338,
    topY: 492,
    width: 170,
    height: 32,
  });

  // Divider
  page2.drawLine({ start: { x: margin, y: 414 }, end: { x: pageWidth - margin, y: 414 }, thickness: 0.75, color: borderLight });

  // Section 8: Optional Witness / Notary Acknowledgment Block
  page2.drawText('8. WITNESS & NOTARY ACKNOWLEDGMENT (OPTIONAL)', { x: margin, y: 394, size: 10, font: fontBold, color: inkDark });
  page2.drawRectangle({
    x: margin,
    y: 96,
    width: cw,
    height: 286,
    color: rgb(0.992, 0.994, 0.998),
    borderColor: borderLight,
    borderWidth: 0.75,
  });

  drawWrapped(
    page2,
    'Witness Declaration: On the date written below, the Principal signed or acknowledged this Limited Business Power of Attorney in my presence and appeared to be acting freely and voluntarily.',
    { x: margin + 12, y: 368, maxWidth: cw - 24, font: fontRegular, size: 8.6, lineHeight: 12.2, color: inkBody },
  );

  addFieldBox(page2, {
    pageNumber: 2,
    id: 'poa-witness-sig',
    type: 'signature',
    role: 'sender',
    caption: 'Witness Signature (Optional)',
    label: 'Witness Signature',
    required: false,
    x: margin + 12,
    topY: 324,
    width: 276,
    height: 46,
  });
  addFieldBox(page2, {
    pageNumber: 2,
    id: 'poa-witness-name',
    type: 'text',
    role: 'sender',
    caption: 'Witness Printed Name & Date (Optional)',
    label: 'Witness Name & Date',
    required: false,
    x: margin + 302,
    topY: 324,
    width: 194,
    height: 28,
  });

  page2.drawLine({ start: { x: margin + 12, y: 262 }, end: { x: pageWidth - margin - 12, y: 262 }, thickness: 0.5, color: borderLight });
  page2.drawText('NOTARY PUBLIC ACKNOWLEDGMENT (IF REQUIRED BY STATE LAW)', {
    x: margin + 12,
    y: 246,
    size: 8.2,
    font: fontBold,
    color: inkMuted,
  });
  page2.drawText('State of ___________________________     County of ___________________________', {
    x: margin + 12,
    y: 226,
    size: 8.6,
    font: fontRegular,
    color: inkBody,
  });
  drawWrapped(
    page2,
    'On this _____ day of ____________________, 20____, before me, a Notary Public in and for said State, personally appeared the Principal named herein, known to me (or proved on the basis of satisfactory evidence) to be the person whose name is subscribed to this instrument, and acknowledged executing the same.',
    { x: margin + 12, y: 208, maxWidth: cw - 134, font: fontRegular, size: 8.4, lineHeight: 12, color: inkBody },
  );
  page2.drawText('Notary Public Signature: ___________________________________', {
    x: margin + 12,
    y: 136,
    size: 8.5,
    font: fontRegular,
    color: inkBody,
  });
  page2.drawText('My Commission Expires: ____________________', {
    x: margin + 12,
    y: 116,
    size: 8.5,
    font: fontRegular,
    color: inkBody,
  });

  // Notary seal box
  page2.drawRectangle({
    x: pageWidth - margin - 110,
    y: 116,
    width: 98,
    height: 92,
    borderColor: borderLight,
    borderWidth: 0.75,
  });
  page2.drawText('NOTARY SEAL', {
    x: pageWidth - margin - 88,
    y: 159,
    size: 7.5,
    font: fontBold,
    color: inkMuted,
  });

  // Page 2 footer
  page2.drawLine({ start: { x: margin, y: 56 }, end: { x: pageWidth - margin, y: 56 }, thickness: 0.5, color: borderLight });
  page2.drawText(pdfSafeText(`Page 2 of 2  |  Limited Business Power of Attorney  |  Generated by ${esignPlatform}`), {
    x: margin,
    y: 42,
    size: 7.8,
    font: fontRegular,
    color: inkMuted,
  });

  const bytes = await doc.save();
  return { bytes, defaultFields };
}
