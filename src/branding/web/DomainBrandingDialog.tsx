// Modal for Admin → Domains to customize a domain's Company Logo & Company Name
// used on public Booking pages, E-Signature invites, public signing portals, and PDFs.
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Building2, ImageUp, Trash2 } from 'lucide-react';
import { del, get, put } from '../../web/lib/api';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import type { DomainInfo } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Field, Input } from '../../web/components/ui/form';
import { Alert, PageSpinner } from '../../web/components/ui/misc';
import { Dialog } from '../../web/components/ui/overlay';
import type { DomainBrandingInfo } from '../shared/types';
import { prepareCompanyLogoDataUrl } from './logoUpload';

export function DomainBrandingDialog({ domain, onClose }: { domain: DomainInfo; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['admin', 'domain-branding', domain.id],
    queryFn: () => get<DomainBrandingInfo>(`/admin/domains/${domain.id}/branding`),
  });
  const invalidate = useInvalidate();
  const { run, busy } = useAction();
  const fileRef = useRef<HTMLInputElement>(null);

  const [companyName, setCompanyName] = useState('');
  const [initialized, setInitialized] = useState(false);
  const [pendingLogo, setPendingLogo] = useState<{ dataUrl: string; name: string; bytes: number } | null>(null);
  const [pickError, setPickError] = useState('');

  useEffect(() => {
    if (q.data && !initialized) {
      setCompanyName(q.data.companyName || '');
      setInitialized(true);
    }
  }, [q.data, initialized]);

  const data = q.data;
  const previewSrc = pendingLogo?.dataUrl ?? data?.logoUrl ?? null;
  const previewName = companyName.trim() || domain.name;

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

  const dirty = Boolean(pendingLogo) || (initialized && companyName.trim() !== (data?.companyName ?? ''));

  const save = () =>
    run(
      'save',
      async () => {
        await put(`/admin/domains/${domain.id}/branding`, {
          companyName: companyName.trim(),
          ...(pendingLogo ? { logoBase64: pendingLogo.dataUrl } : {}),
        });
        setPendingLogo(null);
        await invalidate(['admin', 'domain-branding', domain.id], ['admin', 'domains']);
        onClose();
      },
      'Company branding saved',
    );

  const removeLogo = () =>
    run(
      'remove',
      async () => {
        await del(`/admin/domains/${domain.id}/branding/logo`);
        setPendingLogo(null);
        await invalidate(['admin', 'domain-branding', domain.id], ['admin', 'domains']);
      },
      'Company logo removed',
    );

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={`Company logo for ${domain.name}`}
      description="Shown instead of the OpenInbox logo on public Booking pages, booking confirmation emails, E-Signature invites, public signing portals, and generated/sealed PDFs for this domain."
      footerStart={
        data?.hasLogo ? (
          <Button variant="ghost" icon={<Trash2 />} loading={busy === 'remove'} onClick={removeLogo}>
            Remove logo
          </Button>
        ) : undefined
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy === 'save'} disabled={!dirty} onClick={save}>
            Save branding
          </Button>
        </>
      }
    >
      {q.isLoading ? (
        <PageSpinner />
      ) : (
        <div className="space-y-4">
          <Field
            label="Company Display Name (Optional)"
            hint={`Shown alongside your logo on Booking pages, invite emails, and PDF certificates. Defaults to your mailbox Business Label or "${domain.name}".`}
          >
            <Input
              value={companyName}
              maxLength={80}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder={`e.g. ${domain.name.split('.')[0]?.replace(/^\w/, (c) => c.toUpperCase()) || 'Acme'} Inc.`}
            />
          </Field>

          <div className="space-y-2">
            <div className="text-xs font-medium text-fg">Company Logo</div>
            <div className="flex flex-wrap items-center gap-3.5 rounded-xl border border-border bg-surface-2/40 p-3.5">
              <div className="grid h-14 min-w-[120px] max-w-[200px] place-items-center rounded-lg border border-border bg-white px-3 py-2">
                {previewSrc ? (
                  <img src={previewSrc} alt={previewName} className="max-h-10 max-w-[170px] object-contain" />
                ) : (
                  <Building2 className="h-6 w-6 text-slate-400" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">
                  {pendingLogo ? `${pendingLogo.name} (${Math.round(pendingLogo.bytes / 1024)} KB)` : data?.hasLogo ? 'Custom company logo active' : 'No custom logo uploaded'}
                </div>
                <div className="mt-0.5 text-xs text-muted">
                  PNG, JPG, WebP, or SVG. Transparent horizontal or square logos work best (automatically optimized for web, email &amp; PDFs).
                </div>
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg"
                className="sr-only"
                onChange={(e) => onFileSelected(e.target.files?.[0])}
              />
              <Button size="sm" icon={<ImageUp />} onClick={() => fileRef.current?.click()}>
                {previewSrc ? 'Replace logo' : 'Upload logo'}
              </Button>
            </div>
            {pickError && <Alert tone="danger">{pickError}</Alert>}
          </div>

          {previewSrc && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted">Live header preview (Booking page &amp; PDF Certificate)</div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="flex items-center justify-between rounded-lg border border-border bg-surface px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <img src={previewSrc} alt="" className="h-7 max-w-[110px] object-contain" />
                    <span className="truncate text-xs font-semibold">{previewName}</span>
                  </div>
                  <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted">Booking</span>
                </div>
                <div className="flex items-center justify-between rounded-lg bg-slate-900 px-3.5 py-2.5 text-white">
                  <div className="min-w-0">
                    <div className="truncate text-[10px] font-bold tracking-wide">CERTIFICATE OF COMPLETION</div>
                    <div className="truncate text-[10px] text-slate-300">{previewName}</div>
                  </div>
                  <div className="ml-2 grid h-8 shrink-0 place-items-center rounded bg-white px-2">
                    <img src={previewSrc} alt="" className="max-h-6 max-w-[70px] object-contain" />
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
