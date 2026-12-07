import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Ban, Copy, Download, ExternalLink, FileCheck2, FilePlus2, ShieldCheck, Upload } from 'lucide-react';
import { errorText, get, post } from '../../lib/api';
import { useAction, useInvalidate } from '../../lib/hooks';
import { timeAgo } from '../../lib/format';
import { copyText } from '../../lib/utils';
import type { Mailbox } from '../../lib/types';
import { Button } from '../../components/ui/button';
import { Checkbox, Field, Input, Select, Textarea } from '../../components/ui/form';
import { Alert, Badge, Card, EmptyState, PageHeader, PageSpinner, StatusPill } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../components/ui/overlay';

interface SignatureRequestSummary {
  id: number;
  envelopeId: string;
  title: string;
  message: string;
  senderName: string;
  senderEmail: string;
  signerName: string;
  signerEmail: string;
  status: 'pending' | 'viewed' | 'signed' | 'voided' | 'expired';
  storageBackend: 'r2_binding' | 'r2_s3' | 'd1';
  originalSha256: string;
  signedSha256: string | null;
  certificateSha256: string | null;
  signatureType: 'drawn' | 'typed' | null;
  signedAt: number | null;
  expiresAt: number | null;
  createdAt: number;
  signingUrl: string;
  pdfUrl: string;
  signedPdfUrl: string | null;
  threadId: number | null;
}

interface SignatureRequestDetail extends SignatureRequestSummary {
  auditEvents: Array<{
    id: number;
    eventType: string;
    actorName: string;
    actorEmail: string;
    ipAddress: string;
    userAgent: string;
    documentSha256: string;
    createdAt: number;
  }>;
}

function statusTone(status: SignatureRequestSummary['status']) {
  if (status === 'signed') return 'success';
  if (status === 'viewed') return 'primary';
  if (status === 'pending') return 'warning';
  return 'danger';
}

export default function EsignPage() {
  const [createMode, setCreateMode] = useState<'nda' | 'upload' | null>(null);
  const [inspectId, setInspectId] = useState<number | null>(null);
  const [voiding, setVoiding] = useState<SignatureRequestSummary | null>(null);

  const toast = useToast();
  const invalidate = useInvalidate();
  const { run, busy } = useAction();

  const q = useQuery({
    queryKey: ['esign', 'requests'],
    queryFn: () => get<{ requests: SignatureRequestSummary[]; r2Bound: boolean }>('/esign/requests'),
  });
  const mailboxesQ = useQuery({ queryKey: ['mailboxes'], queryFn: () => get<Mailbox[]>('/mailboxes') });

  const sendableMailboxes = (mailboxesQ.data ?? []).filter((m) => m.canSend);
  const requests = q.data?.requests ?? [];
  const r2Bound = q.data?.r2Bound ?? false;

  const refresh = () => invalidate(['esign', 'requests']);
  const absoluteUrl = (u: string) => (u.startsWith('http') ? u : `${window.location.origin}${u}`);

  return (
    <div className="h-full overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-5xl flex-col gap-5 px-5 py-6">
        <PageHeader
          title="E-Signatures & Audit Trail"
          description="Generate NDAs or upload PDFs, collect electronic signatures on /sign/..., and seal each document with a SHA-256 Certificate of Completion."
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={r2Bound ? 'success' : 'neutral'}>{r2Bound ? 'R2 binding active' : 'Hybrid storage'}</Badge>
              <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreateMode('upload')} disabled={!sendableMailboxes.length}>
                Upload PDF
              </Button>
              <Button variant="primary" size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreateMode('nda')} disabled={!sendableMailboxes.length}>
                New Mutual NDA
              </Button>
            </div>
          }
        />

        {q.isLoading ? (
          <PageSpinner />
        ) : requests.length === 0 ? (
          <Card>
            <EmptyState
              icon={<FileCheck2 />}
              title="No signature requests yet"
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <Button variant="primary" size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreateMode('nda')} disabled={!sendableMailboxes.length}>
                    Generate Mutual NDA
                  </Button>
                  <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreateMode('upload')} disabled={!sendableMailboxes.length}>
                    Upload PDF
                  </Button>
                </div>
              }
            >
              Generate an NDA here, upload a PDF, or ask the AI Assistant in any email thread to &ldquo;Draft an NDA &amp; signing link&rdquo;.
            </EmptyState>
          </Card>
        ) : (
          <div className="flex flex-col gap-3">
            {requests.map((r) => (
              <Card key={r.id} className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                <div className="min-w-60 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{r.title}</span>
                    <StatusPill tone={statusTone(r.status)}>{r.status}</StatusPill>
                    <Badge tone="neutral">{r.envelopeId}</Badge>
                    <Badge tone="neutral">{r.storageBackend === 'r2_binding' ? 'R2' : r.storageBackend === 'r2_s3' ? 'R2 S3' : 'D1'}</Badge>
                  </div>
                  <div className="text-xs text-muted">
                    Signer: <strong className="font-medium text-fg">{r.signerName}</strong> ({r.signerEmail}) · Created {timeAgo(r.createdAt)}
                    {r.signedAt ? ` · Signed ${timeAgo(r.signedAt)}` : ''}
                  </div>
                  <div className="truncate font-mono text-[11px] text-faint">
                    SHA-256: {(r.signedSha256 ?? r.originalSha256).slice(0, 32)}…
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="xs"
                    icon={<Copy className="h-3.5 w-3.5" />}
                    onClick={() => {
                      void copyText(absoluteUrl(r.signingUrl));
                      toast.success('Signing link copied');
                    }}
                  >
                    Copy link
                  </Button>
                  <a
                    href={r.signingUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Open
                  </a>
                  <a
                    href={`${r.signedPdfUrl ?? r.pdfUrl}&download=1`}
                    className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {r.signedPdfUrl ? 'Signed PDF' : 'PDF'}
                  </a>
                  <Button size="xs" icon={<ShieldCheck className="h-3.5 w-3.5" />} onClick={() => setInspectId(r.id)}>
                    Audit trail
                  </Button>
                  {(r.status === 'pending' || r.status === 'viewed') && (
                    <Button size="xs" variant="ghost" icon={<Ban className="h-3.5 w-3.5 text-danger" />} onClick={() => setVoiding(r)} aria-label="Void request" />
                  )}
                </div>
              </Card>
            ))}
          </div>
        )}

        {createMode && (
          <CreateEnvelopeDialog
            mode={createMode}
            mailboxes={sendableMailboxes}
            onClose={() => setCreateMode(null)}
            onCreated={(url, sent) => {
              setCreateMode(null);
              refresh();
              void copyText(absoluteUrl(url));
              toast.success(sent ? 'Envelope created, emailed, and signing link copied' : 'Envelope created and signing link copied');
            }}
          />
        )}

        {inspectId !== null && <AuditDetailDialog id={inspectId} onClose={() => setInspectId(null)} />}

        <ConfirmDialog
          open={Boolean(voiding)}
          danger
          icon={<Ban />}
          onClose={() => setVoiding(null)}
          title={`Void "${voiding?.title}"?`}
          confirmLabel="Void envelope"
          loading={busy === 'void-esign'}
          onConfirm={() =>
            voiding &&
            run(
              'void-esign',
              () =>
                post(`/esign/requests/${voiding.id}/void`).then(() => {
                  setVoiding(null);
                  refresh();
                }),
              'Signature request voided',
            )
          }
        >
          The signing link will immediately stop accepting signatures and a voided entry will be added to the audit trail.
        </ConfirmDialog>
      </div>
    </div>
  );
}

function CreateEnvelopeDialog({
  mode,
  mailboxes,
  onClose,
  onCreated,
}: {
  mode: 'nda' | 'upload';
  mailboxes: Mailbox[];
  onClose: () => void;
  onCreated: (signingUrl: string, emailSent: boolean) => void;
}) {
  const [mailboxId, setMailboxId] = useState<number>(mailboxes[0]?.id ?? 0);
  const [title, setTitle] = useState(mode === 'nda' ? '' : '');
  const [signerName, setSignerName] = useState('');
  const [signerEmail, setSignerEmail] = useState('');
  const [senderCompany, setSenderCompany] = useState('');
  const [counterpartyCompany, setCounterpartyCompany] = useState('');
  const [governingLaw, setGoverningLaw] = useState('State of Delaware, USA');
  const [termYears, setTermYears] = useState('2');
  const [purpose, setPurpose] = useState('');
  const [customTerms, setCustomTerms] = useState('');
  const [message, setMessage] = useState('');
  const [sendEmail, setSendEmail] = useState(true);
  const [pdfBase64, setPdfBase64] = useState('');
  const [fileName, setFileName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    if (!title) setTitle(file.name.replace(/\.pdf$/i, ''));
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setPdfBase64(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode === 'upload' && !pdfBase64) {
      setError('Please select a PDF file to upload.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await post<{ request: SignatureRequestDetail; emailSent: boolean }>('/esign/requests', {
        mailboxId,
        mode,
        title: title.trim() || undefined,
        signerName,
        signerEmail,
        senderCompany: senderCompany.trim() || undefined,
        counterpartyCompany: counterpartyCompany.trim() || undefined,
        governingLaw: governingLaw.trim() || undefined,
        termYears: Number(termYears) || 2,
        purpose: purpose.trim() || undefined,
        customTerms: customTerms.trim() || undefined,
        message: message.trim() || undefined,
        pdfBase64: mode === 'upload' ? pdfBase64 : undefined,
        sendEmail,
      });
      onCreated(res.request.signingUrl, res.emailSent);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      title={mode === 'nda' ? 'Generate Mutual NDA & Signing Link' : 'Upload PDF for Electronic Signature'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="esign-create-form" loading={busy}>
            {sendEmail ? 'Create & Email Signing Link' : 'Create Signing Link'}
          </Button>
        </>
      }
    >
      <form id="esign-create-form" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="grid gap-3.5 sm:grid-cols-2">
          <Field label="Sender mailbox">
            <Select value={mailboxId} onChange={(e) => setMailboxId(Number(e.target.value))}>
              {mailboxes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.address}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Document title" hint={mode === 'nda' ? 'Optional — defaults to Mutual NDA — Counterparty.' : undefined}>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={mode === 'nda' ? 'Mutual NDA — Acme Corp' : 'Consulting Agreement'} />
          </Field>
          <Field label="Signer full name">
            <Input value={signerName} onChange={(e) => setSignerName(e.target.value)} placeholder="Alex Rivera" required />
          </Field>
          <Field label="Signer email">
            <Input type="email" value={signerEmail} onChange={(e) => setSignerEmail(e.target.value)} placeholder="alex@acme.com" required />
          </Field>

          {mode === 'upload' ? (
            <Field label="PDF document" className="sm:col-span-2" hint="Up to 10 MB on R2. Original SHA-256 hash is computed immediately.">
              <input
                type="file"
                accept="application/pdf,.pdf"
                onChange={handleFile}
                required
                className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-xs text-fg file:mr-3 file:rounded-md file:border-0 file:bg-primary-soft file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-primary-text"
              />
              {fileName && <div className="mt-1 text-xs text-muted">Selected: {fileName}</div>}
            </Field>
          ) : (
            <>
              <Field label="Your company (optional)">
                <Input value={senderCompany} onChange={(e) => setSenderCompany(e.target.value)} placeholder="Your LLC / Inc." />
              </Field>
              <Field label="Counterparty company (optional)">
                <Input value={counterpartyCompany} onChange={(e) => setCounterpartyCompany(e.target.value)} placeholder="Acme Corp" />
              </Field>
              <Field label="Governing law">
                <Input value={governingLaw} onChange={(e) => setGoverningLaw(e.target.value)} />
              </Field>
              <Field label="Term (years)">
                <Select value={termYears} onChange={(e) => setTermYears(e.target.value)}>
                  {[1, 2, 3, 5].map((y) => (
                    <option key={y} value={y}>
                      {y} year{y === 1 ? '' : 's'}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Purpose (optional)" className="sm:col-span-2">
                <Input value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="Evaluating a potential product partnership or integration" />
              </Field>
              <Field label="Additional terms (optional)" className="sm:col-span-2">
                <Textarea rows={2} value={customTerms} onChange={(e) => setCustomTerms(e.target.value)} placeholder="Optional custom clauses appended to the NDA." />
              </Field>
            </>
          )}

          <Field label="Note to signer (optional)" className="sm:col-span-2">
            <Textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Please review and sign before our kickoff call." />
          </Field>
        </div>

        <Checkbox
          checked={sendEmail}
          onChange={setSendEmail}
          label="Email signing link to signer immediately"
          hint="Uncheck if you just want to generate and copy the /sign/... link."
        />
      </form>
    </Dialog>
  );
}

function AuditDetailDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const q = useQuery({ queryKey: ['esign', 'request', id], queryFn: () => get<SignatureRequestDetail>(`/esign/requests/${id}`) });
  const d = q.data;

  return (
    <Dialog open size="lg" onClose={onClose} title={d ? `Audit Trail — ${d.envelopeId}` : 'Audit Trail'} footer={<Button onClick={onClose}>Close</Button>}>
      {q.isLoading || !d ? (
        <PageSpinner />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold">{d.title}</div>
              <div className="text-xs text-muted">
                {d.senderName} ({d.senderEmail}) → {d.signerName} ({d.signerEmail})
              </div>
            </div>
            <StatusPill tone={statusTone(d.status)}>{d.status}</StatusPill>
          </div>

          <div className="space-y-2 rounded-xl border border-border bg-surface-2/60 p-3.5 text-xs">
            <div>
              <span className="font-semibold text-muted">Original PDF SHA-256: </span>
              <span className="break-all font-mono text-[11px]">{d.originalSha256}</span>
            </div>
            {d.signedSha256 && (
              <div>
                <span className="font-semibold text-muted">Signed &amp; Certified PDF SHA-256: </span>
                <span className="break-all font-mono text-[11px]">{d.signedSha256}</span>
              </div>
            )}
            {d.certificateSha256 && (
              <div>
                <span className="font-semibold text-muted">Audit Record SHA-256: </span>
                <span className="break-all font-mono text-[11px]">{d.certificateSha256}</span>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <div className="text-xs font-semibold text-muted uppercase">Chronological Events</div>
            <div className="divide-y divide-border rounded-xl border border-border">
              {d.auditEvents.map((ev) => (
                <div key={ev.id} className="space-y-0.5 px-3.5 py-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold uppercase text-fg">{ev.eventType}</span>
                    <span className="font-mono text-[11px] text-faint">{new Date(ev.createdAt).toISOString()}</span>
                  </div>
                  <div className="text-muted">
                    {ev.actorName} ({ev.actorEmail}) {ev.ipAddress ? `· IP ${ev.ipAddress}` : ''}
                  </div>
                  <div className="truncate font-mono text-[10.5px] text-faint">doc sha256: {ev.documentSha256}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </Dialog>
  );
}
