import { useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useParams } from 'react-router';
import { CheckCircle2, Download, Eraser, ExternalLink, FileCheck2, Lock, PenTool, ShieldCheck, Type, XCircle } from 'lucide-react';
import { errorText, get, post } from '../../lib/api';
import { Button } from '../../components/ui/button';
import { Checkbox, Field, Input } from '../../components/ui/form';
import { Alert, Badge, Card, PageSpinner, StatusPill } from '../../components/ui/misc';
import { LogoMark } from '../../components/Logo';

interface PublicSigningView {
  envelopeId: string;
  title: string;
  message: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  status: 'pending' | 'viewed' | 'signed' | 'voided' | 'expired';
  originalSha256: string;
  signedSha256: string | null;
  certificateSha256: string | null;
  signedAt: number | null;
  expiresAt: number | null;
  pdfUrl: string;
  instanceName: string;
  auditEvents: Array<{
    eventType: string;
    actorName: string;
    actorEmail: string;
    ipAddress: string;
    documentSha256: string;
    createdAt: number;
  }>;
}

interface SignedResult {
  envelopeId: string;
  status: 'signed';
  signedAt: number;
  originalSha256: string;
  signedSha256: string;
  certificateSha256: string;
  downloadUrl: string;
  emailSent: boolean;
}

function SignaturePad({ onChange }: { onChange: (dataUrl: string) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const hasInk = useRef(false);

  const getPoint = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const onDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.setPointerCapture(e.pointerId);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    drawing.current = true;
    const pt = getPoint(e);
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
    const pt = getPoint(e);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    hasInk.current = true;
  };

  const onUp = () => {
    if (!drawing.current) return;
    drawing.current = false;
    const canvas = canvasRef.current;
    if (canvas && hasInk.current) {
      onChange(canvas.toDataURL('image/png'));
    }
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
          width={560}
          height={160}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerLeave={onUp}
          className="h-32 w-full cursor-crosshair touch-none"
        />
        <div className="pointer-events-none absolute right-4 bottom-3 left-4 border-b border-dashed border-slate-300" />
      </div>
      <div className="flex items-center justify-between text-xs text-muted">
        <span>Draw your signature above</span>
        <button type="button" onClick={clear} className="inline-flex items-center gap-1 font-medium text-muted hover:text-fg">
          <Eraser className="h-3.5 w-3.5" />
          Clear
        </button>
      </div>
    </div>
  );
}

export default function PublicSignPage() {
  const { token = '' } = useParams();
  const [doc, setDoc] = useState<PublicSigningView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [signerName, setSignerName] = useState('');
  const [sigMode, setSigMode] = useState<'drawn' | 'typed'>('drawn');
  const [drawnDataUrl, setDrawnDataUrl] = useState('');
  const [typedSignature, setTypedSignature] = useState('');
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [completed, setCompleted] = useState<SignedResult | null>(null);
  const [pdfVersion, setPdfVersion] = useState(0);

  const loadEnvelope = async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await get<PublicSigningView>(`/public/sign/${encodeURIComponent(token)}`);
      setDoc(data);
      setSignerName((prev) => prev || data.signerName);
      setTypedSignature((prev) => prev || data.signerName);
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadEnvelope();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const handleSign = async (e: FormEvent) => {
    e.preventDefault();
    const signatureData = sigMode === 'drawn' ? drawnDataUrl : typedSignature.trim();
    if (!signatureData) {
      setSubmitError(sigMode === 'drawn' ? 'Please draw your signature in the box above.' : 'Please type your signature.');
      return;
    }
    setSubmitting(true);
    setSubmitError('');
    try {
      const res = await post<SignedResult>(`/public/sign/${encodeURIComponent(token)}`, {
        signerName: signerName.trim(),
        signatureType: sigMode,
        signatureData,
        consentAccepted: consent,
      });
      setCompleted(res);
      setPdfVersion((v) => v + 1);
      await loadEnvelope();
    } catch (err) {
      setSubmitError(errorText(err));
    } finally {
      setSubmitting(false);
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
          <h1 className="text-base font-semibold">Signing link unavailable</h1>
          <p className="mt-1 text-sm text-muted">{loadError || 'This e-signature request could not be found.'}</p>
        </Card>
      </div>
    );
  }

  const pdfSrc = `${doc.pdfUrl}?v=${pdfVersion}`;
  const isSigned = doc.status === 'signed' || Boolean(completed);
  const canSign = doc.status === 'pending' || doc.status === 'viewed';

  return (
    <div className="min-h-screen bg-bg">
      <header className="border-b border-border bg-surface px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <LogoMark size={22} />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{doc.title}</div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                <span className="font-mono">{doc.envelopeId}</span>
                <span>·</span>
                <span>From {doc.senderName}</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <StatusPill tone={isSigned ? 'success' : doc.status === 'voided' || doc.status === 'expired' ? 'danger' : 'warning'}>
              {isSigned ? 'Signed & Certified' : doc.status === 'voided' ? 'Voided' : doc.status === 'expired' ? 'Expired' : 'Awaiting signature'}
            </StatusPill>
            <a
              href={`${doc.pdfUrl}?download=1&v=${pdfVersion}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-medium text-fg shadow-card hover:border-border-strong"
            >
              <Download className="h-3.5 w-3.5" />
              {isSigned ? 'Download Signed PDF' : 'Download PDF'}
            </a>
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-6xl gap-5 p-4 sm:p-6 lg:grid-cols-[1fr_380px]">
        {/* PDF preview */}
        <Card className="flex min-h-[560px] flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-border px-4 py-2.5 text-xs text-muted">
            <span className="flex items-center gap-1.5 font-medium text-fg">
              <FileCheck2 className="h-4 w-4 text-primary-text" />
              {isSigned ? 'Signed Document & SHA-256 Certificate of Completion' : 'Document Preview'}
            </span>
            <a href={pdfSrc} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary-text hover:underline">
              Open in new tab <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <iframe title={doc.title} src={pdfSrc} className="h-[640px] w-full flex-1 bg-slate-100" />
        </Card>

        {/* Right rail: Signing panel OR Sealed Audit Summary */}
        <div className="space-y-4">
          {isSigned ? (
            <Card className="space-y-4 p-5">
              <div className="flex items-start gap-3">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-success-soft text-success">
                  <CheckCircle2 className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold">Document Signed &amp; Sealed</h2>
                  <p className="mt-0.5 text-xs text-muted">
                    {completed?.emailSent
                      ? 'The signed PDF with the appended SHA-256 Certificate of Completion has been emailed to both parties.'
                      : 'The signature and SHA-256 Certificate of Completion are permanently embedded in the PDF.'}
                  </p>
                </div>
              </div>

              <div className="space-y-2 rounded-lg border border-border bg-surface-2/60 p-3 text-xs">
                <div>
                  <div className="font-medium text-muted">Original PDF SHA-256</div>
                  <div className="mt-0.5 break-all font-mono text-[11px] text-fg">{doc.originalSha256}</div>
                </div>
                {(doc.signedSha256 || completed?.signedSha256) && (
                  <div>
                    <div className="font-medium text-muted">Signed &amp; Certified PDF SHA-256</div>
                    <div className="mt-0.5 break-all font-mono text-[11px] text-fg">{doc.signedSha256 || completed?.signedSha256}</div>
                  </div>
                )}
                {(doc.certificateSha256 || completed?.certificateSha256) && (
                  <div>
                    <div className="font-medium text-muted">Audit Record SHA-256</div>
                    <div className="mt-0.5 break-all font-mono text-[11px] text-fg">{doc.certificateSha256 || completed?.certificateSha256}</div>
                  </div>
                )}
              </div>

              <a
                href={`${doc.pdfUrl}?download=1&v=${pdfVersion}`}
                className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white shadow-card hover:opacity-90"
              >
                <Download className="h-4 w-4" />
                Download Signed PDF &amp; Certificate
              </a>
            </Card>
          ) : canSign ? (
            <Card className="p-5">
              <form onSubmit={handleSign} className="space-y-4">
                <div>
                  <h2 className="text-base font-semibold">Sign this document</h2>
                  <p className="mt-0.5 text-xs text-muted">
                    Requested for <strong>{doc.signerName}</strong> ({doc.signerEmail})
                  </p>
                </div>

                {doc.message && <Alert tone="neutral">{doc.message}</Alert>}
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
                      Draw
                    </button>
                    <button
                      type="button"
                      onClick={() => setSigMode('typed')}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                        sigMode === 'typed' ? 'border-primary bg-primary-soft text-primary-text' : 'border-border text-muted hover:text-fg'
                      }`}
                    >
                      <Type className="h-3.5 w-3.5" />
                      Type
                    </button>
                  </div>

                  {sigMode === 'drawn' ? (
                    <SignaturePad onChange={setDrawnDataUrl} />
                  ) : (
                    <div className="space-y-2">
                      <Input value={typedSignature} onChange={(e) => setTypedSignature(e.target.value)} placeholder="Type your full name" required />
                      <div className="flex h-20 items-center justify-center rounded-xl border border-border bg-white px-4 font-serif text-2xl italic text-slate-900">
                        {typedSignature || 'Your Signature'}
                      </div>
                    </div>
                  )}
                </div>

                <Checkbox
                  checked={consent}
                  onChange={setConsent}
                  label="I agree to sign this document electronically"
                  hint="Your signature, UTC timestamp, IP address, and SHA-256 document hash will be recorded in the Certificate of Completion."
                />

                <Button type="submit" variant="primary" className="w-full" loading={submitting} disabled={!consent}>
                  Sign &amp; Seal Document
                </Button>

                <div className="flex items-center justify-center gap-1.5 text-[11px] text-faint">
                  <Lock className="h-3 w-3" />
                  SHA-256 tamper-evident audit certificate
                </div>
              </form>
            </Card>
          ) : (
            <Card className="p-5">
              <Alert tone="danger" title={`Document is ${doc.status}`}>
                This signature request is no longer active and cannot be signed.
              </Alert>
            </Card>
          )}

          {/* Cryptographic audit timeline */}
          <Card className="p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-semibold">
                <ShieldCheck className="h-4 w-4 text-primary-text" />
                Audit Trail
              </span>
              <Badge tone="neutral">{doc.auditEvents.length} events</Badge>
            </div>
            <div className="space-y-2.5 text-xs">
              {doc.auditEvents.map((ev, i) => (
                <div key={`${ev.eventType}-${i}`} className="border-l-2 border-border pl-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold uppercase text-fg">{ev.eventType}</span>
                    <span className="font-mono text-[10.5px] text-faint">{new Date(ev.createdAt).toISOString().replace('T', ' ').slice(0, 19)}Z</span>
                  </div>
                  <div className="text-muted">
                    {ev.actorName} ({ev.actorEmail})
                  </div>
                  {ev.ipAddress && <div className="font-mono text-[10.5px] text-faint">IP: {ev.ipAddress}</div>}
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
