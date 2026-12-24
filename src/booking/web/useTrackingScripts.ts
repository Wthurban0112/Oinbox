// React/SPA-safe custom tracking script loader for UNAUTHENTICATED PUBLIC BOOKING PAGES ONLY.
// Parses configured <script> tags or bare https:// URLs and mounts real document.createElement('script')
// nodes into document.head (browsers do not execute external scripts injected via innerHTML).
// Prevents duplicate injection and removes all mounted scripts on unmount or script change.
import { useEffect } from 'react';
import { parseTrackingScripts } from '../shared/tracking';

const TRACKING_MARKER_ATTR = 'data-oi-booking-tracking';
const TRACKING_KEY_ATTR = 'data-oi-tracking-key';

export function useBookingTrackingScripts(rawScript: string | null | undefined): void {
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const parsed = parseTrackingScripts(rawScript);
    if (!parsed.length) return;

    const mounted: HTMLScriptElement[] = [];

    for (let i = 0; i < parsed.length; i++) {
      const desc = parsed[i];
      const key = desc.src ? `src:${desc.src}` : `inline:${i}:${desc.inlineCode ?? ''}`;

      // Prevent duplicate injection (e.g. React StrictMode or re-renders).
      const existing = Array.from(document.head.querySelectorAll<HTMLScriptElement>(`script[${TRACKING_MARKER_ATTR}="1"]`)).find(
        (el) => el.getAttribute(TRACKING_KEY_ATTR) === key,
      );
      if (existing) continue;

      const script = document.createElement('script');
      script.setAttribute(TRACKING_MARKER_ATTR, '1');
      script.setAttribute(TRACKING_KEY_ATTR, key);

      if (desc.type) script.type = desc.type;
      if (desc.id) script.id = desc.id;
      if (desc.async) script.async = true;
      if (desc.defer) script.defer = true;
      if (desc.crossOrigin) script.crossOrigin = desc.crossOrigin;
      if (desc.referrerPolicy) script.referrerPolicy = desc.referrerPolicy;
      if (desc.dataAttrs) {
        for (const [k, v] of Object.entries(desc.dataAttrs)) {
          script.setAttribute(k, v);
        }
      }

      if (desc.src) {
        script.src = desc.src;
      } else if (desc.inlineCode) {
        script.textContent = desc.inlineCode;
      }

      document.head.appendChild(script);
      mounted.push(script);
    }

    return () => {
      for (const el of mounted) {
        el.remove();
      }
    };
  }, [rawScript]);
}
