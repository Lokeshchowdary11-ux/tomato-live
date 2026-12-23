import { useEffect, useState, type FormEvent } from 'react';
import { X, Loader2, ArrowLeft, MailCheck } from 'lucide-react';
import { apiRequest, type AuthUser, ApiClientError } from '../lib/api.ts';
import type { UserRole } from '../shared/types.ts';

type AuthMode = 'login' | 'register' | 'forgot' | 'reset';

interface AuthModalProps {
  open: boolean;
  initialMode: 'login' | 'register';
  initialRole: UserRole;
  emailConfigured?: boolean;
  onClose: () => void;
  onAuthenticated: (token: string, user: AuthUser) => void;
}

export function AuthModal({
  open,
  initialMode,
  initialRole,
  emailConfigured = true,
  onClose,
  onAuthenticated,
}: AuthModalProps) {
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [role, setRole] = useState<UserRole>(initialRole);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [name, setName] = useState('');
  const [restaurantName, setRestaurantName] = useState('');
  const [address, setAddress] = useState('');
  const [loading, setLoading] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setMode(initialMode);
      setRole(initialRole);
      setError(null);
      setNotice(null);
      setResetCode('');
      setConfirmPassword('');
    }
  }, [open, initialMode, initialRole]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setTimeout(() => setResendCooldown((prev) => prev - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [resendCooldown]);

  if (!open) return null;

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
    setNotice(null);
  };

  const requestResetCode = async () => {
    if (!emailConfigured) {
      setError('Password reset via email is disabled because no email provider is configured on this server.');
      return;
    }
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const res = await apiRequest<{ message: string; expires_in_minutes: number }>(
        '/api/auth/forgot-password',
        {
          method: 'POST',
          body: { email },
        }
      );
      setMode('reset');
      setResetCode('');
      setPassword('');
      setConfirmPassword('');
      setResendCooldown(30);
      setNotice(res.message);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError('Unable to reach authentication server.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    if (mode === 'forgot') {
      await requestResetCode();
      return;
    }

    if (mode === 'reset') {
      if (!/^\d{6}$/.test(resetCode.trim())) {
        setError('Enter the 6-digit verification code sent to your email.');
        return;
      }
      if (password !== confirmPassword) {
        setError('New passwords do not match.');
        return;
      }
      setLoading(true);
      try {
        const res = await apiRequest<{ reset: boolean; message: string }>(
          '/api/auth/reset-password',
          {
            method: 'POST',
            body: {
              email,
              code: resetCode.trim(),
              newPassword: password,
            },
          }
        );
        setMode('login');
        setPassword('');
        setConfirmPassword('');
        setResetCode('');
        setNotice(res.message || 'Password updated. Sign in with your new password.');
      } catch (err) {
        if (err instanceof ApiClientError) {
          setError(err.message);
        } else {
          setError('Unable to reach authentication server.');
        }
      } finally {
        setLoading(false);
      }
      return;
    }

    setLoading(true);
    try {
      const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const body =
        mode === 'login'
          ? { email, password }
          : {
              email,
              password,
              name,
              role,
              ...(role === 'RESTAURANT' ? { restaurantName: restaurantName || name } : {}),
              ...(address ? { address } : {}),
            };
      const res = await apiRequest<{ token: string; user: AuthUser }>(endpoint, {
        method: 'POST',
        body,
      });
      onAuthenticated(res.token, res.user);
      onClose();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(`${err.message} (${err.code})`);
      } else {
        setError('Unable to reach authentication server.');
      }
    } finally {
      setLoading(false);
    }
  };

  const titleByMode: Record<AuthMode, string> = {
    login: 'Sign in to Tomato Live',
    register: 'Create your account',
    forgot: 'Reset your password',
    reset: 'Enter verification code',
  };

  const subtitleByMode: Record<AuthMode, string> = {
    login: 'JWT tokens are stored strictly in session memory.',
    register: 'JWT tokens are stored strictly in session memory.',
    forgot: "We'll email a 6-digit verification code to your account address.",
    reset: `Enter the 6-digit code sent to ${email || 'your email'}.`,
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="auth-modal-title" className="font-display text-xl font-bold text-neutral-900 dark:text-white">
              {titleByMode[mode]}
            </h2>
            <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
              {subtitleByMode[mode]}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="rounded-lg p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {(mode === 'login' || mode === 'register') && (
          <div className="mt-5 grid grid-cols-2 gap-1 rounded-lg bg-neutral-100 dark:bg-neutral-800 p-1">
            <button
              type="button"
              onClick={() => switchMode('login')}
              className={`rounded-md py-1.5 text-xs font-semibold transition-colors ${
                mode === 'login'
                  ? 'bg-white dark:bg-neutral-900 text-neutral-900 dark:text-white shadow-xs'
                  : 'text-neutral-600 dark:text-neutral-400'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => switchMode('register')}
              className={`rounded-md py-1.5 text-xs font-semibold transition-colors ${
                mode === 'register'
                  ? 'bg-white dark:bg-neutral-900 text-neutral-900 dark:text-white shadow-xs'
                  : 'text-neutral-600 dark:text-neutral-400'
              }`}
            >
              Register
            </button>
          </div>
        )}

        {(mode === 'forgot' || mode === 'reset') && (
          <button
            type="button"
            onClick={() => switchMode(mode === 'reset' ? 'forgot' : 'login')}
            className="mt-4 inline-flex items-center gap-1.5 text-xs font-medium text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {mode === 'reset' ? 'Change email address' : 'Back to Sign In'}
          </button>
        )}

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          {mode === 'register' && (
            <>
              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Role
                </label>
                <div className="grid grid-cols-4 gap-1 rounded-lg bg-neutral-100 dark:bg-neutral-800 p-1">
                  {(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] as UserRole[]).map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setRole(r)}
                      className={`rounded-md py-1.5 text-[11px] font-semibold transition-colors ${
                        role === r
                          ? 'bg-white dark:bg-neutral-900 text-tomato-600 dark:text-tomato-500 shadow-xs'
                          : 'text-neutral-600 dark:text-neutral-400'
                      }`}
                    >
                      {r.charAt(0) + r.slice(1).toLowerCase()}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                  Full name
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ananya Rao"
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-white"
                />
              </div>

              {role === 'RESTAURANT' && (
                <div>
                  <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                    Restaurant name
                  </label>
                  <input
                    type="text"
                    required
                    value={restaurantName}
                    onChange={(e) => setRestaurantName(e.target.value)}
                    placeholder="Forno San Marzano"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-white"
                  />
                </div>
              )}

              {(role === 'CUSTOMER' || role === 'RESTAURANT') && (
                <div>
                  <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                    Address (optional)
                  </label>
                  <input
                    type="text"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder="Brodipet 4th Lane"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-white"
                  />
                </div>
              )}
            </>
          )}

          {mode !== 'reset' && (
            <div>
              <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                Email address
              </label>
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@tomatolive.local"
                className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-white"
              />
            </div>
          )}

          {mode === 'reset' && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300">
                  6-digit email verification code
                </label>
                <button
                  type="button"
                  disabled={loading || resendCooldown > 0}
                  onClick={() => void requestResetCode()}
                  className="text-[11px] font-medium text-tomato-600 dark:text-tomato-400 hover:underline disabled:opacity-50 disabled:no-underline"
                >
                  {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend code'}
                </button>
              </div>
              <input
                type="text"
                required
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                pattern="\d{6}"
                value={resetCode}
                onChange={(e) => setResetCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
                className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-center font-mono text-lg font-semibold tracking-[0.4em] text-neutral-900 dark:text-white"
              />
            </div>
          )}

          {(mode === 'login' || mode === 'register' || mode === 'reset') && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300">
                  {mode === 'reset' ? 'New password' : 'Password'}
                </label>
                {mode === 'login' && (
                  <button
                    type="button"
                    disabled={!emailConfigured}
                    title={emailConfigured ? 'Reset password via email verification code' : 'Email delivery not configured on this server'}
                    onClick={() => switchMode('forgot')}
                    className="text-[11px] font-medium text-tomato-600 dark:text-tomato-400 hover:underline disabled:opacity-45 disabled:no-underline disabled:cursor-not-allowed"
                  >
                    {emailConfigured ? 'Forgot password?' : 'Reset unavailable (no SMTP)'}
                  </button>
                )}
              </div>
              <input
                type="password"
                required
                minLength={mode === 'login' ? 1 : 8}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'login' ? 'Enter your password' : 'Minimum 8 characters'}
                className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-white"
              />
            </div>
          )}

          {mode === 'reset' && (
            <div>
              <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                Confirm new password
              </label>
              <input
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter your new password"
                className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-white"
              />
            </div>
          )}

          {notice && (
            <div className="flex items-start gap-2 rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-300">
              <MailCheck className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{notice}</span>
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          {mode === 'forgot' && !emailConfigured && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              Email delivery is not configured on this server. Sign in and registration remain active without email setup.
            </div>
          )}

          <button
            type="submit"
            disabled={loading || ((mode === 'forgot' || mode === 'reset') && !emailConfigured)}
            className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-tomato-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-tomato-600 disabled:opacity-60 transition-colors"
          >
            {loading && <Loader2 className="h-4 w-4 animate-spin" />}
            {mode === 'login'
              ? 'Sign In'
              : mode === 'register'
                ? 'Create Account'
                : mode === 'forgot'
                  ? 'Send Reset Code'
                  : 'Update Password'}
          </button>
        </form>
      </div>
    </div>
  );
}
