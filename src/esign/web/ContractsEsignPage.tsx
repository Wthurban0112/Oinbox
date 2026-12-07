import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Calendar,
  Copy,
  Download,
  ExternalLink,
  FileCheck2,
  FilePlus2,
  MousePointerClick,
  PenTool,
  Send,
  ShieldCheck,
  Trash2,
  Type,
  Upload,
} from 'lucide-react';
import { del, errorText, get, patch, post } from '../../web/lib/api';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import { timeAgo } from '../../web/lib/format';
import { copyText } from '../../web/lib/utils';
import type { Mailbox } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Checkbox, Field, Input, Select, Textarea } from '../../web/components/ui/form';
import { Alert, Badge, Card, EmptyState, PageHeader, PageSpinner, StatusPill } from '../../web/components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../web/components/ui/overlay';
import type { SignatureField, SignatureFieldType, SignatureRequest, SignatureTemplate } from '../shared/types';
import { PdfCanvasViewer } from './PdfCanvasViewer';

function statusTone(status: SignatureRequest['status']) {
  if (status === 'completed') return 'success';
  if (status === 'viewed') return 'primary';
  if (status === 'pending') return 'warning';
  return 'danger';
}

export default function ContractsEsignPage() {
  const [tab, setTab] = useState<'requests' | 'templates'>('requests');
  const [creatingTemplate, setCreatingTemplate] = useState<'upload' | 'starter_nda' | null>(null);
  const [editingTemplate, setEditingTemplate] = useState<SignatureTemplate | null>(null);
  const [deletingTemplate, setDeletingTemplate] = useState<SignatureTemplate | null>(null);
  const [sendingForTemplate, setSendingForTemplate] = useState<SignatureTemplate | 'pick' | null>(null);
  const [inspectingRequest, setInspectingRequest] = useState<SignatureRequest | null>(null);

  const toast = useToast();
  const invalidate = useInvalidate();
  const { run, busy } = useAction();

  const templatesQ = useQuery({
    queryKey: ['esign', 'templates'],
    queryFn: () => get<{ templates: SignatureTemplate[]; r2Bound: boolean }>('/esign/templates'),
  });
  const requestsQ = useQuery({
    queryKey: ['esign', 'requests'],
    queryFn: () => get<{ requests: SignatureRequest[]; r2Bound: boolean }>('/esign/requests'),
  });
  const mailboxesQ = useQuery({ queryKey: ['mailboxes'], queryFn: () => get<Mailbox[]>('/mailboxes') });

  const templates = templatesQ.data?.templates ?? [];
  const requests = requestsQ.data?.requests ?? [];
  const r2Bound = templatesQ.data?.r2Bound ?? requestsQ.data?.r2Bound ?? false;
  const sendableMailboxes = (mailboxesQ.data ?? []).filter((m) => m.canSend);

  const refresh = () => invalidate(['esign', 'templates'], ['esign', 'requests']);
  const absoluteUrl = (u: string) => (u.startsWith('http') ? u : `${window.location.origin}${u}`);

  return (
    <div className="h-full overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-6xl flex-col gap-5 px-5 py-6">
        <PageHeader
          title="Contracts & E-Sign"
          description="Upload PDFs, place Signature/Initials/Date/Text fields on exact coordinates, send /sign/... links, and seal documents with a SHA-256 Audit Certificate."
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={r2Bound ? 'success' : 'neutral'}>{r2Bound ? 'R2 DOCS_BUCKET active' : 'D1 fallback (≤1.5 MB)'}</Badge>
              <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreatingTemplate('upload')} disabled={!sendableMailboxes.length}>
                Upload PDF Template
              </Button>
              <Button size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_nda')} disabled={!sendableMailboxes.length}>
                Starter NDA
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<Send className="h-4 w-4" />}
                onClick={() => setSendingForTemplate('pick')}
                disabled={!templates.length || !sendableMailboxes.length}
              >
                Send for Signature
              </Button>
            </div>
          }
        />

        <div className="flex items-center gap-1.5 border-b border-border pb-3">
          <button
            type="button"
            onClick={() => setTab('requests')}
            className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${tab === 'requests' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'}`}
          >
            Send &amp; Track Requests ({requests.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('templates')}
            className={`rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${tab === 'templates' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'}`}
          >
            PDF Templates ({templates.length})
          </button>
        </div>

        {tab === 'requests' ? (
          requestsQ.isLoading ? (
            <PageSpinner />
          ) : requests.length === 0 ? (
            <Card>
              <EmptyState
                icon={<FileCheck2 />}
                title="No signature requests yet"
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    {templates.length > 0 ? (
                      <Button variant="primary" size="sm" icon={<Send className="h-4 w-4" />} onClick={() => setSendingForTemplate('pick')}>
                        Send a Contract
                      </Button>
                    ) : (
                      <>
                        <Button variant="primary" size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_nda')} disabled={!sendableMailboxes.length}>
                          Create Starter NDA Template
                        </Button>
                        <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreatingTemplate('upload')} disabled={!sendableMailboxes.length}>
                          Upload PDF
                        </Button>
                      </>
                    )}
                  </div>
                }
              >
                Upload a contract template, place your signature fields, or ask the AI Assistant in Mail to &ldquo;Draft an NDA reply&rdquo;.
              </EmptyState>
            </Card>
          ) : (
            <div className="flex flex-col gap-3">
              {requests.map((r) => (
                <Card key={r.id} className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                  <div className="min-w-60 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold">{r.templateTitle}</span>
                      <StatusPill tone={statusTone(r.status)}>{r.status}</StatusPill>
                      <Badge tone="neutral">DOC-{r.id}</Badge>
                    </div>
                    <div className="text-xs text-muted">
                      Signer: <strong className="font-medium text-fg">{r.signerName}</strong> ({r.signerEmail}) · From {r.senderEmail} · Created {timeAgo(r.createdAt)}
                      {r.viewedAt ? ` · Viewed ${timeAgo(r.viewedAt)}` : ''}
                      {r.completedAt ? ` · Completed ${timeAgo(r.completedAt)}` : ''}
                    </div>
                    {r.documentHashSha256 && <div className="truncate font-mono text-[11px] text-faint">SHA-256: {r.documentHashSha256}</div>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="xs"
                      icon={<Copy className="h-3.5 w-3.5" />}
                      onClick={() => {
                        void copyText(absoluteUrl(r.signingPath));
                        toast.success('Signing link copied');
                      }}
                    >
                      Copy link
                    </Button>
                    <a
                      href={r.signingPath}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Open
                    </a>
                    {r.signedPdfUrl ? (
                      <a
                        href={`${r.signedPdfUrl}&download=1`}
                        className="inline-flex h-7 items-center gap-1.5 rounded-[7px] bg-primary px-2.5 text-xs font-medium text-white shadow-card hover:opacity-90"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Sealed PDF
                      </a>
                    ) : (
                      <a
                        href={`${r.originalPdfUrl}&download=1`}
                        className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-surface px-2.5 text-xs font-medium text-fg shadow-card hover:border-border-strong"
                      >
                        <Download className="h-3.5 w-3.5" />
                        PDF
                      </a>
                    )}
                    <Button size="xs" icon={<ShieldCheck className="h-3.5 w-3.5" />} onClick={() => setInspectingRequest(r)}>
                      Audit Trail
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          )
        ) : templatesQ.isLoading ? (
          <PageSpinner />
        ) : templates.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Upload />}
              title="No PDF templates yet"
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <Button variant="primary" size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreatingTemplate('upload')} disabled={!sendableMailboxes.length}>
                    Upload PDF Template
                  </Button>
                  <Button size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_nda')} disabled={!sendableMailboxes.length}>
                    Create Starter Mutual NDA
                  </Button>
                </div>
              }
            >
              Upload any contract PDF (Mutual NDA, Service Agreement) and place Signature, Initials, Date, and Text fields visually.
            </EmptyState>
          </Card>
        ) : (
          <div className="grid gap-3.5 sm:grid-cols-2">
            {templates.map((tpl) => (
              <Card key={tpl.id} className="flex flex-col gap-3 p-5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold">{tpl.title}</h3>
                    <div className="mt-0.5 text-xs text-muted">Mailbox: {tpl.mailboxAddress}</div>
                  </div>
                  <Badge tone="neutral">{tpl.storageKind === 'r2' ? 'R2' : tpl.storageKind === 'r2_s3' ? 'R2 S3' : 'D1'}</Badge>
                </div>
                {tpl.description && <p className="line-clamp-2 text-xs text-muted">{tpl.description}</p>}
                <div className="flex flex-wrap gap-2 text-xs text-muted">
                  <Badge tone="primary">{tpl.fields.length} field{tpl.fields.length === 1 ? '' : 's'}</Badge>
                  <Badge tone="neutral">{tpl.requestCount} sent</Badge>
                </div>
                <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-border pt-3">
                  <Button size="xs" icon={<MousePointerClick className="h-3.5 w-3.5" />} onClick={() => setEditingTemplate(tpl)}>
                    Place Fields
                  </Button>
                  <Button size="xs" variant="primary" icon={<Send className="h-3.5 w-3.5" />} onClick={() => setSendingForTemplate(tpl)}>
                    Send
                  </Button>
                  <div className="flex-1" />
                  <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5 text-danger" />} onClick={() => setDeletingTemplate(tpl)} aria-label="Delete template" />
                </div>
              </Card>
            ))}
          </div>
        )}

        {creatingTemplate && (
          <CreateTemplateDialog
            mode={creatingTemplate}
            mailboxes={sendableMailboxes}
            onClose={() => setCreatingTemplate(null)}
            onCreated={(tpl) => {
              setCreatingTemplate(null);
              refresh();
              setTab('templates');
              setEditingTemplate(tpl);
              toast.success('Template saved — click any page to adjust fields');
            }}
          />
        )}

        {editingTemplate && (
          <TemplateFieldEditorDialog
            template={editingTemplate}
            onClose={() => setEditingTemplate(null)}
            onSaved={() => {
              setEditingTemplate(null);
              refresh();
              toast.success('Template fields saved');
            }}
          />
        )}

        {sendingForTemplate && (
          <SendRequestDialog
            templates={templates}
            initialTemplateId={sendingForTemplate === 'pick' ? templates[0]?.id ?? 0 : sendingForTemplate.id}
            mailboxes={sendableMailboxes}
            onClose={() => setSendingForTemplate(null)}
            onCreated={(req, emailed) => {
              setSendingForTemplate(null);
              setTab('requests');
              refresh();
              void copyText(absoluteUrl(req.signingPath));
              toast.success(emailed ? 'Signing request emailed & link copied' : 'Signing link created & copied');
            }}
          />
        )}

        {inspectingRequest && <AuditModal request={inspectingRequest} onClose={() => setInspectingRequest(null)} />}

        <ConfirmDialog
          open={Boolean(deletingTemplate)}
          danger
          icon={<Trash2 />}
          onClose={() => setDeletingTemplate(null)}
          title={`Delete template "${deletingTemplate?.title}"?`}
          confirmLabel="Delete"
          loading={busy === 'del-tpl'}
          onConfirm={() =>
            deletingTemplate &&
            run(
              'del-tpl',
              () =>
                del(`/esign/templates/${deletingTemplate.id}`).then(() => {
                  setDeletingTemplate(null);
                  refresh();
                }),
              'Template deleted',
            )
          }
        >
          This deletes the template PDF and any linked signature requests.
        </ConfirmDialog>
      </div>
    </div>
  );
}

function CreateTemplateDialog({
  mode,
  mailboxes,
  onClose,
  onCreated,
}: {
  mode: 'upload' | 'starter_nda';
  mailboxes: Mailbox[];
  onClose: () => void;
  onCreated: (tpl: SignatureTemplate) => void;
}) {
  const [mailboxId, setMailboxId] = useState<number>(mailboxes[0]?.id ?? 0);
  const [title, setTitle] = useState(mode === 'starter_nda' ? 'Mutual Non-Disclosure Agreement' : '');
  const [description, setDescription] = useState('');
  const [governingLaw, setGoverningLaw] = useState('State of Delaware, USA');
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
      setError('Please choose a PDF file to upload.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const tpl = await post<SignatureTemplate>('/esign/templates', {
        mailboxId,
        title,
        description,
        mode,
        pdfBase64: mode === 'upload' ? pdfBase64 : undefined,
        governingLaw: mode === 'starter_nda' ? governingLaw : undefined,
      });
      onCreated(tpl);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={mode === 'upload' ? 'Upload PDF Contract Template' : 'Create Starter Mutual NDA Template'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="create-tpl-form" loading={busy}>
            Create &amp; Place Fields
          </Button>
        </>
      }
    >
      <form id="create-tpl-form" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Business mailbox">
          <Select value={mailboxId} onChange={(e) => setMailboxId(Number(e.target.value))}>
            {mailboxes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.address}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Template title">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Mutual NDA / Master Service Agreement" required />
        </Field>
        <Field label="Description (optional)">
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Standard mutual confidentiality agreement for new leads." />
        </Field>
        {mode === 'upload' ? (
          <Field label="PDF file" hint="Stored in R2 DOCS_BUCKET (or safely in D1 up to 1.5 MB if R2 is not bound yet).">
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
          <Field label="Governing law">
            <Input value={governingLaw} onChange={(e) => setGoverningLaw(e.target.value)} />
          </Field>
        )}
      </form>
    </Dialog>
  );
}

function TemplateFieldEditorDialog({
  template,
  onClose,
  onSaved,
}: {
  template: SignatureTemplate;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [fields, setFields] = useState<SignatureField[]>(template.fields);
  const [activeTool, setActiveTool] = useState<SignatureFieldType | null>('signature');
  const [selectedId, setSelectedId] = useState<string | null>(template.fields[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const selected = fields.find((f) => f.id === selectedId) ?? null;

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await patch(`/esign/templates/${template.id}`, { fields });
      onSaved();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const tools: Array<{ type: SignatureFieldType; label: string; icon: typeof PenTool }> = [
    { type: 'signature', label: 'Signature', icon: PenTool },
    { type: 'initials', label: 'Initials', icon: PenTool },
    { type: 'date', label: 'Date', icon: Calendar },
    { type: 'text', label: 'Text', icon: Type },
  ];

  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      title={`Field Editor — ${template.title}`}
      description="Pick a field type below, click anywhere on a PDF page to place it, and drag fields to reposition."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={save}>
            Save {fields.length} Field{fields.length === 1 ? '' : 's'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {error && <Alert tone="danger">{error}</Alert>}

        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface-2/60 p-2.5">
          <span className="text-xs font-semibold text-muted">Click page to place:</span>
          {tools.map(({ type, label, icon: Icon }) => (
            <button
              key={type}
              type="button"
              onClick={() => setActiveTool(activeTool === type ? null : type)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
                activeTool === type ? 'border-primary bg-primary text-white' : 'border-border bg-surface text-fg hover:border-border-strong'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>

        {selected && (
          <div className="grid items-end gap-3 rounded-xl border border-border bg-surface p-3 sm:grid-cols-[1fr_110px_110px_auto]">
            <Field label="Selected field label">
              <Input
                value={selected.label}
                onChange={(e) => setFields((prev) => prev.map((f) => (f.id === selected.id ? { ...f, label: e.target.value } : f)))}
                className="h-8 text-xs"
              />
            </Field>
            <Field label="Width (%)">
              <Input
                type="number"
                min={8}
                max={90}
                value={Math.round(selected.width * 100)}
                onChange={(e) => {
                  const w = Math.max(0.08, Math.min(0.9, (Number(e.target.value) || 20) / 100));
                  setFields((prev) => prev.map((f) => (f.id === selected.id ? { ...f, width: Number(w.toFixed(3)) } : f)));
                }}
                className="h-8 text-xs"
              />
            </Field>
            <Field label="Height (%)">
              <Input
                type="number"
                min={2}
                max={30}
                value={Math.round(selected.height * 100)}
                onChange={(e) => {
                  const h = Math.max(0.02, Math.min(0.3, (Number(e.target.value) || 5) / 100));
                  setFields((prev) => prev.map((f) => (f.id === selected.id ? { ...f, height: Number(h.toFixed(3)) } : f)));
                }}
                className="h-8 text-xs"
              />
            </Field>
            <div className="pb-1">
              <Checkbox
                checked={selected.required}
                onChange={(required) => setFields((prev) => prev.map((f) => (f.id === selected.id ? { ...f, required } : f)))}
                label="Required"
              />
            </div>
          </div>
        )}

        <div className="max-h-[55vh] overflow-y-auto rounded-xl border border-border">
          <PdfCanvasViewer
            pdfUrl={template.pdfUrl}
            fields={fields}
            mode="builder"
            activeTool={activeTool}
            selectedFieldId={selectedId}
            onSelectField={setSelectedId}
            onFieldsChange={setFields}
          />
        </div>
      </div>
    </Dialog>
  );
}

function SendRequestDialog({
  templates,
  initialTemplateId,
  mailboxes,
  onClose,
  onCreated,
}: {
  templates: SignatureTemplate[];
  initialTemplateId: number;
  mailboxes: Mailbox[];
  onClose: () => void;
  onCreated: (req: SignatureRequest, emailSent: boolean) => void;
}) {
  const [templateId, setTemplateId] = useState<number>(initialTemplateId);
  const selectedTpl = templates.find((t) => t.id === templateId) ?? templates[0];
  const [mailboxId, setMailboxId] = useState<number>(selectedTpl?.mailboxId ?? mailboxes[0]?.id ?? 0);
  const [signerName, setSignerName] = useState('');
  const [signerEmail, setSignerEmail] = useState('');
  const [message, setMessage] = useState('');
  const [sendEmail, setSendEmail] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await post<{ request: SignatureRequest; emailSent: boolean }>('/esign/requests', {
        templateId,
        mailboxId,
        signerName,
        signerEmail,
        message: message.trim() || undefined,
        sendEmail,
      });
      onCreated(res.request, res.emailSent);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Send Signature Request"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="send-req-form" loading={busy}>
            {sendEmail ? 'Create & Email Signing Link' : 'Generate Signing Link'}
          </Button>
        </>
      }
    >
      <form id="send-req-form" onSubmit={submit} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        <Field label="Contract template">
          <Select value={templateId} onChange={(e) => setTemplateId(Number(e.target.value))}>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title} ({t.fields.length} fields)
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Send from business mailbox">
          <Select value={mailboxId} onChange={(e) => setMailboxId(Number(e.target.value))}>
            {mailboxes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.address}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Signer name">
            <Input value={signerName} onChange={(e) => setSignerName(e.target.value)} placeholder="Alex Rivera" required />
          </Field>
          <Field label="Signer email">
            <Input type="email" value={signerEmail} onChange={(e) => setSignerEmail(e.target.value)} placeholder="alex@acme.com" required />
          </Field>
        </div>
        <Field label="Message (optional)">
          <Textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Please review and sign before our kickoff call." />
        </Field>
        <Checkbox
          checked={sendEmail}
          onChange={setSendEmail}
          label="Email signing link to recipient now"
          hint="Uncheck to just generate and copy the /sign/... link."
        />
      </form>
    </Dialog>
  );
}

function AuditModal({ request: r, onClose }: { request: SignatureRequest; onClose: () => void }) {
  return (
    <Dialog open size="lg" onClose={onClose} title={`Audit Trail — DOC-${r.id}`} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-sm font-semibold">{r.templateTitle}</div>
            <div className="text-xs text-muted">
              {r.senderName} ({r.senderEmail}) → {r.signerName} ({r.signerEmail})
            </div>
          </div>
          <StatusPill tone={statusTone(r.status)}>{r.status}</StatusPill>
        </div>

        {r.documentHashSha256 && (
          <div className="rounded-xl border border-border bg-surface-2/60 p-3 text-xs">
            <div className="font-semibold text-muted">Finalized Sealed PDF SHA-256</div>
            <div className="mt-1 break-all font-mono text-[11px]">{r.documentHashSha256}</div>
          </div>
        )}

        <div className="divide-y divide-border rounded-xl border border-border">
          {r.auditLog.map((ev, i) => (
            <div key={`${ev.event}-${i}`} className="space-y-0.5 px-3.5 py-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold uppercase text-fg">{ev.event}</span>
                <span className="font-mono text-[11px] text-faint">{ev.timestampUtc}</span>
              </div>
              <div className="text-muted">
                {ev.actorName} ({ev.actorEmail}) {ev.ipAddress ? `· IP ${ev.ipAddress}` : ''}
              </div>
              {ev.userAgent && <div className="truncate font-mono text-[10.5px] text-faint">{ev.userAgent}</div>}
              {ev.note && <div className="text-muted">{ev.note}</div>}
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}
