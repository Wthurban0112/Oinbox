// Pure-JS browser PDF renderer powered by pdfjs-dist with interactive multi-party field placement
// (builder mode) and live signing overlays + prior-party read-only previews (signing mode).
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { Calendar, PenTool, Trash2, Type } from 'lucide-react';
import type { FieldSubmissionValue, SignatureField, SignatureFieldType, SignerRole } from '../shared/types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface RenderedPageInfo {
  pageNumber: number;
  width: number;
  height: number;
}

const DEFAULT_FIELD_DIMS: Record<SignatureFieldType, { width: number; height: number; label: string }> = {
  signature: { width: 0.34, height: 0.068, label: 'Signature' },
  initials: { width: 0.16, height: 0.045, label: 'Initials' },
  date: { width: 0.2, height: 0.036, label: 'Date Signed' },
  text: { width: 0.32, height: 0.036, label: 'Full Name' },
};

function fieldColor(type: SignatureFieldType, role: SignerRole = 'recipient'): string {
  if (role === 'sender') {
    return 'border-amber-500 bg-amber-500/15 text-amber-800 dark:text-amber-200';
  }
  if (type === 'signature') return 'border-indigo-500 bg-indigo-500/12 text-indigo-700 dark:text-indigo-200';
  if (type === 'initials') return 'border-violet-500 bg-violet-500/12 text-violet-700 dark:text-violet-200';
  if (type === 'date') return 'border-emerald-600 bg-emerald-500/12 text-emerald-700 dark:text-emerald-200';
  return 'border-sky-600 bg-sky-500/12 text-sky-700 dark:text-sky-200';
}

function FieldTypeIcon({ type }: { type: SignatureFieldType }) {
  if (type === 'date') return <Calendar className="h-3 w-3 shrink-0" />;
  if (type === 'text') return <Type className="h-3 w-3 shrink-0" />;
  return <PenTool className="h-3 w-3 shrink-0" />;
}

export interface PdfCanvasViewerProps {
  pdfUrl: string;
  fields: SignatureField[];
  mode: 'builder' | 'sign' | 'view';
  // Builder mode props
  activeTool?: SignatureFieldType | null;
  activeRole?: SignerRole;
  selectedFieldId?: string | null;
  onSelectField?: (id: string | null) => void;
  onFieldsChange?: (next: SignatureField[]) => void;
  // Sign mode props
  submissions?: Record<string, FieldSubmissionValue>;
  priorFields?: SignatureField[];
  priorSubmissions?: FieldSubmissionValue[];
  onFieldClickInSignMode?: (field: SignatureField) => void;
  onTextChangeInSignMode?: (field: SignatureField, value: string) => void;
}

export function PdfCanvasViewer({
  pdfUrl,
  fields,
  mode,
  activeTool = null,
  activeRole = 'recipient',
  selectedFieldId = null,
  onSelectField,
  onFieldsChange,
  submissions = {},
  priorFields = [],
  priorSubmissions = [],
  onFieldClickInSignMode,
  onTextChangeInSignMode,
}: PdfCanvasViewerProps) {
  const [pages, setPages] = useState<RenderedPageInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const canvasMapRef = useRef<Map<number, HTMLCanvasElement>>(new Map());

  const dragRef = useRef<{
    fieldId: string;
    pageEl: HTMLDivElement;
    offsetX: number;
    offsetY: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setPages([]);

    const task = pdfjsLib.getDocument({ url: pdfUrl, withCredentials: true });
    task.promise
      .then(async (pdf) => {
        if (cancelled) return;
        pdfDocRef.current = pdf;
        const infos: RenderedPageInfo[] = [];
        for (let p = 1; p <= pdf.numPages; p++) {
          const page = await pdf.getPage(p);
          const vp = page.getViewport({ scale: 1 });
          infos.push({ pageNumber: p, width: vp.width, height: vp.height });
        }
        if (!cancelled) {
          setPages(infos);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Failed to render PDF.');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      pdfDocRef.current = null;
      void task.destroy();
    };
  }, [pdfUrl]);

  useEffect(() => {
    const pdf = pdfDocRef.current;
    if (!pdf || !pages.length) return;
    let cancelled = false;

    const renderAll = async () => {
      for (const info of pages) {
        if (cancelled) return;
        const canvas = canvasMapRef.current.get(info.pageNumber);
        if (!canvas) continue;
        const page = await pdf.getPage(info.pageNumber);
        const viewport = page.getViewport({ scale: 1.8 });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;
        await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      }
    };
    void renderAll();

    return () => {
      cancelled = true;
    };
  }, [pages]);

  const handlePageClick = (pageNumber: number, e: ReactPointerEvent<HTMLDivElement>) => {
    if (mode !== 'builder' || !activeTool || !onFieldsChange) return;
    if ((e.target as HTMLElement).closest('[data-esign-field="1"]')) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const dims = DEFAULT_FIELD_DIMS[activeTool];
    const x = Math.max(0, Math.min(1 - dims.width, (e.clientX - rect.left) / rect.width - dims.width / 2));
    const y = Math.max(0, Math.min(1 - dims.height, (e.clientY - rect.top) / rect.height - dims.height / 2));
    const rolePrefix = activeRole === 'sender' ? 'Countersigner ' : '';
    const newField: SignatureField = {
      id: `${activeRole}-${activeTool}-${Date.now().toString(36)}-${Math.floor(Math.random() * 99)}`,
      type: activeTool,
      role: activeRole,
      page: pageNumber,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      width: dims.width,
      height: dims.height,
      label: `${rolePrefix}${dims.label}`,
      required: true,
    };
    onFieldsChange([...fields, newField]);
    onSelectField?.(newField.id);
  };

  const startDrag = (field: SignatureField, e: ReactPointerEvent<HTMLDivElement>) => {
    if (mode !== 'builder' || !onFieldsChange) return;
    e.stopPropagation();
    onSelectField?.(field.id);
    const pageEl = e.currentTarget.closest('[data-esign-page="1"]') as HTMLDivElement | null;
    if (!pageEl) return;
    const fieldRect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      fieldId: field.id,
      pageEl,
      offsetX: e.clientX - fieldRect.left,
      offsetY: e.clientY - fieldRect.top,
    };
  };

  const moveDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || !onFieldsChange) return;
    const pageRect = drag.pageEl.getBoundingClientRect();
    const target = fields.find((f) => f.id === drag.fieldId);
    if (!target) return;
    const nx = (e.clientX - drag.offsetX - pageRect.left) / pageRect.width;
    const ny = (e.clientY - drag.offsetY - pageRect.top) / pageRect.height;
    const clampedX = Math.max(0, Math.min(1 - target.width, nx));
    const clampedY = Math.max(0, Math.min(1 - target.height, ny));
    onFieldsChange(fields.map((f) => (f.id === drag.fieldId ? { ...f, x: Number(clampedX.toFixed(4)), y: Number(clampedY.toFixed(4)) } : f)));
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  const priorMap = new Map(priorSubmissions.map((s) => [s.fieldId, s]));

  if (loading) {
    return <div className="flex min-h-72 items-center justify-center text-xs text-muted">Rendering PDF pages…</div>;
  }

  if (error) {
    return <div className="p-6 text-center text-xs text-danger">Could not render PDF: {error}</div>;
  }

  return (
    <div className="flex flex-col items-center gap-4 bg-surface-2/60 p-3 sm:p-5">
      {pages.map((p) => {
        const pageFields = fields.filter((f) => f.page === p.pageNumber);
        const pagePriorFields = priorFields.filter((f) => f.page === p.pageNumber);
        return (
          <div
            key={p.pageNumber}
            data-esign-page="1"
            onPointerDown={(e) => handlePageClick(p.pageNumber, e)}
            className={`relative w-full max-w-[760px] overflow-hidden rounded-lg border border-border bg-white shadow-sm select-none ${
              mode === 'builder' && activeTool ? 'cursor-crosshair' : ''
            }`}
            style={{ aspectRatio: `${p.width} / ${p.height}` }}
          >
            <canvas
              ref={(el) => {
                if (el) canvasMapRef.current.set(p.pageNumber, el);
                else canvasMapRef.current.delete(p.pageNumber);
              }}
              className="block h-full w-full"
            />
            <div className="pointer-events-none absolute right-2 bottom-1.5 rounded bg-black/50 px-1.5 py-0.5 text-[10px] font-medium text-white">
              Page {p.pageNumber} / {pages.length}
            </div>

            {mode !== 'builder' &&
              pagePriorFields.map((field) => {
                const prior = priorMap.get(field.id);
                if (!prior?.value) return null;
                return (
                  <div
                    key={`prior-${field.id}`}
                    style={{
                      left: `${field.x * 100}%`,
                      top: `${field.y * 100}%`,
                      width: `${field.width * 100}%`,
                      height: `${field.height * 100}%`,
                    }}
                    className="pointer-events-none absolute flex items-center justify-center rounded border border-emerald-600/60 bg-emerald-50/85 px-1 text-slate-900"
                    title={`Signed by ${(field.role ?? 'recipient') === 'sender' ? 'Party A' : 'Party B'}`}
                  >
                    {field.type === 'signature' || field.type === 'initials' ? (
                      prior.value.startsWith('data:image/png;base64,') ? (
                        <img src={prior.value} alt={field.label} className="max-h-full max-w-full object-contain p-0.5" />
                      ) : (
                        <span className="truncate font-serif text-base italic text-slate-900">{prior.value}</span>
                      )
                    ) : (
                      <span className="w-full truncate px-1 text-[11px] font-medium text-slate-900">{prior.value}</span>
                    )}
                  </div>
                );
              })}

            {pageFields.map((field) => {
              const role = field.role ?? 'recipient';
              const sub = submissions[field.id] ?? priorMap.get(field.id);
              const isSelected = selectedFieldId === field.id;
              return (
                <div
                  key={field.id}
                  data-esign-field="1"
                  onPointerDown={(e) => {
                    if (mode === 'builder') startDrag(field, e);
                  }}
                  onPointerMove={(e) => {
                    if (mode === 'builder') moveDrag(e);
                  }}
                  onPointerUp={() => {
                    if (mode === 'builder') endDrag();
                  }}
                  onClick={(e) => {
                    if (mode === 'sign') {
                      e.stopPropagation();
                      onFieldClickInSignMode?.(field);
                    }
                  }}
                  style={{
                    left: `${field.x * 100}%`,
                    top: `${field.y * 100}%`,
                    width: `${field.width * 100}%`,
                    height: `${field.height * 100}%`,
                  }}
                  className={`absolute flex items-center justify-center rounded border-2 transition-shadow ${
                    mode === 'builder'
                      ? `cursor-move ${fieldColor(field.type, role)} ${isSelected ? 'ring-2 ring-primary ring-offset-1' : ''}`
                      : mode === 'sign'
                        ? sub?.value
                          ? 'cursor-pointer border-emerald-600/80 bg-white/90 text-slate-900'
                          : 'cursor-pointer border-indigo-500 bg-indigo-500/15 text-indigo-900 hover:bg-indigo-500/25'
                        : 'pointer-events-none border-transparent'
                  }`}
                >
                  {mode === 'builder' ? (
                    <div className="flex w-full items-center justify-between gap-1 px-1.5 text-[10.5px] font-semibold">
                      <span className="flex min-w-0 items-center gap-1 truncate">
                        <FieldTypeIcon type={field.type} />
                        <span className="truncate">
                          {field.label}
                          {field.required ? ' *' : ''}
                        </span>
                      </span>
                      <span className="hidden shrink-0 rounded bg-black/10 px-1 text-[9px] uppercase sm:inline">
                        {role === 'sender' ? 'Party A' : 'Party B'}
                      </span>
                      {onFieldsChange && (
                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            onFieldsChange(fields.filter((f) => f.id !== field.id));
                            if (selectedFieldId === field.id) onSelectField?.(null);
                          }}
                          className="rounded p-0.5 text-danger hover:bg-danger-soft"
                          aria-label={`Remove ${field.label}`}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  ) : mode === 'sign' ? (
                    field.type === 'text' || field.type === 'date' ? (
                      <input
                        type={field.type === 'date' ? 'date' : 'text'}
                        value={sub?.value ?? ''}
                        placeholder={field.label}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => onTextChangeInSignMode?.(field, e.target.value)}
                        className="h-full w-full bg-transparent px-1.5 text-[11px] font-medium text-slate-900 outline-none placeholder:text-indigo-700/70"
                      />
                    ) : sub?.value ? (
                      sub.value.startsWith('data:image/png;base64,') ? (
                        <img src={sub.value} alt={field.label} className="max-h-full max-w-full object-contain p-0.5" />
                      ) : (
                        <span className="truncate px-1 font-serif text-base italic text-slate-900">{sub.value}</span>
                      )
                    ) : (
                      <span className="flex items-center gap-1 truncate px-1 text-[11px] font-semibold">
                        <FieldTypeIcon type={field.type} />
                        {field.label}
                        {field.required ? ' *' : ''}
                      </span>
                    )
                  ) : null}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
