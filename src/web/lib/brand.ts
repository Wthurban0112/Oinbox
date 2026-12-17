// Configurable white-label brand helpers for the web app.
// Resolution priority:
//   1. Runtime D1 / Worker APP_NAME value returned by /api/auth/session (`session.instanceName`)
//   2. Build-time VITE_APP_NAME / APP_NAME injected by Vite (`__APP_NAME__`)
//   3. Shared fallback constant (`APP_NAME` -> "Agentic")
import { APP_NAME } from '../../shared/constants';

declare const __APP_NAME__: string | undefined;

const BUILD_APP_NAME =
  (import.meta.env.VITE_APP_NAME as string | undefined)?.trim() ||
  (typeof __APP_NAME__ === 'string' ? __APP_NAME__.trim() : '') ||
  APP_NAME;

export const DEFAULT_BRAND_NAME: string = BUILD_APP_NAME || APP_NAME;

export function resolveBrandName(instanceName?: string | null): string {
  const clean = (instanceName ?? '').trim();
  return clean || DEFAULT_BRAND_NAME;
}

// Extracts the first alphanumeric letter (uppercased) for the blue square monogram icon.
export function brandMonogram(name?: string | null): string {
  const clean = resolveBrandName(name);
  const match = clean.match(/[\p{L}\p{N}]/u);
  return (match?.[0] ?? clean.charAt(0) ?? 'A').toUpperCase();
}
