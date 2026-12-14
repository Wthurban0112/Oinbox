import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Calendar,
  Copy,
  Download,
  ExternalLink,
  FileCheck2,
  FilePlus2,
  Link2,
  Mail,
  MousePointerClick,
  Paperclip,
  PenTool,
  Send,
  ShieldCheck,
  Trash2,
  Type,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { del, errorText, get, patch, post } from '../../web/lib/api';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import { timeAgo } from '../../web/lib/format';
import { copyText } from '../../web/lib/utils';
import type { Mailbox } from '../../web/lib/types';
import type { BookingEventType } from '../../booking/shared/types';
import { Button } from '../../web/components/ui/button';
import { Checkbox, Field, Input, Select, Textarea } from '../../web/components/ui/form';
import { Alert, Badge, Card, EmptyState, PageHeader, PageSpinner, StatusPill } from '../../web/components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../web/components/ui/overlay';
import type {
  PostSignDeliveryMode,
  SignatureField,
  SignatureFieldType,
  SignatureRequest,
  SignatureTemplate,
  SignerRole,
} from '../shared/types';
import { PdfCanvasViewer } from './PdfCanvasViewer';

function statusTone(status: SignatureRequest['status'], awaitingCountersign?: boolean) {
  if (status === 'completed') return 'success';
  if (awaitingCountersign) return 'primary';
  if (status === 'viewed') return 'primary';
  if (status === 'pending') return 'warning';
  return 'danger';
}

function signerPillTone(status: string) {
  if (status === 'signed') return 'success';
  if (status === 'viewed' || status === 'pending') return 'warning';
  if (status === 'declined') return 'danger';
  return 'neutral';
}

// Returns the latest email failure note if the most recent email attempt on this request failed.
function latestEmailFailure(r: SignatureRequest): string | null {
  if (r.status === 'completed' || r.status === 'declined') return null;
  for (let i = r.auditLog.length - 1; i >= 0; i--) {
    const ev = r.auditLog[i];
    if (ev.event === 'sent') return null;
    if (ev.event === 'email_failed') return ev.note || 'Your sending provider rejected or skipped the invitation email.';
  }
  return null;
}

export default function ContractsEsignPage() {
  const [tab, setTab] = useState<'requests' | 'templates'>('requests');
  const [creatingTemplate, setCreatingTemplate] = useState<'upload' | 'starter_nda' | 'starter_poa' | null>(null);
  const [editingTemplate, setEditingTemplate] = useState<SignatureTemplate | null>(null);
  const [packetTemplate, setPacketTemplate] = useState<SignatureTemplate | null>(null);
  const [deletingTemplate, setDeletingTemplate] = useState<SignatureTemplate | null>(null);
  const [deletingRequest, setDeletingRequest] = useState<SignatureRequest | null>(null);
  const [sendingForTemplate, setSendingForTemplate] = useState<SignatureTemplate | 'pick' | null>(null);
  const [inspectingRequest, setInspectingRequest] = useState<SignatureRequest | null>(null);
  const [resendingId, setResendingId] = useState<number | null>(null);
  const [starterMailboxId, setStarterMailboxId] = useState<number | null>(null);
  const [launchingStarter, setLaunchingStarter] = useState<string | null>(null);
  const [deliveryWarning, setDeliveryWarning] = useState<{
    requestId: number;
    recipientEmail: string;
    message: string;
  } | null>(null);

  const toast = useToast();
  const queryClient = useQueryClient();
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
  const bookingTypesQ = useQuery({
    queryKey: ['booking', 'event-types'],
    queryFn: () => get<{ eventTypes: BookingEventType[] }>('/booking/event-types'),
  });
  const mailboxesQ = useQuery({ queryKey: ['mailboxes'], queryFn: () => get<Mailbox[]>('/mailboxes') });

  const templates = templatesQ.data?.templates ?? [];
  const requests = requestsQ.data?.requests ?? [];
  const bookingTypes = bookingTypesQ.data?.eventTypes ?? [];
  const r2Bound = templatesQ.data?.r2Bound ?? requestsQ.data?.r2Bound ?? false;
  const sendableMailboxes = (mailboxesQ.data ?? []).filter((m) => m.canSend);
  const activeStarterMailboxId =
    starterMailboxId && sendableMailboxes.some((m) => m.id === starterMailboxId)
      ? starterMailboxId
      : (sendableMailboxes[0]?.id ?? null);

  const refresh = () => invalidate(['esign', 'templates'], ['esign', 'requests']);
  const absoluteUrl = (u: string) => (u.startsWith('http') ? u : `${window.location.origin}${u}`);

  const handleUseStarter = async (kind: 'starter_poa' | 'starter_nda', action: 'send' | 'edit') => {
    if (!activeStarterMailboxId) return;
    const key = `${kind}:${action}`;
    setLaunchingStarter(key);
    try {
      const res = await post<{ template: SignatureTemplate; created: boolean }>('/esign/templates/starter', {
        kind,
        mailboxId: activeStarterMailboxId,
      });
      if (res.created) {
        queryClient.setQueryData<{ templates: SignatureTemplate[]; r2Bound: boolean }>(['esign', 'templates'], (old) =>
          old ? { ...old, templates: [res.template, ...old.templates.filter((t) => t.id !== res.template.id)] } : old,
        );
      }
      refresh();
      if (action === 'send') {
        setSendingForTemplate(res.template);
      } else {
        setEditingTemplate(res.template);
      }
      if (res.created) {
        toast.success(`${res.template.title} added to your templates`);
      }
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setLaunchingStarter(null);
    }
  };

  const handleResendEmail = async (req: SignatureRequest) => {
    setResendingId(req.id);
    try {
      const res = await post<{ request: SignatureRequest; emailSent: boolean; emailError?: string; recipientEmail: string }>(
        `/esign/requests/${req.id}/resend`,
      );
      refresh();
      if (res.emailSent) {
        if (deliveryWarning?.requestId === req.id) setDeliveryWarning(null);
        toast.success(`Signing invite emailed to ${res.recipientEmail}`);
      } else {
        setDeliveryWarning({
          requestId: req.id,
          recipientEmail: res.recipientEmail,
          message: res.emailError || 'Your sending provider rejected or could not deliver this email.',
        });
        toast.error(`Email to ${res.recipientEmail} was not sent`);
      }
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setResendingId(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-6xl flex-col gap-5 px-5 py-6">
        <PageHeader
          title="Contracts & E-Sign"
          description="Single or dual-company signing, visual pdfjs-dist field placement, SHA-256 sealing, Post-Signing Packet delivery, and Chain-to-Booking."
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={r2Bound ? 'success' : 'neutral'}>{r2Bound ? 'R2 DOCS_BUCKET active' : 'D1 fallback (≤1.5 MB)'}</Badge>
              <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreatingTemplate('upload')} disabled={!sendableMailboxes.length}>
                Upload PDF Template
              </Button>
              <Button size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_nda')} disabled={!sendableMailboxes.length}>
                Starter NDA
              </Button>
              <Button size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_poa')} disabled={!sendableMailboxes.length}>
                Power of Attorney (POA)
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

        {deliveryWarning && (
          <Alert tone="warning" title={`Signing email to ${deliveryWarning.recipientEmail} was not delivered`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1">
                <p>
                  Your sending provider rejected or skipped delivery: <strong>{deliveryWarning.message}</strong>
                </p>
                <p className="text-xs opacity-90">
                  The signing link is still active and can be copied manually. Check <strong>Admin → Integrations</strong> / <strong>Domains</strong>, then click <strong>Resend Email</strong>.
                </p>
              </div>
              <button
                type="button"
                aria-label="Dismiss warning"
                onClick={() => setDeliveryWarning(null)}
                className="rounded p-1 opacity-70 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </Alert>
        )}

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
                        <Button variant="primary" size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_poa')} disabled={!sendableMailboxes.length}>
                          Create Power of Attorney (POA)
                        </Button>
                        <Button size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_nda')} disabled={!sendableMailboxes.length}>
                          Create Starter NDA
                        </Button>
                        <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreatingTemplate('upload')} disabled={!sendableMailboxes.length}>
                          Upload PDF
                        </Button>
                      </>
                    )}
                  </div>
                }
              >
                Upload a contract template, configure optional two-party countersigning &amp; Post-Signing Packets, or ask the AI Assistant in Mail to draft an NDA reply.
              </EmptyState>
            </Card>
          ) : (
            <div className="flex flex-col gap-3">
              {requests.map((r) => {
                const canResend = r.status === 'pending' || r.status === 'viewed';
                const emailFailure = latestEmailFailure(r);
                return (
                  <Card key={r.id} className="space-y-3 px-5 py-4">
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div className="min-w-64 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold">{r.templateTitle}</span>
                          <StatusPill tone={statusTone(r.status, r.awaitingCountersign)}>
                            {r.awaitingCountersign ? 'Awaiting countersign' : r.status}
                          </StatusPill>
                          <Badge tone="neutral">DOC-{r.id}</Badge>
                          {r.signers.length > 1 && (
                            <Badge tone="primary">
                              <Users /> Two-party
                            </Badge>
                          )}
                          {r.hasPostSignAttachment && (
                            <Badge tone="neutral">
                              <Paperclip />
                              {r.postSignAttachmentName} ({r.postSignDeliveryMode === 'merge_into_pdf' ? 'merged' : 'attached'})
                            </Badge>
                          )}
                          {r.bccEmails?.length > 0 && (
                            <Badge tone="neutral">
                              BCC: {r.bccEmails.join(', ')}
                            </Badge>
                          )}
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {r.signers.map((s) => (
                            <Badge key={s.id} tone={signerPillTone(s.status)}>
                              {s.signingOrder}. {s.role === 'sender' ? 'Party A' : 'Party B'}: {s.signerName} ({s.status})
                            </Badge>
                          ))}
                        </div>

                        <div className="text-xs text-muted">
                          From {r.senderEmail} · Created {timeAgo(r.createdAt)}
                          {r.completedAt ? ` · Sealed ${timeAgo(r.completedAt)}` : ''}
                        </div>
                        {r.documentHashSha256 && <div className="truncate font-mono text-[11px] text-faint">SHA-256: {r.documentHashSha256}</div>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {canResend && (
                          <Button
                            size="xs"
                            icon={<Mail className="h-3.5 w-3.5" />}
                            loading={resendingId === r.id}
                            onClick={() => void handleResendEmail(r)}
                          >
                            Resend Email
                          </Button>
                        )}
                        {r.signers.map((s) =>
                          s.signingPath || s.signingUrl ? (
                            <Button
                              key={s.id}
                              size="xs"
                              icon={<Copy className="h-3.5 w-3.5" />}
                              onClick={() => {
                                void copyText(absoluteUrl(s.signingUrl || s.signingPath!));
                                toast.success(`Copied ${s.role === 'sender' ? 'countersigner' : 'recipient'} signing link`);
                              }}
                            >
                              {r.signers.length > 1 ? (s.role === 'sender' ? 'Countersign link' : 'Recipient link') : 'Copy link'}
                            </Button>
                          ) : null,
                        )}
                        <a
                          href={
                            r.signers.find((s) => s.status === 'pending' || s.status === 'viewed')?.signingUrl ??
                            r.signers.find((s) => s.status === 'pending' || s.status === 'viewed')?.signingPath ??
                            r.signingUrl ??
                            r.signingPath
                          }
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
                        <Button
                          size="xs"
                          variant="ghost"
                          icon={<Trash2 className="h-3.5 w-3.5 text-danger" />}
                          onClick={() => setDeletingRequest(r)}
                          aria-label="Delete contract"
                        />
                      </div>
                    </div>
                    {emailFailure && (
                      <Alert tone="warning" title="Email delivery failed">
                        {emailFailure}
                      </Alert>
                    )}
                  </Card>
                );
              })}
            </div>
          )
        ) : templatesQ.isLoading ? (
          <PageSpinner />
        ) : (
          <div className="space-y-5">
            {/* Built-in Starter Templates Gallery — idempotently provisions per mailbox with zero duplicates */}
            <Card className="space-y-3.5 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">Built-In Starter Templates</h2>
                  <p className="text-xs text-muted">
                    Ready-to-send PDFs with pre-mapped signature, initial, date, and fillable text fields. Select any business mailbox to use or customize.
                  </p>
                </div>
                {sendableMailboxes.length > 1 && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted">Mailbox:</span>
                    <Select
                      value={activeStarterMailboxId ?? ''}
                      onChange={(e) => setStarterMailboxId(Number(e.target.value))}
                      className="h-8 w-56 text-xs"
                    >
                      {sendableMailboxes.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.address}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface-2/40 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold">Power of Attorney (POA)</div>
                      <div className="mt-0.5 text-xs text-muted">
                        2-page Limited Business POA covering Principal &amp; Agent ID, Scope of Authority, Effective Date, Governing State, Principal/Agent Signatures, and optional Witness/Notary block.
                      </div>
                    </div>
                    <Badge tone="primary">2 pages</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    <Badge tone="neutral">11 Principal fields</Badge>
                    <Badge tone="warning">4 Agent/Witness fields</Badge>
                  </div>
                  <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="xs"
                      variant="primary"
                      icon={<Send className="h-3.5 w-3.5" />}
                      loading={launchingStarter === 'starter_poa:send'}
                      disabled={!activeStarterMailboxId || Boolean(launchingStarter)}
                      onClick={() => void handleUseStarter('starter_poa', 'send')}
                    >
                      Use &amp; Send
                    </Button>
                    <Button
                      size="xs"
                      icon={<MousePointerClick className="h-3.5 w-3.5" />}
                      loading={launchingStarter === 'starter_poa:edit'}
                      disabled={!activeStarterMailboxId || Boolean(launchingStarter)}
                      onClick={() => void handleUseStarter('starter_poa', 'edit')}
                    >
                      Customize Fields
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!sendableMailboxes.length}
                      onClick={() => setCreatingTemplate('starter_poa')}
                    >
                      New Copy…
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface-2/40 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold">Mutual Non-Disclosure Agreement (NDA)</div>
                      <div className="mt-0.5 text-xs text-muted">
                        1-page Mutual NDA with confidentiality terms, governing law, and pre-mapped Party A &amp; Party B signature, initials, and date fields.
                      </div>
                    </div>
                    <Badge tone="neutral">1 page</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    <Badge tone="neutral">4 Recipient fields</Badge>
                    <Badge tone="warning">3 Countersigner fields</Badge>
                  </div>
                  <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      size="xs"
                      variant="primary"
                      icon={<Send className="h-3.5 w-3.5" />}
                      loading={launchingStarter === 'starter_nda:send'}
                      disabled={!activeStarterMailboxId || Boolean(launchingStarter)}
                      onClick={() => void handleUseStarter('starter_nda', 'send')}
                    >
                      Use &amp; Send
                    </Button>
                    <Button
                      size="xs"
                      icon={<MousePointerClick className="h-3.5 w-3.5" />}
                      loading={launchingStarter === 'starter_nda:edit'}
                      disabled={!activeStarterMailboxId || Boolean(launchingStarter)}
                      onClick={() => void handleUseStarter('starter_nda', 'edit')}
                    >
                      Customize Fields
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!sendableMailboxes.length}
                      onClick={() => setCreatingTemplate('starter_nda')}
                    >
                      New Copy…
                    </Button>
                  </div>
                </div>
              </div>
            </Card>

            {templates.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<Upload />}
                  title="No saved PDF templates yet"
                  action={
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button variant="primary" size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setCreatingTemplate('upload')} disabled={!sendableMailboxes.length}>
                        Upload PDF Template
                      </Button>
                      <Button size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_poa')} disabled={!sendableMailboxes.length}>
                        Create Power of Attorney (POA)
                      </Button>
                      <Button size="sm" icon={<FilePlus2 className="h-4 w-4" />} onClick={() => setCreatingTemplate('starter_nda')} disabled={!sendableMailboxes.length}>
                        Create Starter Mutual NDA
                      </Button>
                    </div>
                  }
                >
                  Use a Built-In Starter Template above or upload any contract PDF to place Party A &amp; Party B fields visually.
                </EmptyState>
              </Card>
            ) : (
              <div className="grid gap-3.5 sm:grid-cols-2">
                {templates.map((tpl) => {
                  const partyACount = tpl.fields.filter((f) => f.role === 'sender').length;
                  const partyBCount = tpl.fields.filter((f) => (f.role ?? 'recipient') === 'recipient').length;
                  return (
                    <Card key={tpl.id} className="flex flex-col gap-3 p-5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h3 className="truncate text-sm font-semibold">{tpl.title}</h3>
                          <div className="mt-0.5 text-xs text-muted">Mailbox: {tpl.mailboxAddress}</div>
                        </div>
                        <Badge tone="neutral">{tpl.storageKind === 'r2' ? 'R2' : tpl.storageKind === 'r2_s3' ? 'R2 S3' : 'D1'}</Badge>
                      </div>
                      {tpl.description && <p className="line-clamp-2 text-xs text-muted">{tpl.description}</p>}
                      <div className="flex flex-wrap gap-1.5 text-xs">
                        <Badge tone="primary">Party B: {partyBCount} fields</Badge>
                        {partyACount > 0 && <Badge tone="warning">Party A: {partyACount} fields</Badge>}
                        {tpl.hasPostSignAttachment && (
                          <Badge tone="success">
                            <Paperclip />
                            {tpl.postSignAttachmentName} ({tpl.postSignDeliveryMode === 'merge_into_pdf' ? 'merge PDF' : 'separate'})
                          </Badge>
                        )}
                        {tpl.postSignBookingUrl && (
                          <Badge tone="neutral">
                            <Link2 />
                            Chain to Booking
                          </Badge>
                        )}
                      </div>
                      <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-border pt-3">
                        <Button size="xs" icon={<MousePointerClick className="h-3.5 w-3.5" />} onClick={() => setEditingTemplate(tpl)}>
                          Place Fields
                        </Button>
                        <Button size="xs" icon={<Paperclip className="h-3.5 w-3.5" />} onClick={() => setPacketTemplate(tpl)}>
                          Post-Sign Packet
                        </Button>
                        <Button size="xs" variant="primary" icon={<Send className="h-3.5 w-3.5" />} onClick={() => setSendingForTemplate(tpl)}>
                          Send
                        </Button>
                        <div className="flex-1" />
                        <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5 text-danger" />} onClick={() => setDeletingTemplate(tpl)} aria-label="Delete template" />
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {creatingTemplate && (
          <CreateTemplateDialog
            mode={creatingTemplate}
            mailboxes={sendableMailboxes}
            bookingTypes={bookingTypes}
            onClose={() => setCreatingTemplate(null)}
            onCreated={(tpl) => {
              setCreatingTemplate(null);
              refresh();
              setTab('templates');
              setEditingTemplate(tpl);
              toast.success('Template created — place or adjust Party A / Party B fields');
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

        {packetTemplate && (
          <PostSignPacketDialog
            template={packetTemplate}
            bookingTypes={bookingTypes}
            onClose={() => setPacketTemplate(null)}
            onSaved={() => {
              setPacketTemplate(null);
              refresh();
              toast.success('Post-signing delivery settings saved');
            }}
          />
        )}

        {sendingForTemplate && (
          <SendRequestDialog
            templates={templates}
            initialTemplateId={sendingForTemplate === 'pick' ? templates[0]?.id ?? 0 : sendingForTemplate.id}
            mailboxes={sendableMailboxes}
            onClose={() => setSendingForTemplate(null)}
            onCreated={(req, emailed, emailError, requestedEmail) => {
              setSendingForTemplate(null);
              setTab('requests');
              refresh();
              const activeSigner = req.signers.find((s) => s.status === 'pending') ?? req.signers[0];
              void copyText(absoluteUrl(activeSigner?.signingUrl || activeSigner?.signingPath || req.signingUrl || req.signingPath));
              if (requestedEmail && !emailed) {
                setDeliveryWarning({
                  requestId: req.id,
                  recipientEmail: activeSigner?.signerEmail ?? req.signerEmail,
                  message: emailError || 'Your sending provider rejected or could not deliver this email.',
                });
                toast.error('Signing link copied, but the invite email was not delivered');
              } else {
                setDeliveryWarning(null);
                toast.success(emailed ? 'Signing request emailed & link copied' : 'Signing link created & copied');
              }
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
          confirmLabel="Delete template"
          loading={busy === 'del-tpl'}
          onConfirm={() => {
            if (!deletingTemplate) return;
            const tplId = deletingTemplate.id;
            return run(
              'del-tpl',
              () =>
                del(`/documents/templates/${tplId}`).then(() => {
                  queryClient.setQueryData<{ templates: SignatureTemplate[]; r2Bound: boolean }>(['esign', 'templates'], (old) =>
                    old ? { ...old, templates: old.templates.filter((t) => t.id !== tplId) } : old,
                  );
                  queryClient.setQueryData<{ requests: SignatureRequest[]; r2Bound: boolean }>(['esign', 'requests'], (old) =>
                    old ? { ...old, requests: old.requests.filter((r) => r.templateId !== tplId) } : old,
                  );
                  setDeletingTemplate(null);
                  refresh();
                }),
              'Template deleted',
            );
          }}
        >
          This permanently deletes the template PDF, post-signing attachment, and any linked signature requests from R2 and D1.
        </ConfirmDialog>

        <ConfirmDialog
          open={Boolean(deletingRequest)}
          danger
          icon={<Trash2 />}
          onClose={() => setDeletingRequest(null)}
          title={
            deletingRequest?.status === 'completed'
              ? `Permanently delete signed contract "${deletingRequest.templateTitle}"?`
              : `Delete contract "${deletingRequest?.templateTitle}"?`
          }
          confirmLabel={deletingRequest?.status === 'completed' ? 'Permanently delete' : 'Delete contract'}
          loading={busy === 'del-req'}
          onConfirm={() => {
            if (!deletingRequest) return;
            const reqId = deletingRequest.id;
            return run(
              'del-req',
              () =>
                del(`/documents/${reqId}`).then(() => {
                  queryClient.setQueryData<{ requests: SignatureRequest[]; r2Bound: boolean }>(['esign', 'requests'], (old) =>
                    old ? { ...old, requests: old.requests.filter((r) => r.id !== reqId) } : old,
                  );
                  if (inspectingRequest?.id === reqId) setInspectingRequest(null);
                  if (deliveryWarning?.requestId === reqId) setDeliveryWarning(null);
                  setDeletingRequest(null);
                  refresh();
                }),
              'Contract deleted',
            );
          }}
        >
          {deletingRequest?.status === 'completed'
            ? 'This contract is already signed and sealed. Deleting it will permanently remove the PDF and SHA-256 audit record from R2 and D1.'
            : 'Delete this contract? Its signing link will immediately stop working.'}
        </ConfirmDialog>
      </div>
    </div>
  );
}

function CreateTemplateDialog({
  mode,
  mailboxes,
  bookingTypes,
  onClose,
  onCreated,
}: {
  mode: 'upload' | 'starter_nda' | 'starter_poa';
  mailboxes: Mailbox[];
  bookingTypes: BookingEventType[];
  onClose: () => void;
  onCreated: (tpl: SignatureTemplate) => void;
}) {
  const [mailboxId, setMailboxId] = useState<number>(mailboxes[0]?.id ?? 0);
  const [title, setTitle] = useState(
    mode === 'starter_poa'
      ? 'Power of Attorney (POA)'
      : mode === 'starter_nda'
        ? 'Mutual Non-Disclosure Agreement'
        : '',
  );
  const [description, setDescription] = useState(
    mode === 'starter_poa'
      ? 'Limited Business Power of Attorney authorizing an Agent / Attorney-in-Fact for specified transactions, filings, or vendor/banking authorizations.'
      : '',
  );
  const [governingLaw, setGoverningLaw] = useState('State of Delaware, USA');
  const [pdfBase64, setPdfBase64] = useState('');
  const [fileName, setFileName] = useState('');

  // Optional Post-Signing Packet & Chain to Booking
  const [postBase64, setPostBase64] = useState('');
  const [postName, setPostName] = useState('');
  const [postMime, setPostMime] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<PostSignDeliveryMode>('separate_attachment');
  const [bookingUrl, setBookingUrl] = useState('');
  const [postMessage, setPostMessage] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleMainPdf = (e: ChangeEvent<HTMLInputElement>) => {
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

  const handlePostFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPostName(file.name);
    setPostMime(file.type || 'application/octet-stream');
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setPostBase64(reader.result);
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
        governingLaw: mode !== 'upload' ? governingLaw : undefined,
        postSignAttachmentBase64: postBase64 || undefined,
        postSignAttachmentName: postName || undefined,
        postSignAttachmentContentType: postMime || undefined,
        postSignDeliveryMode: deliveryMode,
        postSignBookingUrl: bookingUrl.trim() || null,
        postSignMessage: postMessage.trim() || undefined,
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
      size="lg"
      onClose={onClose}
      title={
        mode === 'upload'
          ? 'Upload PDF Contract Template'
          : mode === 'starter_poa'
            ? 'Create Power of Attorney (POA) Template'
            : 'Create Starter Mutual NDA Template'
      }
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
        <div className="grid gap-3.5 sm:grid-cols-2">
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
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={mode === 'starter_poa' ? 'Power of Attorney (POA)' : 'Mutual NDA / Service Agreement'}
              required
            />
          </Field>
          <Field label="Description (optional)" className="sm:col-span-2">
            <Textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={
                mode === 'starter_poa'
                  ? 'Limited Business Power of Attorney for vendor/banking authorizations or administrative filings.'
                  : 'Standard mutual confidentiality agreement for new clients.'
              }
            />
          </Field>
          {mode === 'upload' ? (
            <Field label="Contract PDF file" className="sm:col-span-2" hint="Stored in R2 DOCS_BUCKET (or safely in D1 up to 1.5 MB if R2 is not bound).">
              <input
                type="file"
                accept="application/pdf,.pdf"
                onChange={handleMainPdf}
                required
                className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-xs text-fg file:mr-3 file:rounded-md file:border-0 file:bg-primary-soft file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-primary-text"
              />
              {fileName && <div className="mt-1 text-xs text-muted">Selected: {fileName}</div>}
            </Field>
          ) : (
            <Field
              label={mode === 'starter_poa' ? 'Default governing law reference' : 'Governing law'}
              hint={mode === 'starter_poa' ? 'Signers can also enter a specific Governing State directly on the POA form.' : undefined}
              className="sm:col-span-2"
            >
              <Input value={governingLaw} onChange={(e) => setGoverningLaw(e.target.value)} />
            </Field>
          )}
        </div>

        {/* Post-Signing Custom Packet & Chain to Booking */}
        <div className="space-y-3 rounded-xl border border-border bg-surface-2/40 p-4">
          <div className="text-xs font-semibold text-fg">Post-Signing Packet &amp; Kickoff Chain (Optional)</div>
          <Field label="Deliver Custom File After Completion (e.g., Company Policy, Welcome Packet)">
            <input
              type="file"
              accept={deliveryMode === 'merge_into_pdf' ? 'application/pdf,.pdf' : '*/*'}
              onChange={handlePostFile}
              className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-xs text-fg file:mr-3 file:rounded-md file:border-0 file:bg-primary-soft file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-primary-text"
            />
            {postName && <div className="mt-1 text-xs text-muted">Attached packet: {postName}</div>}
          </Field>
          <Field label="Delivery mode">
            <Select value={deliveryMode} onChange={(e) => setDeliveryMode(e.target.value as PostSignDeliveryMode)}>
              <option value="separate_attachment">Attach separately to completion email</option>
              <option value="merge_into_pdf">Merge PDF pages into final PDF (before SHA-256 Audit Certificate)</option>
            </Select>
          </Field>
          <Field label="Chain to Booking (optional kickoff scheduling link)" hint="Included as a one-click CTA in the completion email and post-sign screen.">
            <div className="flex flex-col gap-2">
              {bookingTypes.length > 0 && (
                <Select
                  value={bookingTypes.some((b) => b.bookingPath === bookingUrl) ? bookingUrl : ''}
                  onChange={(e) => {
                    if (e.target.value) setBookingUrl(e.target.value);
                  }}
                >
                  <option value="">Pick from your Calendar &amp; Booking event types…</option>
                  {bookingTypes.map((bt) => (
                    <option key={bt.id} value={bt.bookingPath}>
                      {bt.title} ({bt.bookingPath})
                    </option>
                  ))}
                </Select>
              )}
              <Input value={bookingUrl} onChange={(e) => setBookingUrl(e.target.value)} placeholder="/book/admin/30-min-intro-call or https://..." className="font-mono text-xs" />
            </div>
          </Field>
          <Field label="Completion email message (optional)">
            <Textarea rows={2} value={postMessage} onChange={(e) => setPostMessage(e.target.value)} placeholder="Welcome aboard! Attached is our Company Policy — book your kickoff call below." />
          </Field>
        </div>
      </form>
    </Dialog>
  );
}

function PostSignPacketDialog({
  template,
  bookingTypes,
  onClose,
  onSaved,
}: {
  template: SignatureTemplate;
  bookingTypes: BookingEventType[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [postBase64, setPostBase64] = useState('');
  const [postName, setPostName] = useState(template.postSignAttachmentName ?? '');
  const [postMime, setPostMime] = useState(template.postSignAttachmentContentType ?? '');
  const [removeAttachment, setRemoveAttachment] = useState(false);
  const [deliveryMode, setDeliveryMode] = useState<PostSignDeliveryMode>(template.postSignDeliveryMode);
  const [bookingUrl, setBookingUrl] = useState(template.postSignBookingUrl ?? '');
  const [postMessage, setPostMessage] = useState(template.postSignMessage ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPostName(file.name);
    setPostMime(file.type || 'application/octet-stream');
    setRemoveAttachment(false);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setPostBase64(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await patch(`/esign/templates/${template.id}`, {
        postSignAttachmentBase64: postBase64 || undefined,
        postSignAttachmentName: postBase64 ? postName : undefined,
        postSignAttachmentContentType: postBase64 ? postMime : undefined,
        removePostSignAttachment: removeAttachment,
        postSignDeliveryMode: deliveryMode,
        postSignBookingUrl: bookingUrl.trim() || null,
        postSignMessage: postMessage.trim(),
      });
      onSaved();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Post-Signing Packet — ${template.title}`}
      description="Automatically deliver a Company Policy / Welcome Packet and Chain-to-Booking link once all parties finish signing."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="post-sign-form" loading={busy}>
            Save Settings
          </Button>
        </>
      }
    >
      <form id="post-sign-form" onSubmit={save} className="space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}

        <Field label="Deliver Custom File After Completion (e.g., Company Policy, Welcome Packet)">
          <input
            type="file"
            accept={deliveryMode === 'merge_into_pdf' ? 'application/pdf,.pdf' : '*/*'}
            onChange={handleFile}
            className="block w-full rounded-lg border border-border bg-surface px-3 py-2 text-xs text-fg file:mr-3 file:rounded-md file:border-0 file:bg-primary-soft file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-primary-text"
          />
          {postName && !removeAttachment && (
            <div className="mt-1.5 flex items-center justify-between text-xs text-muted">
              <span>Current file: <strong>{postName}</strong></span>
              <button
                type="button"
                onClick={() => {
                  setRemoveAttachment(true);
                  setPostBase64('');
                  setPostName('');
                }}
                className="text-danger hover:underline"
              >
                Remove
              </button>
            </div>
          )}
        </Field>

        <Field label="Delivery mode">
          <Select value={deliveryMode} onChange={(e) => setDeliveryMode(e.target.value as PostSignDeliveryMode)}>
            <option value="separate_attachment">Attach separately to completion email</option>
            <option value="merge_into_pdf">Merge PDF pages into final PDF (before SHA-256 Audit Certificate)</option>
          </Select>
        </Field>

        <Field label="Chain to Booking (optional kickoff scheduling link)">
          <div className="flex flex-col gap-2">
            {bookingTypes.length > 0 && (
              <Select
                value={bookingTypes.some((b) => b.bookingPath === bookingUrl) ? bookingUrl : ''}
                onChange={(e) => {
                  if (e.target.value) setBookingUrl(e.target.value);
                }}
              >
                <option value="">Select a Calendar &amp; Booking link…</option>
                {bookingTypes.map((bt) => (
                  <option key={bt.id} value={bt.bookingPath}>
                    {bt.title} ({bt.bookingPath})
                  </option>
                ))}
              </Select>
            )}
            <Input value={bookingUrl} onChange={(e) => setBookingUrl(e.target.value)} placeholder="/book/admin/30-min-intro-call or https://..." className="font-mono text-xs" />
          </div>
        </Field>

        <Field label="Custom completion message (optional)">
          <Textarea rows={3} value={postMessage} onChange={(e) => setPostMessage(e.target.value)} placeholder="Thanks for signing! Please review our attached Company Policy and schedule your kickoff call." />
        </Field>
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
  const [activeRole, setActiveRole] = useState<SignerRole>('recipient');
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
      description="Choose a party role and field type, click anywhere on a page to place, and drag to reposition."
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
          <div className="flex items-center gap-1 rounded-lg border border-border bg-surface p-0.5">
            <button
              type="button"
              onClick={() => setActiveRole('recipient')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium ${activeRole === 'recipient' ? 'bg-indigo-600 text-white' : 'text-muted hover:text-fg'}`}
            >
              Party B: Recipient
            </button>
            <button
              type="button"
              onClick={() => setActiveRole('sender')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium ${activeRole === 'sender' ? 'bg-amber-600 text-white' : 'text-muted hover:text-fg'}`}
            >
              Party A: Countersigner
            </button>
          </div>
          <div className="h-4 w-px bg-border" />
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
          <div className="grid items-end gap-3 rounded-xl border border-border bg-surface p-3 sm:grid-cols-[1fr_140px_90px_90px_auto]">
            <Field label="Field label">
              <Input
                value={selected.label}
                onChange={(e) => setFields((prev) => prev.map((f) => (f.id === selected.id ? { ...f, label: e.target.value } : f)))}
                className="h-8 text-xs"
              />
            </Field>
            <Field label="Assigned party">
              <Select
                value={selected.role ?? 'recipient'}
                onChange={(e) => setFields((prev) => prev.map((f) => (f.id === selected.id ? { ...f, role: e.target.value as SignerRole } : f)))}
                className="h-8 text-xs"
              >
                <option value="recipient">Party B (Recipient)</option>
                <option value="sender">Party A (Countersigner)</option>
              </Select>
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

        <div className="max-h-[52vh] overflow-y-auto rounded-xl border border-border">
          <PdfCanvasViewer
            pdfUrl={template.pdfUrl}
            fields={fields}
            mode="builder"
            activeTool={activeTool}
            activeRole={activeRole}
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
  onCreated: (req: SignatureRequest, emailSent: boolean, emailError: string | undefined, requestedEmail: boolean) => void;
}) {
  const [templateId, setTemplateId] = useState<number>(initialTemplateId);
  const selectedTpl = templates.find((t) => t.id === templateId) ?? templates[0];
  const [mailboxId, setMailboxId] = useState<number>(selectedTpl?.mailboxId ?? mailboxes[0]?.id ?? 0);
  const selectedMailbox = mailboxes.find((m) => m.id === mailboxId) ?? mailboxes[0];

  const [signerName, setSignerName] = useState('');
  const [signerEmail, setSignerEmail] = useState('');

  // Optional dual-company countersigner
  const [twoParty, setTwoParty] = useState(false);
  const [countersignerName, setCountersignerName] = useState(selectedMailbox?.displayName ?? '');
  const [countersignerEmail, setCountersignerEmail] = useState(selectedMailbox?.address ?? '');
  const [signingOrder, setSigningOrder] = useState<'recipient_first' | 'sender_first'>('recipient_first');

  const [bccEmails, setBccEmails] = useState(selectedMailbox?.defaultDocumentBcc ?? '');
  const [bccEdited, setBccEdited] = useState(false);
  const [message, setMessage] = useState('');
  const [sendEmail, setSendEmail] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleMailboxChange = (nextMailboxId: number) => {
    setMailboxId(nextMailboxId);
    const nextBox = mailboxes.find((m) => m.id === nextMailboxId);
    if (!bccEdited) {
      setBccEmails(nextBox?.defaultDocumentBcc ?? '');
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await post<{ request: SignatureRequest; emailSent: boolean; emailError?: string }>('/esign/requests', {
        templateId,
        mailboxId,
        signerName,
        signerEmail,
        countersignerName: twoParty ? countersignerName : null,
        countersignerEmail: twoParty ? countersignerEmail : null,
        signingOrder: twoParty ? signingOrder : 'recipient_first',
        bccEmails: bccEmails.trim() || null,
        message: message.trim() || undefined,
        sendEmail,
      });
      onCreated(res.request, res.emailSent, res.emailError, sendEmail);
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
        <div className="grid gap-3 sm:grid-cols-2">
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
            <Select value={mailboxId} onChange={(e) => handleMailboxChange(Number(e.target.value))}>
              {mailboxes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.address}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="External recipient name (Party B)">
            <Input value={signerName} onChange={(e) => setSignerName(e.target.value)} placeholder="Alex Rivera" required />
          </Field>
          <Field label="External recipient email (Party B)">
            <Input type="email" value={signerEmail} onChange={(e) => setSignerEmail(e.target.value)} placeholder="alex@acme.com" required />
          </Field>
        </div>

        <Field
          label="BCC Recipients (optional)"
          hint="Comma-separated emails that automatically receive a blind carbon copy of the finalized sealed PDF once all parties sign."
        >
          <Input
            value={bccEmails}
            maxLength={1000}
            onChange={(e) => {
              setBccEmails(e.target.value);
              setBccEdited(true);
            }}
            placeholder="legal@yourcompany.com, archive@yourcompany.com"
          />
        </Field>

        <div className="space-y-3 rounded-xl border border-border bg-surface-2/40 p-3.5">
          <Checkbox
            checked={twoParty}
            onChange={(checked) => {
              setTwoParty(checked);
              if (checked && !countersignerEmail && selectedMailbox) {
                setCountersignerName(selectedMailbox.displayName || '');
                setCountersignerEmail(selectedMailbox.address);
              }
            }}
            label="Require internal countersignature (two-party / dual-company signing)"
            hint="Each party gets a unique signing link. Final sealing and Post-Signing Packet delivery wait until BOTH parties sign."
          />
          {twoParty && (
            <div className="grid gap-3 pt-1 sm:grid-cols-2">
              <Field label="Internal countersigner name (Party A)">
                <Input value={countersignerName} onChange={(e) => setCountersignerName(e.target.value)} placeholder="Your Representative" required />
              </Field>
              <Field label="Internal countersigner email (Party A)">
                <Input type="email" value={countersignerEmail} onChange={(e) => setCountersignerEmail(e.target.value)} placeholder="ceo@yourcompany.com" required />
              </Field>
              <Field label="Signing order" className="sm:col-span-2">
                <Select value={signingOrder} onChange={(e) => setSigningOrder(e.target.value as 'recipient_first' | 'sender_first')}>
                  <option value="recipient_first">External recipient signs first → automatically emails internal countersigner</option>
                  <option value="sender_first">Internal countersigner signs first → automatically emails external recipient</option>
                </Select>
              </Field>
            </div>
          )}
        </div>

        <Field label="Message (optional)">
          <Textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Please review and sign before our kickoff call." />
        </Field>
        <Checkbox
          checked={sendEmail}
          onChange={setSendEmail}
          label="Email signing link to first signer now"
          hint="Uncheck to generate and copy the signing link manually."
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
            <div className="text-xs text-muted">Issued by {r.senderName} ({r.senderEmail})</div>
          </div>
          <StatusPill tone={statusTone(r.status, r.awaitingCountersign)}>{r.awaitingCountersign ? 'Awaiting countersign' : r.status}</StatusPill>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          {r.signers.map((s) => (
            <div key={s.id} className="rounded-xl border border-border bg-surface-2/50 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  {s.signingOrder}. {s.role === 'sender' ? 'Party A (Countersigner)' : 'Party B (Recipient)'}
                </span>
                <Badge tone={signerPillTone(s.status)}>{s.status}</Badge>
              </div>
              <div className="mt-1 text-muted">
                {s.signerName} ({s.signerEmail})
              </div>
              {s.signedAt && <div className="mt-0.5 font-mono text-[10.5px] text-faint">Signed {new Date(s.signedAt).toISOString()}</div>}
            </div>
          ))}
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
                <span className={`font-semibold uppercase ${ev.event === 'email_failed' ? 'text-danger' : 'text-fg'}`}>{ev.event}</span>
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
