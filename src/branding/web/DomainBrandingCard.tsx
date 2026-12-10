// Inline card inside Mail Settings → Signature & Identity so each company can customize its
// domain's Company Logo, Display Name, and Direct Booking & Invite Link Domain.
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Building2, ImageUp, Trash2 } from 'lucide-react';
import { del, get, put } from '../../web/lib/api';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import type { Mailbox } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Field, Input } from '../../web/components/ui/form';
import { Alert, Card, CardHeader } from '../../web/components/ui/misc';
import type { DomainBrandingInfo } from '../shared/types';
import { prepareCompanyLogoDataUrl } from './logoUpload';

export function DomainBrandingCard({ box }: { box: Mailbox }) {
  const q = useQuery({
    queryKey: ['mailbox-domain-branding', box.id],
    queryFn: () => get<DomainBrandingInfo>(`/mailboxes/${box.id}/domain-branding`),
  });
  const invalidate = useInvalidate();
  const { run, busy } = useAction();
  const fileRef = useRef<HTMLInputElement>(null);

  const [companyName, setCompanyName] = useState('');
  const [publicBaseUrl, setPublicBaseUrl] = useState('');
  const [initializedFor, setInitializedFor] = useState<number | null>(null);
  const [pendingLogo, setPendingLogo] = useState<{ dataUrl: string; name: string; bytes: number } | null>(null);
  const [pickError, setPickError] = useState('');

  useEffect(() => {
    if (q.data && initializedFor !== q.data.domainId) {
      setCompanyName(q.data.companyName || '');
      setPublicBaseUrl(q.data.publicBaseUrl || '');
      setPendingLogo(null);
      setInitializedFor(q.data.domainId);
    }
  }, [q.data, initializedFor]);

  if (q.isLoading || !q.data) return null;

  const data = q.data;
  const canEdit = Boolean(data.canEdit);
  const previewSrc = pendingLogo?.dataUrl ?? data.logoUrl ?? null;
  const previewName = companyName.trim() || box.brandLabel?.trim() || data.domainName;
  const dirty =
    Boolean(pendingLogo) ||
    companyName.trim() !== (data.companyName ?? '') ||
    publicBaseUrl.trim() !== (data.publicBaseUrl ?? '');

  const onFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setPickError('');
    try {
      const prepared = await prepareCompanyLogoDataUrl(file);
      setPendingLogo({ dataUrl: prepared.dataUrl, name: file.name, bytes: prepared.bytes });
    } catch (e) {
      setPickError(e instanceof Error ? e.message : 'Could not process logo image.');
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const save = () =>
    run(
      'save',
      async () => {
        await put(`/mailboxes/${box.id}/domain-branding`, {
          companyName: companyName.trim(),
          publicBaseUrl: publicBaseUrl.trim(),
          ...(pendingLogo ? { logoBase64: pendingLogo.dataUrl } : {}),
        });
        setPendingLogo(null);
        await invalidate(['mailbox-domain-branding', box.id], ['admin', 'domains'], ['booking', 'event-types'], ['esign', 'requests']);
      },
      `Company branding saved for ${data.domainName}`,
    );

  const removeLogo = () =>
    run(
      'remove',
      async () => {
        await del(`/mailboxes/${box.id}/domain-branding/logo`);
        setPendingLogo(null);
        await invalidate(['mailbox-domain-branding', box.id], ['admin', 'domains']);
      },
      'Company logo removed',
    );

  return (
    <Card>
      <CardHeader
        icon={<Building2 className="h-5 w-5" />}
        title={`Company Logo & Direct Link Branding (${data.domainName})`}
        description="Replaces the OpenInbox logo and default mail.* URL on Booking pages, invite emails, signing portals, and generated/sealed PDFs for all mailboxes on this domain."
      />
      <div className="space-y-4 p-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Company Display Name (Optional)"
            hint={`Used on Booking pages, invite emails & PDFs. Defaults to your Business Label or "${data.domainName}".`}
          >
            <Input
              value={companyName}
              maxLength={80}
              disabled={!canEdit}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder={`e.g. ${data.domainName.split('.')[0]?.replace(/^\w/, (c) => c.toUpperCase()) || 'Acme'} Inc.`}
            />
          </Field>

          <Field
            label="Booking & Invite Link Domain (Optional)"
            hint={`e.g. https://${data.domainName} (enables ${data.domainName}/book/… & /sign/…). Admins can one-click activate Cloudflare routes in Admin → Domains.`}
          >
            <div className="flex items-center gap-1.5">
              <Input
                value={publicBaseUrl}
                maxLength={255}
                disabled={!canEdit}
                onChange={(e) => setPublicBaseUrl(e.target.value)}
                placeholder={`https://${data.domainName}`}
                className="flex-1 font-mono text-xs"
              />
              {canEdit && publicBaseUrl.trim() !== `https://${data.domainName}` && (
                <Button size="xs" variant="ghost" onClick={() => setPublicBaseUrl(`https://${data.domainName}`)}>
                  Use direct
                </Button>
              )}
            </div>
          </Field>
        </div>

        <Field label="Company Logo" hint="PNG, JPG, WebP, or SVG. Automatically optimized for web, email & PDFs.">
          <div className="flex flex-wrap items-center gap-3">
            <div className="grid h-11 min-w-[96px] max-w-[150px] place-items-center rounded-lg border border-border bg-white px-2.5 py-1">
              {previewSrc ? (
                <img src={previewSrc} alt={previewName} className="max-h-8 max-w-[130px] object-contain" />
              ) : (
                <Building2 className="h-5 w-5 text-slate-400" />
              )}
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg"
              className="sr-only"
              disabled={!canEdit}
              onChange={(e) => onFileSelected(e.target.files?.[0])}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" icon={<ImageUp />} disabled={!canEdit} onClick={() => fileRef.current?.click()}>
                {previewSrc ? 'Change logo' : 'Upload logo'}
              </Button>
              {data.hasLogo && canEdit && (
                <Button size="sm" variant="ghost" icon={<Trash2 />} loading={busy === 'remove'} onClick={removeLogo}>
                  Remove
                </Button>
              )}
            </div>
          </div>
        </Field>

        {pendingLogo && (
          <div className="text-xs text-muted">
            Ready to save: <strong className="text-fg">{pendingLogo.name}</strong> ({Math.round(pendingLogo.bytes / 1024)} KB)
          </div>
        )}
        {pickError && <Alert tone="danger">{pickError}</Alert>}

        {canEdit && (
          <div>
            <Button variant="primary" size="sm" loading={busy === 'save'} disabled={!dirty} onClick={save}>
              Save company branding
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
