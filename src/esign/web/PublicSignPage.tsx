import { useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useParams } from 'react-router';
import { Calendar, CheckCircle2, Clock, Download, Eraser, Lock, PenTool, ShieldCheck, Type, XCircle } from 'lucide-react';
import { errorText, get, post } from '../../web/lib/api';
import { Button } from '../../web/components/ui/button';
import { Checkbox, Field, Input, Textarea } from '../../web/components/ui/form';
import { Alert, Badge, Card, PageSpinner, StatusPill } from '../../web/components/ui/misc';
import { LogoMark } from '../../web/components/Logo';
import type { FieldSubmissionValue, PublicSigningRequest, SignatureField } from '../shared/types';
import { PdfCanvasViewer } from './PdfCanvasViewer';

function SignatureCanvasPad({ label, onChange }: { label: string; onChange: (dataUrl: string) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const hasInk = useRef(false);

  const pointOf = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const onDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    canvas.setPointerCapture(e.pointerId);
    drawing.current = true;
    const pt = pointOf(e);
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
  };

  const onMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const pt = pointOf(e);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    hasInk.current = true;
  };

  const onUp = () => {
    if (!drawing.current) return;
    drawing.current = false;
    const canvas = canvasRef.current;
    if (canvas && hasInk.current) onChange(canvas.toDataURL('image/png'));
  };

  const clear = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    hasInk.current = false;
    onChange('');
  };

  return (
    <div className="space-y-1.5">
      <div className="relative overflow-hidden rounded-xl border border-border bg-white">
        <canvas
          ref={canvasRef}
          width={520}
          height={150}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerLeave={onUp}
          className="h-28 w-full cursor-crosshair touch-none"
        />
        <div className="pointer-events-none absolute right-4 bottom-3 left-4 border-b border-dashed border-slate-300" />
      </div>
      <div className="flex items-center justify-between text-xs text-muted">
        <span>Draw {label.toLowerCase()} above</span>
        <button type="button" onClick={clear} className="inline-flex items-center gap-1 font-medium text-muted hover:text-fg">
          <Eraser className="h-3.5 w-3.5" />
          Clear
        </button>
      </div>
    </div>
  );
}

function initialsOf(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('')
    .slice(0, 4);
}

export default function PublicSignPage() {
  const { signing_token = '' } = useParams();
  const [doc, setDoc] = useState<PublicSigningRequest | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [signerName, setSignerName] = useState('');
  const [sigMode, setSigMode] = useState<'drawn' | 'typed'>('drawn');
  const [drawnSig, setDrawnSig] = useState('');
  const [typedSig, setTypedSig] = useState('');
  const [typedInitials, setTypedInitials] = useState('');
  const [fieldValues, setFieldValues] = useState<Record<string, FieldSubmissionValue>>({});
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [pdfVersion, setPdfVersion] = useState(0);
  const [emailSent, setEmailSent] = useState(false);
  const [awaitingNextName, setAwaitingNextName] = useState('');

  const loadRequest = async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await get<PublicSigningRequest>(`/public/sign/${encodeURIComponent(signing_token)}`);
      setDoc(data);
      document.title = `${data.templateTitle} · ${data.brandName || data.instanceName}`;
      setSignerName((prev) => prev || data.currentSigner.signerName);
      setTypedSig((prev) => prev || data.currentSigner.signerName);
      setTypedInitials((prev) => prev || initialsOf(data.currentSigner.signerName));

      const today = new Date().toISOString().slice(0, 10);
      setFieldValues((prev) => {
        const next = { ...prev };
        for (const f of data.fields) {
          if (next[f.id]?.value) continue;
          if (f.type === 'date') next[f.id] = { fieldId: f.id, value: today };
          else if (f.type === 'text' && /name|rep/i.test(f.label)) next[f.id] = { fieldId: f.id, value: data.currentSigner.signerName };
          else if (f.type === 'initials') next[f.id] = { fieldId: f.id, mode: 'typed', value: initialsOf(data.currentSigner.signerName) };
        }
        return next;
      });
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signing_token]);

  const activeSignatureValue = sigMode === 'drawn' ? drawnSig : typedSig.trim();
  useEffect(() => {
    if (!doc) return;
    setFieldValues((prev) => {
      const next = { ...prev };
      for (const f of doc.fields) {
        if (f.type === 'signature') {
          next[f.id] = { fieldId: f.id, mode: sigMode, value: activeSignatureValue };
        } else if (f.type === 'initials') {
          next[f.id] = { fieldId: f.id, mode: 'typed', value: typedInitials.trim() || initialsOf(signerName) };
        }
      }
      return next;
    });
  }, [doc, sigMode, activeSignatureValue, typedInitials, signerName]);

  const handleFieldClick = (field: SignatureField) => {
    if (field.type === 'signature' && activeSignatureValue) {
      setFieldValues((prev) => ({ ...prev, [field.id]: { fieldId: field.id, mode: sigMode, value: activeSignatureValue } }));
    }
  };

  const handleTextChange = (field: SignatureField, value: string) => {
    setFieldValues((prev) => ({ ...prev, [field.id]: { fieldId: field.id, value } }));
  };

  const handleAdoptAndSign = async (e: FormEvent) => {
    e.preventDefault();
    if (!doc) return;
    if (!activeSignatureValue) {
      setSubmitError(sigMode === 'drawn' ? 'Please draw your signature in the signature pad first.' : 'Please type your signature first.');
      return;
    }

    const submissions: FieldSubmissionValue[] =
      doc.fields.length > 0
        ? doc.fields.map((f) => {
            if (f.type === 'signature') {
              return f.required
                ? { fieldId: f.id, mode: sigMode, value: activeSignatureValue }
                : (fieldValues[f.id] ?? { fieldId: f.id, value: '' });
            }
            if (f.type === 'initials') return { fieldId: f.id, mode: 'typed', value: fieldValues[f.id]?.value || typedInitials || initialsOf(signerName) };
            return fieldValues[f.id] ?? { fieldId: f.id, value: '' };
          })
        : [{ fieldId: `${doc.currentSigner.role}-signature`, mode: sigMode, value: activeSignatureValue }];

    setSubmitting(true);
    setSubmitError('');
    try {
      const res = await post<{ status: string; emailSent: boolean; nextSignerName?: string }>(`/public/sign/${encodeURIComponent(signing_token)}`, {
        signerName: signerName.trim(),
        submissions,
        consentAccepted: consent,
      });
      setEmailSent(res.emailSent);
      if (res.status === 'awaiting_countersign') {
        setAwaitingNextName(res.nextSignerName ?? 'the countersigner');
      }
      setPdfVersion((v) => v + 1);
      await loadRequest();
    } catch (err) {
      setSubmitError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecline = async () => {
    setDeclining(true);
    setSubmitError('');
    try {
      await post(`/public/sign/${encodeURIComponent(signing_token)}/decline`, { reason: 'Declined by signer' });
      await loadRequest();
    } catch (err) {
      setSubmitError(errorText(err));
    } finally {
      setDeclining(false);
    }
  };

  if (loading && !doc) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg">
        <PageSpinner />
      </div>
    );
  }

  if (loadError || !doc) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg p-6">
        <Card className="w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-3 grid h-11 w-11 place-items-center rounded-xl bg-danger-soft text-danger">
            <XCircle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold">Document unavailable</h1>
          <p className="mt-1 text-sm text-muted">{loadError || 'This document is no longer available.'}</p>
        </Card>
      </div>
    );
  }

  const pdfSrc = `${doc.pdfUrl}?v=${pdfVersion}`;
  const isCompleted = doc.status === 'completed';
  const isDeclined = doc.status === 'declined';
  const isWaitingTurn = doc.currentSigner.status === 'waiting';
  const hasCurrentSigned = doc.currentSigner.status === 'signed' && !isCompleted;
  const canSign = !isCompleted && !isDeclined && (doc.currentSigner.status === 'pending' || doc.currentSigner.status === 'viewed');
  const textAndDateFields = doc.fields.filter((f) => f.type === 'text' || f.type === 'date');
  const hasInitialsField = doc.fields.some((f) => f.type === 'initials');

  const displayBrand = doc.brandName || doc.instanceName;

  return (
    <div className="min-h-screen bg-bg">
      <header className="border-b border-border bg-surface px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {doc.brandLogoUrl ? (
              <img src={doc.brandLogoUrl} alt={displayBrand} className="h-8 max-w-[160px] w-auto shrink-0 rounded object-contain" />
            ) : (
              <LogoMark size={22} name={displayBrand} />
            )}
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{doc.templateTitle}</div>
              <div className="text-xs text-muted">
                {doc.brandName ? `${doc.brandName} · ` : ''}DOC-{doc.id} · {doc.currentSigner.role === 'sender' ? 'Party A (Countersigner)' : 'Party B (Recipient)'} · Sent by {doc.senderName}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <StatusPill tone={isCompleted ? 'success' : isDeclined ? 'danger' : hasCurrentSigned ? 'primary' : 'warning'}>
              {isCompleted ? 'Completed & Sealed' : isDeclined ? 'Declined' : hasCurrentSigned ? 'Awaiting Countersignature' : isWaitingTurn ? 'Waiting Turn' : 'Awaiting Your Signature'}
            </StatusPill>
            <a
              href={`${doc.pdfUrl}?download=1&v=${pdfVersion}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-medium text-fg shadow-card hover:border-border-strong"
            >
              <Download className="h-3.5 w-3.5" />
              {isCompleted ? 'Download Sealed PDF' : 'Download PDF'}
            </a>
          </div>
        </div>
      </header>

      {/* Multi-party progress strip */}
      {doc.signers.length > 1 && (
        <div className="border-b border-border bg-surface-2/50 px-4 py-2 sm:px-6">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-muted">Two-Party Signing:</span>
            {doc.signers.map((s, idx) => (
              <span key={`${s.role}-${idx}`} className="inline-flex items-center gap-1.5">
                {idx > 0 && <span className="text-faint">→</span>}
                <Badge tone={s.status === 'signed' ? 'success' : s.status === 'pending' || s.status === 'viewed' ? 'warning' : 'neutral'}>
                  {s.signingOrder}. {s.signerName} ({s.role === 'sender' ? 'Party A' : 'Party B'}) · {s.status}
                </Badge>
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="mx-auto grid max-w-6xl gap-5 p-4 sm:p-6 lg:grid-cols-[1fr_380px]">
        <Card className="overflow-hidden">
          <div className="border-b border-border px-4 py-2.5 text-xs font-medium text-muted">
            {isCompleted
              ? 'Sealed PDF (including appended Certificate of Completion & Audit Trail)'
              : 'Review document below — your assigned fields update live as you sign'}
          </div>
          <PdfCanvasViewer
            pdfUrl={pdfSrc}
            fields={doc.fields}
            mode={canSign ? 'sign' : 'view'}
            submissions={fieldValues}
            priorFields={isCompleted ? [] : doc.priorFields}
            priorSubmissions={isCompleted ? [] : doc.priorSubmissions}
            onFieldClickInSignMode={handleFieldClick}
            onTextChangeInSignMode={handleTextChange}
          />
        </Card>

        <div className="space-y-4">
          {isCompleted ? (
            <Card className="space-y-4 p-5">
              <div className="flex items-start gap-3">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-success-soft text-success">
                  <CheckCircle2 className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold">Document Signed &amp; Sealed</h2>
                  <p className="mt-0.5 text-xs text-muted">
                    {emailSent
                      ? 'The sealed PDF with SHA-256 Audit Certificate has been emailed to all signing parties.'
                      : 'All signatures and the SHA-256 Certificate of Completion are permanently sealed into the PDF.'}
                  </p>
                </div>
              </div>
              {doc.postSignMessage && <Alert tone="neutral">{doc.postSignMessage}</Alert>}
              {doc.postSignAttachmentName && (
                <div className="text-xs text-muted">
                  Post-signing packet: <strong>{doc.postSignAttachmentName}</strong>{' '}
                  ({doc.postSignDeliveryMode === 'merge_into_pdf' ? 'merged into sealed PDF' : 'attached to your completion email'}).
                </div>
              )}
              {doc.documentHashSha256 && (
                <div className="rounded-lg border border-border bg-surface-2/60 p-3 text-xs">
                  <div className="font-medium text-muted">Finalized PDF SHA-256</div>
                  <div className="mt-1 break-all font-mono text-[11px] text-fg">{doc.documentHashSha256}</div>
                </div>
              )}
              <div className="flex flex-col gap-2">
                <a
                  href={`${doc.pdfUrl}?download=1&v=${pdfVersion}`}
                  className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white shadow-card hover:opacity-90"
                >
                  <Download className="h-4 w-4" />
                  Download Sealed PDF &amp; Certificate
                </a>
                {doc.postSignBookingUrl && (
                  <a
                    href={doc.postSignBookingUrl}
                    className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-primary bg-primary-soft px-4 text-sm font-medium text-primary-text hover:opacity-90"
                  >
                    <Calendar className="h-4 w-4" />
                    Schedule Your Kickoff Call
                  </a>
                )}
              </div>
            </Card>
          ) : hasCurrentSigned ? (
            <Card className="space-y-3 p-5">
              <div className="flex items-start gap-3">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-text">
                  <Clock className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold">Signature Recorded — Awaiting Countersignature</h2>
                  <p className="mt-1 text-xs text-muted">
                    Thank you, <strong>{doc.currentSigner.signerName}</strong>! We have notified{' '}
                    <strong>{awaitingNextName || doc.signers.find((s) => s.status !== 'signed')?.signerName || 'the next party'}</strong> to countersign.
                    Once all parties sign, everyone will receive the final sealed PDF{doc.postSignAttachmentName ? ` and ${doc.postSignAttachmentName}` : ''} by email.
                  </p>
                </div>
              </div>
            </Card>
          ) : isWaitingTurn ? (
            <Card className="p-5">
              <Alert tone="warning" title="Waiting for previous party">
                This is a sequential two-party agreement. You will receive an email automatically as soon as the first party signs.
              </Alert>
            </Card>
          ) : canSign ? (
            <Card className="p-5">
              <form onSubmit={handleAdoptAndSign} className="space-y-4">
                <div>
                  <h2 className="text-base font-semibold">
                    {doc.currentSigner.role === 'sender' ? 'Countersign & Seal' : 'Review & Sign'}
                  </h2>
                  <p className="mt-0.5 text-xs text-muted">
                    Signing as <strong>{doc.currentSigner.signerName}</strong> ({doc.currentSigner.signerEmail})
                  </p>
                </div>

                {submitError && <Alert tone="danger">{submitError}</Alert>}

                <Field label="Full legal name">
                  <Input value={signerName} onChange={(e) => setSignerName(e.target.value)} required />
                </Field>

                <div>
                  <div className="mb-2 flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setSigMode('drawn')}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                        sigMode === 'drawn' ? 'border-primary bg-primary-soft text-primary-text' : 'border-border text-muted hover:text-fg'
                      }`}
                    >
                      <PenTool className="h-3.5 w-3.5" />
                      Draw Signature
                    </button>
                    <button
                      type="button"
                      onClick={() => setSigMode('typed')}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                        sigMode === 'typed' ? 'border-primary bg-primary-soft text-primary-text' : 'border-border text-muted hover:text-fg'
                      }`}
                    >
                      <Type className="h-3.5 w-3.5" />
                      Type Signature
                    </button>
                  </div>

                  {sigMode === 'drawn' ? (
                    <SignatureCanvasPad label="Signature" onChange={setDrawnSig} />
                  ) : (
                    <div className="space-y-2">
                      <Input value={typedSig} onChange={(e) => setTypedSig(e.target.value)} placeholder="Type your full name" required />
                      <div className="flex h-20 items-center justify-center rounded-xl border border-border bg-white px-4 font-serif text-2xl italic text-slate-900">
                        {typedSig || 'Your Signature'}
                      </div>
                    </div>
                  )}
                </div>

                {hasInitialsField && (
                  <Field label="Initials">
                    <Input value={typedInitials} onChange={(e) => setTypedInitials(e.target.value)} maxLength={6} placeholder="AR" />
                  </Field>
                )}

                {textAndDateFields.map((f) => (
                  <Field key={f.id} label={`${f.label}${f.required ? ' *' : ''}`}>
                    {f.type === 'text' && f.height >= 0.06 ? (
                      <Textarea
                        rows={3}
                        value={fieldValues[f.id]?.value ?? ''}
                        onChange={(e) => handleTextChange(f, e.target.value)}
                        required={f.required}
                      />
                    ) : (
                      <Input
                        type={f.type === 'date' ? 'date' : 'text'}
                        value={fieldValues[f.id]?.value ?? ''}
                        onChange={(e) => handleTextChange(f, e.target.value)}
                        required={f.required}
                      />
                    )}
                  </Field>
                ))}

                <Checkbox
                  checked={consent}
                  onChange={setConsent}
                  label="I agree to sign this document electronically"
                  hint="Your signature, UTC timestamps, IP address, and browser User-Agent will be sealed into the Certificate of Completion."
                />

                <Button type="submit" variant="primary" className="w-full" loading={submitting} disabled={!consent}>
                  {doc.currentSigner.role === 'sender' && doc.signers.some((s) => s.status === 'signed') ? 'Adopt, Countersign & Seal' : 'Adopt & Sign'}
                </Button>

                <div className="flex items-center justify-between pt-1">
                  <span className="inline-flex items-center gap-1 text-[11px] text-faint">
                    <Lock className="h-3 w-3" />
                    SHA-256 Sealed PDF
                  </span>
                  <button
                    type="button"
                    disabled={declining}
                    onClick={handleDecline}
                    className="text-xs font-medium text-muted hover:text-danger hover:underline"
                  >
                    Decline
                  </button>
                </div>
              </form>
            </Card>
          ) : (
            <Card className="p-5">
              <Alert tone="danger" title="Request Declined">
                This signature request has been declined and can no longer be signed.
              </Alert>
            </Card>
          )}

          <Card className="p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-semibold">
                <ShieldCheck className="h-4 w-4 text-primary-text" />
                Audit Trail
              </span>
              <Badge tone="neutral">{doc.auditLog.length} events</Badge>
            </div>
            <div className="space-y-2.5 text-xs">
              {doc.auditLog.map((ev, i) => (
                <div key={`${ev.event}-${i}`} className="border-l-2 border-border pl-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold uppercase text-fg">{ev.event}</span>
                    <span className="font-mono text-[10.5px] text-faint">{ev.timestampUtc.replace('T', ' ').slice(0, 19)}Z</span>
                  </div>
                  <div className="text-muted">
                    {ev.actorName} ({ev.actorEmail})
                  </div>
                  {ev.ipAddress && <div className="font-mono text-[10.5px] text-faint">IP: {ev.ipAddress}</div>}
                  {ev.note && <div className="text-muted">{ev.note}</div>}
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
