import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsentPage, SCOPE_TEXT, clientLabel, redirectTarget } from './ConsentPage.tsx';

const renderWithScope = (scope: string) => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  window.history.replaceState(null, '', `/consent?client_id=c&scope=${scope}`);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConsentPage />
    </QueryClientProvider>,
  );
};

describe('ConsentPage', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('says what the write and admin scopes give access to', () => {
    renderWithScope('status:write+status:admin');
    expect(screen.getByText(/postmortems/).textContent).toMatch(/templates.*pause/);
    expect(screen.getByText(/subscriber e-mail addresses/).textContent).toMatch(
      /delete incidents.*audit log.*test plugins and notifiers/,
    );
  });

  it('lists the lower scopes that status:admin includes', () => {
    renderWithScope('openid+status:admin');
    expect(screen.getByText(/Read services/)).toBeTruthy();
    expect(screen.getByText(/Post incidents/)).toBeTruthy();
    expect(screen.getByText(/subscriber e-mail addresses/)).toBeTruthy();
  });
});

describe('the consent page', () => {
  it('says where the access goes', () => {
    expect(redirectTarget('https://evil.example/cb')).toEqual({ host: 'evil.example', local: false });
    expect(redirectTarget('http://127.0.0.1:43210/callback')).toEqual({
      host: '127.0.0.1:43210',
      local: true,
    });
    expect(redirectTarget('http://localhost:8080/cb')).toEqual({ host: 'localhost:8080', local: true });
    expect(redirectTarget('http://[::1]:8080/cb')).toEqual({ host: '[::1]:8080', local: true });
    expect(redirectTarget('http://127.0.0.2:8080/cb')).toEqual({ host: '127.0.0.2:8080', local: true });
    expect(redirectTarget('http://127.example/cb')).toEqual({ host: '127.example', local: false });
    expect(redirectTarget('cursor://anysphere.cursor-mcp/oauth/callback')).toEqual({
      host: 'cursor://anysphere.cursor-mcp',
      local: true,
    });
    expect(redirectTarget('com.example.app:/callback')).toEqual({ host: 'com.example.app:', local: true });
    expect(redirectTarget(null)).toBeNull();
    expect(redirectTarget('not a url')).toBeNull();
  });

  it('spells out what admin access allows', () => {
    expect(SCOPE_TEXT['status:admin']).toMatch(/delete/);
    expect(SCOPE_TEXT['status:admin']).toMatch(/subscribers/);
    expect(SCOPE_TEXT['status:admin']).toMatch(/audit log/);
    expect(SCOPE_TEXT['status:admin']).toMatch(/notifiers/);
    expect(SCOPE_TEXT['status:admin']).toMatch(/plugin/);
  });

  it('cuts long client names short', () => {
    // A client named by a metadata URL takes its name from a document of up to 5 KB.
    expect(clientLabel('x'.repeat(5000))).toBe(`${'x'.repeat(99)}…`);
    expect(clientLabel('x'.repeat(100))).toBe('x'.repeat(100));
    expect(clientLabel('Claude Code')).toBe('Claude Code');
    expect(clientLabel(undefined)).toBeUndefined();
  });
});
