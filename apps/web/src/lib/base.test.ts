import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The modules that build URLs, loaded on a page at `path` whose `<base href>` is `base`, as the server
 * writes it for BASE_URL=https://example.com/status. BASE_PATH is read once, when base.ts loads.
 */
async function at(base: string, path: string) {
  document.head.innerHTML = `<base href="${base}" />`;
  window.history.replaceState(null, '', path);
  vi.resetModules();
  return {
    base: await import('./base.ts'),
    api: await import('./api.ts'),
    auth: await import('./auth.ts'),
  };
}

afterEach(() => {
  document.head.innerHTML = '';
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('at the root of the host', () => {
  it('leaves paths as they are', async () => {
    const { base } = await at('/', '/services/web?days=7');
    expect(base.BASE_PATH).toBe('');
    expect(base.withBase('/api/v1/report.csv?days=30')).toBe('/api/v1/report.csv?days=30');
    expect(base.siteUrl()).toBe(window.location.origin);
    expect(base.currentAppPath()).toBe('/services/web?days=7');
  });
});

describe('under a sub-path', () => {
  it('takes the sub-path from <base href> and puts it in front of app and API paths', async () => {
    const { base } = await at('/status/', '/status/services/web?days=7');
    expect(base.BASE_PATH).toBe('/status');
    expect(base.withBase('/api/v1/report.csv?days=30')).toBe('/status/api/v1/report.csv?days=30');
    expect(base.withBase('/login?redirect=%2Fadmin')).toBe('/status/login?redirect=%2Fadmin');
    // Snippets for other sites: the widget, the frame, badges and the MCP server.
    expect(base.siteUrl()).toBe(`${window.location.origin}/status`);
  });

  it('returns to the page the visitor was on, as a router path without the sub-path', async () => {
    expect((await at('/status/', '/status/services/web?days=7')).base.currentAppPath()).toBe(
      '/services/web?days=7',
    );
    expect((await at('/status/', '/status/')).base.currentAppPath()).toBe('/');
    expect((await at('/status/', '/status')).base.currentAppPath()).toBe('/');
    expect((await at('/a/b/', '/a/b/admin/tokens')).base.currentAppPath()).toBe('/admin/tokens');
  });

  it('sends API requests below the sub-path', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    const { api } = await at('/status/', '/status/');
    await api.api('/api/v1/site');
    expect(fetch).toHaveBeenCalledWith('/status/api/v1/site', expect.anything());
  });

  it('signs in below the sub-path', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ token: 't', user: {} }));
    vi.stubGlobal('fetch', fetch);
    const { auth } = await at('/status/', '/status/login');
    await auth.authClient.signIn.email({ email: 'a@example.com', password: 'p' });
    expect(new URL(String(fetch.mock.calls[0]?.[0])).pathname).toBe('/status/api/auth/sign-in/email');
  });

  it('resumes an MCP authorization below the sub-path, without the old signature', async () => {
    const { auth } = await at('/status/', '/status/login');
    expect(auth.authorizeUrlFrom('?client_id=c&scope=status%3Aread&sig=s&exp=1&ba_iat=2&ba_pl=3')).toBe(
      '/status/api/auth/oauth2/authorize?client_id=c&scope=status%3Aread',
    );
  });
});
