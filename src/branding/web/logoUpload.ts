// Client-side company logo normalizer: accepts PNG, JPEG, WebP, or SVG and ensures the uploaded
// payload is a crisp PNG or JPEG <= 512 KB so it renders reliably across Booking pages, HTML
// emails (Gmail/Outlook/Apple Mail), and server-side pdf-lib PDF generation.
import { MAX_COMPANY_LOGO_BYTES } from '../shared/types';

const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/svg+xml']);
const MAX_INPUT_BYTES = 8 * 1024 * 1024; // 8 MB raw file before client downscaling

function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected image file.'));
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode this image. Please try a PNG, JPG, WebP, or SVG logo.'));
    img.src = src;
  });
}

function renderToCanvas(img: HTMLImageElement, maxWidth: number, maxHeight: number, mime: 'image/png' | 'image/jpeg', quality?: number): {
  dataUrl: string;
  width: number;
  height: number;
} {
  const natW = img.naturalWidth || img.width || 400;
  const natH = img.naturalHeight || img.height || 160;
  const scale = Math.min(1, maxWidth / natW, maxHeight / natH);
  const width = Math.max(1, Math.round(natW * scale));
  const height = Math.max(1, Math.round(natH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Browser canvas is unavailable.');

  if (mime === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);

  return {
    dataUrl: canvas.toDataURL(mime, quality),
    width,
    height,
  };
}

export async function prepareCompanyLogoDataUrl(file: File): Promise<{
  dataUrl: string;
  width: number;
  height: number;
  bytes: number;
}> {
  const type = (file.type || '').toLowerCase();
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const looksAllowed =
    ALLOWED_TYPES.has(type) || ['png', 'jpg', 'jpeg', 'webp', 'svg'].includes(ext);
  if (!looksAllowed) {
    throw new Error('Please choose a PNG, JPG, WebP, or SVG logo file.');
  }
  if (file.size === 0) throw new Error('The selected file is empty.');
  if (file.size > MAX_INPUT_BYTES) throw new Error('Please choose an image smaller than 8 MB.');

  const rawDataUrl = await readAsDataUrl(file);
  const isNativeRaster = type === 'image/png' || type === 'image/jpeg' || type === 'image/jpg' || ['png', 'jpg', 'jpeg'].includes(ext);

  const img = await loadImage(rawDataUrl);
  const natW = img.naturalWidth || img.width || 400;
  const natH = img.naturalHeight || img.height || 160;

  // Keep native PNG/JPEG untouched when already compact & crisp.
  if (isNativeRaster && file.size <= 350 * 1024 && natW <= 900 && natH <= 400) {
    const normalized = rawDataUrl.replace(/^data:image\/jpg;/i, 'data:image/jpeg;');
    const bytes = dataUrlByteLength(normalized);
    if (bytes <= MAX_COMPANY_LOGO_BYTES) {
      return { dataUrl: normalized, width: natW, height: natH, bytes };
    }
  }

  // Convert SVG/WebP or oversized PNG/JPEG to crisp transparent PNG (falling back to smaller sizes/JPEG if > 512 KB).
  const attempts: Array<{ w: number; h: number; mime: 'image/png' | 'image/jpeg'; q?: number }> = [
    { w: 600, h: 240, mime: 'image/png' },
    { w: 420, h: 180, mime: 'image/png' },
    { w: 600, h: 240, mime: 'image/jpeg', q: 0.9 },
    { w: 420, h: 180, mime: 'image/jpeg', q: 0.85 },
  ];

  for (const a of attempts) {
    const rendered = renderToCanvas(img, a.w, a.h, a.mime, a.q);
    const bytes = dataUrlByteLength(rendered.dataUrl);
    if (bytes <= MAX_COMPANY_LOGO_BYTES) {
      return { ...rendered, bytes };
    }
  }

  throw new Error(`Could not compress logo under ${Math.round(MAX_COMPANY_LOGO_BYTES / 1024)} KB. Please try a simpler image.`);
}
