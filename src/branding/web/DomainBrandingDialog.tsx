// Modal for Admin → Domains to customize a domain's Company Logo, Company Display Name,
// and Direct-Domain Public Link Base URL (e.g. https://company.com/book/... & /sign/...)
// including one-click Cloudflare Worker Route setup that leaves the main website untouched.
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Building2, Globe, ImageUp, Sparkles, Trash2 } from 'lucide-react';
import { del, get, post, put } from '../../web/lib/api';
import { useAction, useInvalidate } from '../../web/lib/hooks';
import type { DomainInfo } from '../../web/lib/types';
import { Button } from '../../web/components/ui/button';
import { Field, Input } from '../../web/components/ui/form';
import { Alert, PageSpinner } from '../../web/components/ui/misc';
import { Dialog } from '../../web/components/ui/overlay';
import type { DirectDomainRouteResult, DomainBrandingInfo } from '../shared/types';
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
  const [publicBaseUrl, setPublicBaseUrl] = useState('');
  const [initialized, setInitialized] = useState(false);
  const [pendingLogo, setPendingLogo] = useState<{ dataUrl: string; name: string; bytes: number } | null>(null);
  const [pickError, setPickError] = useState('');
  const [routeResult, setRouteResult] = useState<DirectDomainRouteResult | null>(null);

  useEffect(() => {
    if (q.data && !initialized) {
      setCompanyName(q.data.companyName || '');
      setPublicBaseUrl(q.data.publicBaseUrl || '');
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

  const dirty =
    Boolean(pendingLogo) ||
    (initialized && (companyName.trim() !== (data?.companyName ?? '') || publicBaseUrl.trim() !== (data?.publicBaseUrl ?? '')));

  const save = () =>
    run(
      'save',
      async () => {
        await put(`/admin/domains/${domain.id}/branding`, {
          companyName: companyName.trim(),
          publicBaseUrl: publicBaseUrl.trim(),
          ...(pendingLogo ? { logoBase64: pendingLogo.dataUrl } : {}),
        });
        setPendingLogo(null);
        await invalidate(['admin', 'domain-branding', domain.id], ['admin', 'domains']);
        onClose();
      },
      'Company branding saved',
    );

  const setupDirectRoutes = () =>
    run(
      'routes',
      async () => {
        const cleanedHost = publicBaseUrl
          .trim()
          .replace(/^https?:\/\//i, '')
          .replace(/\/.*$/, '');
        const res = await post<DirectDomainRouteResult>(`/admin/domains/${domain.id}/branding/setup-routes`, {
          hostname: cleanedHost || domain.name,
        });
        setRouteResult(res);
        setPublicBaseUrl(res.publicBaseUrl);
        await invalidate(['admin', 'domain-branding', domain.id], ['admin', 'domains']);
      },
      `Direct domain routes enabled for ${domain.name}`,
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
      title={`Company branding for ${domain.name}`}
      description="Customize the company logo, display name, and direct booking/invite URL (e.g. https://yourdomain.com/book/...) for this domain."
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

          <Field
            label="Direct Booking & Invite Link Domain"
            hint={`Use your direct domain (e.g. https://${domain.name}) so booking links become https://${domain.name}/book/… and signing links become https://${domain.name}/sign/… instead of mail.${domain.name}.`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={publicBaseUrl}
                maxLength={255}
                onChange={(e) => setPublicBaseUrl(e.target.value)}
                placeholder={`https://${domain.name}`}
                className="min-w-[220px] flex-1 font-mono text-xs"
              />
              <Button
                size="sm"
                icon={<Globe className="h-3.5 w-3.5" />}
                loading={busy === 'routes'}
                onClick={setupDirectRoutes}
                title={`Creates Cloudflare Worker routes for /book/*, /sign/*, /api/public/*, and /oi-assets/* on ${domain.name} without touching your main website`}
              >
                Enable https://{domain.name}
              </Button>
            </div>
            <p className="mt-1.5 text-[11.5px] text-muted">
              <Sparkles className="mr-1 inline h-3 w-3 text-primary-text" />
              Clicking <strong>Enable https://{domain.name}</strong> configures path-only Cloudflare routes (<code>/book/*</code>, <code>/sign/*</code>, <code>/api/public/*</code>, <code>/oi-assets/*</code>) so your main website at <code>https://{domain.name}/</code> stays completely untouched.
            </p>
          </Field>

          {routeResult && (
            <Alert tone={routeResult.warning ? 'warning' : 'success'}>
              {routeResult.warning ? (
                routeResult.warning
              ) : (
                <>
                  Direct domain active at <strong>{routeResult.publicBaseUrl}</strong>! Booking and E-Sign invite links for <strong>{domain.name}</strong> now use{' '}
                  <code>{routeResult.publicBaseUrl}/book/…</code> and <code>{routeResult.publicBaseUrl}/sign/…</code>.
                </>
              )}
            </Alert>
          )}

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
