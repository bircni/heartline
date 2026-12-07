import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type FormEvent, useEffect, useState } from 'react';
import { Icon } from '../components/Icon.tsx';
import { SiteLogo } from '../components/Shell.tsx';
import { ThemeMenu } from '../components/ThemeMenu.tsx';
import { Notice } from '../components/ui.tsx';
import { useBootstrap, useMe, useSiteTitle } from '../lib/api.ts';
import { authClient, authorizeUrlFrom, isOAuthContinuation } from '../lib/auth.ts';
import { withBase } from '../lib/base.ts';

/** A path on this site to return to after signing in; anything else (other hosts, `//x`) falls back to admin. */
export function safeRedirect(value: string | null): string {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\')
    ? value
    : '/admin';
}

/** Text for the `error` that better-auth puts on the login URL when a single sign-on is refused. */
export function signInError(code: string): string {
  if (code === 'account_not_linked')
    return 'A user with this e-mail address already exists here, so single sign-on cannot take it over. Sign in as before, or ask an admin to delete that user first.';
  return code.replace(/_/g, ' ');
}

export function LoginPage() {
  const boot = useBootstrap();
  const me = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const search = typeof window === 'undefined' ? '' : window.location.search;
  const oauth = isOAuthContinuation(search);
  const errorParam = new URLSearchParams(search).get('error');
  const next = safeRedirect(new URLSearchParams(search).get('redirect'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(errorParam ? signInError(errorParam) : null);
  const [busy, setBusy] = useState(false);

  // Already signed in (e.g. back from Gitea): resume the MCP authorization or go to the admin area.
  useEffect(() => {
    if (!me.data) return;
    if (oauth) window.location.assign(authorizeUrlFrom(search));
    else void navigate({ href: next });
  }, [me.data, oauth, search, navigate, next]);

  const finish = async (data: unknown) => {
    const url = (data as { url?: string; redirect?: boolean } | null)?.url;
    if (oauth && url) {
      window.location.assign(url);
      return;
    }
    await qc.invalidateQueries({ queryKey: ['me'] });
    void navigate({ href: next });
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await authClient.signIn.email({ email, password });
    setBusy(false);
    if (res.error) setError(res.error.message ?? 'Sign-in failed');
    else await finish(res.data);
  };

  const social = async (provider: string) => {
    setBusy(true);
    // The server redirects to these after the provider's sign-in, so they carry the sub-path.
    const callbackURL = withBase(oauth ? `/login${search}` : next);
    const res = await authClient.signIn.social({
      provider,
      callbackURL,
      errorCallbackURL: withBase(`/login${oauth ? search : ''}`),
    });
    if (res.error) {
      setBusy(false);
      setError(res.error.message ?? 'Sign-in failed');
    }
  };

  const site = boot.data?.site;
  const title = useSiteTitle();
  const providers = boot.data?.auth.oidc ?? [];
  const local = boot.data?.auth.local ?? true;

  return (
    <div className="flex min-h-screen justify-center px-4 pb-20 pt-[12vh]">
      <div className="absolute right-4 top-4">
        <ThemeMenu />
      </div>
      <div className="w-full max-w-[360px]">
        <div className="flex flex-col items-center text-center">
          <SiteLogo size={40} />
          <h1 className="m-0 mt-4 text-2xl font-semibold tracking-[-0.01em]">
            {oauth ? 'Sign in to connect' : `Sign in to ${title}`}
          </h1>
          <p className="m-0 mt-1 text-sec">
            {oauth
              ? 'An application wants to access this status page'
              : (site?.description ?? window.location.host)}
          </p>
        </div>
        <div className="card mt-6 p-5">
          {error && (
            <div className="mb-4" role="alert">
              <Notice tone="bad">{error}</Notice>
            </div>
          )}
          {providers.map((p, i) => (
            <button
              key={p.id}
              type="button"
              disabled={busy}
              onClick={() => void social(p.id)}
              className={`h-9 w-full ${i === 0 ? 'btn-primary' : 'btn mt-2'}`}
            >
              <Icon name={/gitea/i.test(p.id) ? 'gitea' : 'key'} size={16} />
              Continue with {p.name}
            </button>
          ))}
          {providers.length > 0 && local && (
            <div aria-hidden="true" className="my-4 flex items-center gap-2 text-xs text-sec">
              <span className="h-px flex-1 bg-hair" />
              or
              <span className="h-px flex-1 bg-hair" />
            </div>
          )}
          {local && (
            <form onSubmit={(e) => void onSubmit(e)}>
              <label htmlFor="email" className="label">
                E-mail
              </label>
              <input
                id="email"
                className="field"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <label htmlFor="password" className="label mt-3">
                Password
              </label>
              <input
                id="password"
                className="field"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="submit"
                disabled={busy}
                className={`mt-4 h-9 w-full ${providers.length ? 'btn' : 'btn-primary'}`}
              >
                {busy ? 'Signing in…' : 'Sign in'}
              </button>
            </form>
          )}
          {!local && providers.length === 0 && (
            <Notice>No sign-in method is configured in status.yaml</Notice>
          )}
        </div>
        <p className="mt-4 text-center text-xs text-sec">Accounts are managed by your administrator</p>
      </div>
    </div>
  );
}
