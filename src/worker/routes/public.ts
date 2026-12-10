// Unauthenticated public API endpoints:
//   - /api/public/book/*   (modular booking router from src/booking/worker/routes.ts)
//   - /api/public/sign/*   (modular e-signature router from src/esign/worker/routes.ts)
//   - /api/public/brand/*  (modular per-domain company logo endpoint from src/branding/routes.ts)
import { Hono } from 'hono';
import type { AppBindings } from '../types';
import { publicBookingRoutes } from '../../booking/worker/routes';
import { publicEsignRoutes } from '../../esign/worker/routes';
import { publicBrandingRoutes } from '../../branding/routes';

export const publicRoutes = new Hono<AppBindings>();

publicRoutes.route('/', publicBookingRoutes);
publicRoutes.route('/', publicEsignRoutes);
publicRoutes.route('/', publicBrandingRoutes);
