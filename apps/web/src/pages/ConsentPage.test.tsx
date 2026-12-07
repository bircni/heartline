import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsentPage } from './ConsentPage.tsx';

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
