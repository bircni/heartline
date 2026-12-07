import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { SiteLogo } from '../components/Shell.tsx';
import { Notice } from '../components/ui.tsx';
import { api, useMe } from '../lib/api.ts';
import { authClient } from '../lib/auth.ts';

export const SCOPE_TEXT: Record<string, string> = {
  openid: 'Know who you are',
  profile: 'See your name',
  email: 'See your e-mail address',
  offline_access: 'Stay connected without asking again',
  'status:read': 'Read services, uptime and incidents',
  'status:write':
    'Post incidents and postmortems, schedule maintenance, edit templates, run and pause checks',
  'status:admin':
    'Full control: add, change and delete monitors and groups, delete incidents, renew push URLs, see subscriber e-mail addresses and remove subscribers, read the audit log, test plugins and notifiers',
};

// A status scope includes the ones below it, so a client asking only for status:admin can also write.
const IMPLIED: Record<string, string[]> = {
  'status:write': ['status:read'],
  'status:admin': ['status:read', 'status:write'],
};

/** A client's own name, cut short: one named by a metadata URL takes it from a document of up to 5 KB. */
export const clientLabel = (name: string | undefined) =>
  name && name.length > 100 ? `${name.slice(0, 99)}…` : name;

/**
 * Where the browser takes the authorization code. Anyone can register a client under any name, so the
 * host is what tells an app on this computer from a website.
 */
export function redirectTarget(uri: string | null): { host: string; local: boolean } | null {
  let u: URL;
  try {
    u = new URL(uri ?? '');
  } catch {
    return null;
  }
  // A custom scheme opens an app installed on this computer.
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return { host: u.host ? `${u.protocol}//${u.host}` : u.protocol, local: true };
  const local =
    u.hostname === 'localhost' ||
    u.hostname === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname);
  return { host: u.host, local };
}

export function ConsentPage() {
  const params = new URLSearchParams(window.location.search);
  const clientId = params.get('client_id') ?? '';
  const requested = (params.get('scope') ?? '').split(' ').filter(Boolean);
  const scopes = [...new Set(requested.flatMap((s) => [...(IMPLIED[s] ?? []), s]))];
  const target = redirectTarget(params.get('redirect_uri'));
  const me = useMe();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const client = useQuery({
    queryKey: ['oauth-client', clientId],
    queryFn: () =>
      api<{ client_name?: string; client_uri?: string }>(
        `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
      ),
    enabled: Boolean(clientId),
    refetchInterval: false,
  });

  const decide = async (accept: boolean) => {
    setBusy(true);
    setError(null);
    const res = await authClient.$fetch<{ url?: string }>('/oauth2/consent', {
      method: 'POST',
      body: { accept },
    });
    if (res.error || !res.data?.url) {
      setBusy(false);
      setError(res.error?.message ?? 'Could not complete the authorization.');
      return;
    }
    window.location.assign(res.data.url);
  };

  const name =
    clientLabel(client.data?.client_name) ?? (client.isPending && clientId ? null : 'An application');
  return (
    <div className="flex min-h-screen justify-center px-4 pb-20 pt-[12vh]">
      <div className="w-full max-w-[400px]">
        <div className="flex flex-col items-center text-center">
          <SiteLogo size={40} />
          <h1 className="m-0 mt-4 text-2xl font-semibold tracking-[-0.01em]">
            {name ? `Allow ${name}?` : 'Loading…'}
          </h1>
          <p className="m-0 mt-1 text-sec">
            {me.data
              ? `Signed in as ${me.data.name}. Access is limited by your role (${me.data.role}).`
              : 'Checking your session…'}
          </p>
        </div>
        <div className="card mt-6 overflow-hidden">
          <div className="px-4 pb-2 pt-4 text-xs font-medium text-sec">
            {name ?? 'The application'} will be able to
          </div>
          {scopes.map((s) => (
            <div key={s} className="border-t border-hair px-4 py-2">
              {SCOPE_TEXT[s] ?? s}
            </div>
          ))}
        </div>
        {target && (
          <div className="mt-3">
            <Notice tone={target.local ? 'neutral' : 'warn'}>
              {target.local ? 'Access goes to an app on this computer: ' : 'Access goes to the website '}
              <strong className="break-all">{target.host}</strong>.{' '}
              {!target.local && 'Allow only if you are connecting an app on that site.'}
            </Notice>
          </div>
        )}
        {error && (
          <div className="mt-3" role="alert">
            <Notice tone="bad">{error}</Notice>
          </div>
        )}
        <div className="mt-4 flex gap-2">
          <button type="button" className="btn h-9 flex-1" disabled={busy} onClick={() => void decide(false)}>
            Deny
          </button>
          <button
            type="button"
            className="btn-primary h-9 flex-1"
            disabled={busy}
            onClick={() => void decide(true)}
          >
            Allow
          </button>
        </div>
        {client.data?.client_uri && (
          <p className="mt-4 text-center text-xs text-sec">{client.data.client_uri}</p>
        )}
      </div>
    </div>
  );
}
