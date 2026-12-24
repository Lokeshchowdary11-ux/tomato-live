import { useCallback, useEffect, useState } from 'react';
import { Moon, Sun, LogOut } from 'lucide-react';
import { fetchReadiness, setUnauthorizedHandler, type AuthUser, type ReadinessState } from './lib/api.ts';
import type { UserRole } from './shared/types.ts';
import { LandingPage } from './components/LandingPage.tsx';
import { AuthModal } from './components/AuthModal.tsx';
import { CustomerPortal } from './components/CustomerPortal.tsx';
import { RestaurantPortal } from './components/RestaurantPortal.tsx';
import { RiderPortal } from './components/RiderPortal.tsx';
import { AdminPortal } from './components/AdminPortal.tsx';
import { ToastStack, type ToastMessage } from './components/UiPrimitives.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';

type ViewMode = 'landing' | UserRole;

export default function App() {
  const [dark, setDark] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [view, setView] = useState<ViewMode>('landing');
  const [readiness, setReadiness] = useState<ReadinessState | null>(null);
  const [authModal, setAuthModal] = useState<{
    open: boolean;
    mode: 'login' | 'register';
    role: UserRole;
  }>({ open: false, mode: 'login', role: 'CUSTOMER' });
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  useEffect(() => {
    fetchReadiness()
      .then(setReadiness)
      .catch(() => setReadiness(null));
  }, []);

  const pushToast = useCallback((kind: ToastMessage['kind'], text: string) => {
    const id = crypto.randomUUID();
    setToasts((prev) => [...prev.slice(-3), { id, kind, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler((code) => {
      setToken(null);
      setUser(null);
      setView('landing');
      setAuthModal({ open: true, mode: 'login', role: 'CUSTOMER' });
      pushToast(
        'info',
        code === 'TOKEN_EXPIRED'
          ? 'Your session has expired. Please sign in again.'
          : 'Your session is no longer valid. Please sign in again.'
      );
    });
    return () => setUnauthorizedHandler(null);
  }, [pushToast]);

  const handleAuthenticated = (nextToken: string, nextUser: AuthUser) => {
    setToken(nextToken);
    setUser(nextUser);
    setView(nextUser.role);
    pushToast('success', `Signed in as ${nextUser.name} (${nextUser.role}).`);
  };

  const handleLogout = () => {
    setToken(null);
    setUser(null);
    setView('landing');
    pushToast('info', 'Signed out cleanly.');
  };

  const handleOpenDocs = () => {
    window.location.assign('/docs');
  };

  return (
    <div className="min-h-screen bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 transition-colors">
      {/* Top Bar: strict 3-zone contract */}
      <header className="sticky top-0 z-40 border-b border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-neutral-950/90 backdrop-blur-md">
        <div className="mx-auto max-w-7xl px-6 h-16 flex items-center justify-between gap-8">
          {/* Zone 1: Single-line brand wordmark */}
          <button
            type="button"
            onClick={() => setView('landing')}
            className="font-display text-lg font-extrabold tracking-tight text-neutral-900 dark:text-white whitespace-nowrap shrink-0"
          >
            Tomato <span className="text-tomato-500">Live</span>
          </button>

          {/* Zone 2: 4 concise single-line nav links */}
          {user ? (
            <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-neutral-600 dark:text-neutral-400">
              <button
                type="button"
                onClick={() => setView('landing')}
                className={`hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0 ${
                  view === 'landing' ? 'text-neutral-900 dark:text-white' : ''
                }`}
              >
                Overview
              </button>
              <button
                type="button"
                onClick={() => setView(user.role)}
                className={`hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0 ${
                  view === user.role ? 'text-tomato-500' : ''
                }`}
              >
                {user.role.charAt(0) + user.role.slice(1).toLowerCase()} Portal
              </button>
              <a
                href="/docs"
                className="hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0"
              >
                API Docs
              </a>
              <button
                type="button"
                onClick={() => setDark((d) => !d)}
                aria-label="Toggle color theme"
                className="inline-flex items-center gap-1.5 hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0"
              >
                {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                {dark ? 'Light' : 'Dark'}
              </button>
            </nav>
          ) : (
            <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-neutral-600 dark:text-neutral-400">
              <a
                href="#platform"
                className="hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0"
              >
                Platform
              </a>
              <a
                href="#architecture"
                className="hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0"
              >
                Architecture
              </a>
              <a
                href="#portals"
                className="hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0"
              >
                Portals
              </a>
              <a
                href="/docs"
                className="hover:text-neutral-900 dark:hover:text-white whitespace-nowrap shrink-0"
              >
                API Docs
              </a>
            </nav>
          )}

          {/* Zone 3: 1 primary action */}
          <div className="shrink-0">
            {user ? (
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-semibold text-neutral-900 dark:text-neutral-100 hover:bg-neutral-50 dark:hover:bg-neutral-900 whitespace-nowrap shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign Out
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setAuthModal({ open: true, mode: 'login', role: 'CUSTOMER' })}
                className="rounded-lg bg-tomato-500 px-4 py-2 text-xs font-semibold text-white hover:bg-tomato-600 transition-colors whitespace-nowrap shrink-0"
              >
                Sign In
              </button>
            )}
          </div>
        </div>
      </header>

      <main>
        <ErrorBoundary resetKey={view}>
          {view === 'landing' || !user || !token ? (
            <LandingPage
              readiness={readiness}
              onOpenAuth={(mode, role = 'CUSTOMER') =>
                setAuthModal({ open: true, mode, role })
              }
              onOpenDocs={handleOpenDocs}
            />
          ) : view === 'CUSTOMER' ? (
            <CustomerPortal token={token} user={user} onToast={pushToast} />
          ) : view === 'RESTAURANT' ? (
            <RestaurantPortal token={token} user={user} onToast={pushToast} />
          ) : view === 'RIDER' ? (
            <RiderPortal token={token} user={user} onToast={pushToast} />
          ) : (
            <AdminPortal token={token} user={user} onToast={pushToast} />
          )}
        </ErrorBoundary>
      </main>

      <AuthModal
        open={authModal.open}
        initialMode={authModal.mode}
        initialRole={authModal.role}
        emailConfigured={readiness?.dependencies.email_configured ?? true}
        onClose={() => setAuthModal((prev) => ({ ...prev, open: false }))}
        onAuthenticated={handleAuthenticated}
      />

      <ToastStack
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </div>
  );
}
