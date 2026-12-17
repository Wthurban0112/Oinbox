import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { useSession } from './lib/session';
import { DEFAULT_BRAND_NAME, resolveBrandName } from './lib/brand';
import { errorText } from './lib/api';
import { PageSpinner } from './components/ui/misc';
import { Button } from './components/ui/button';
import { SetupPage } from './pages/setup/SetupPage';
import { LoginPage } from './pages/auth/LoginPage';
import { RecoverPage } from './pages/auth/RecoverPage';
import { TwoFactorPage } from './pages/auth/TwoFactorPage';
import { ChangePasswordPage } from './pages/auth/ChangePasswordPage';
import { AppShell } from './components/layout/AppShell';

// Larger areas load on demand (the mail client pulls in the rich text editor).
const MailPage = lazy(() => import('./pages/mail/MailPage'));
const AdminRoutes = lazy(() => import('./pages/admin/AdminRoutes'));
const SettingsPage = lazy(() => import('./pages/settings/SettingsPage'));
const CalendarBookingPage = lazy(() => import('../booking/web/CalendarBookingPage'));
const ContractsEsignPage = lazy(() => import('../esign/web/ContractsEsignPage'));
const PublicBookPage = lazy(() => import('../booking/web/PublicBookPage'));
const PublicBookingDirectoryPage = lazy(() => import('../booking/web/PublicBookingDirectoryPage'));
const PublicCancelPage = lazy(() => import('../booking/web/PublicCancelPage'));
const PublicSignPage = lazy(() => import('../esign/web/PublicSignPage'));

function getBookingsPortalDomain(): string | null {
  if (typeof window === 'undefined') return null;
  const host = window.location.hostname.toLowerCase();
  if (!host.startsWith('bookings.')) return null;
  const domain = host.slice('bookings.'.length);
  return domain.includes('.') ? domain : null;
}

function AuthenticatedApp() {
  const { data: session, isLoading, error, refetch } = useSession();
  const brandName = resolveBrandName(session?.instanceName);

  useEffect(() => {
    document.title = brandName;
  }, [brandName]);

  if (isLoading) return <PageSpinner />;
  if (!session) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm text-muted">{DEFAULT_BRAND_NAME} could not reach its API: {errorText(error)}</p>
        <Button onClick={() => refetch()}>Try again</Button>
      </div>
    );
  }
  if (!session.setupComplete) {
    return (
      <Routes>
        <Route path="*" element={<SetupPage />} />
      </Routes>
    );
  }
  const user = session.user;
  if (!user) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/recover" element={<RecoverPage />} />
        <Route path="*" element={<Navigate to={`/login${location.pathname !== '/' ? `?next=${encodeURIComponent(location.pathname + location.search)}` : ''}`} replace />} />
      </Routes>
    );
  }
  if (user.mfaPending) return <TwoFactorPage />;
  if (user.mustChangePassword) return <ChangePasswordPage forced />;
  const isAdmin = user.role === 'owner' || user.role === 'admin';
  return (
    <Suspense fallback={<PageSpinner />}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/mail/*" element={<MailPage />} />
          <Route path="/calendar/*" element={<CalendarBookingPage />} />
          <Route path="/scheduling/*" element={<Navigate to="/calendar" replace />} />
          <Route path="/esign/*" element={<ContractsEsignPage />} />
          {isAdmin && <Route path="/admin/*" element={<AdminRoutes />} />}
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Navigate to={isAdmin ? '/admin' : '/mail'} replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

export function App() {
  const loc = useLocation();
  const bookingsDomain = getBookingsPortalDomain();
  if (bookingsDomain) {
    return (
      <Suspense fallback={<PageSpinner />}>
        <Routes>
          <Route path="/" element={<PublicBookingDirectoryPage domain={bookingsDomain} />} />
          <Route path="/cancel/:cancel_token" element={<PublicCancelPage />} />
          <Route path="/book/cancel/:cancel_token" element={<PublicCancelPage />} />
          <Route path="/sign/:signing_token" element={<PublicSignPage />} />
          <Route path="/book/:username/:slug" element={<PublicBookPage />} />
          <Route path="/:username/:slug" element={<PublicBookPage />} />
          <Route path="/:slug" element={<PublicBookPage portalDomain={bookingsDomain} />} />
          <Route path="*" element={<PublicBookingDirectoryPage domain={bookingsDomain} />} />
        </Routes>
      </Suspense>
    );
  }
  if (loc.pathname.startsWith('/book/') || loc.pathname.startsWith('/sign/')) {
    return (
      <Suspense fallback={<PageSpinner />}>
        <Routes>
          <Route path="/book/cancel/:cancel_token" element={<PublicCancelPage />} />
          <Route path="/book/:username/:slug" element={<PublicBookPage />} />
          <Route path="/sign/:signing_token" element={<PublicSignPage />} />
        </Routes>
      </Suspense>
    );
  }
  return <AuthenticatedApp />;
}
