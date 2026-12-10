// Shared types and constants for per-domain company branding (Booking, E-Sign invites, PDFs).

export const MAX_COMPANY_LOGO_BYTES = 512 * 1024; // 512 KB raw PNG or JPEG

export type CompanyLogoMime = 'image/png' | 'image/jpeg';

export interface DomainBrandingInfo {
  domainId: number;
  domainName: string;
  companyName: string;
  publicBaseUrl: string;
  hasLogo: boolean;
  logoUrl: string | null;
  updatedAt: number | null;
  canEdit?: boolean;
}

export interface DirectDomainRouteResult {
  hostname: string;
  publicBaseUrl: string;
  routes: Array<{ pattern: string; status: 'created' | 'exists' }>;
  dnsMode: 'existing_proxied' | 'existing_dns_only' | 'created_proxied';
  warning?: string;
}
