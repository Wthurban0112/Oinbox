// OpenInbox Worker entry points: the API (fetch), inbound mail from Email Routing (email), and
// background jobs (scheduled).
import type { Env } from './env';
import { app } from './app';
import { handleEmail } from './services/inbound';
import { handleScheduled } from './cron';
import { logError } from './lib/log';
import { ensureMigrated } from './db/migrate';
import { setConfiguredAppName } from './db/settings';
import {
  handleBookingsSubdomainRequest,
  isPublicBookingPageRequest,
  PUBLIC_BOOKING_CSP,
} from '../booking/worker/subdomain';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    setConfiguredAppName(env.APP_NAME);
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return app.fetch(request, env, ctx);
    }
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (isPublicBookingPageRequest(request)) {
        const ct = (assetRes.headers.get('content-type') ?? '').toLowerCase();
        if (ct.includes('text/html')) {
          const headers = new Headers(assetRes.headers);
          headers.set('Content-Security-Policy', PUBLIC_BOOKING_CSP);
          return new Response(assetRes.body, {
            status: assetRes.status,
            statusText: assetRes.statusText,
            headers,
          });
        }
      }
      return assetRes;
    }
    const subRes = await handleBookingsSubdomainRequest(request, env);
    if (subRes) return subRes;
    return app.fetch(request, env, ctx);
  },

  async email(message, env, ctx) {
    setConfiguredAppName(env.APP_NAME);
    try {
      await ensureMigrated(env.DB);
      await handleEmail(message, env, ctx);
    } catch (e) {
      // Rethrowing makes Email Routing answer with a temporary failure, so the sending server
      // retries later instead of the message being lost.
      logError('inbound.failed', e, { to: message.to, size: message.rawSize });
      throw e;
    }
  },

  async scheduled(controller, env, ctx) {
    setConfiguredAppName(env.APP_NAME);
    ctx.waitUntil(ensureMigrated(env.DB).then(() => handleScheduled(controller, env)));
  },
} satisfies ExportedHandler<Env>;
