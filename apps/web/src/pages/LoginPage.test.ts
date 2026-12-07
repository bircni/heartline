import { describe, expect, it } from 'vitest';
import { safeRedirect, signInError } from './LoginPage.tsx';

describe('signInError', () => {
  it('explains why single sign-on did not take over an existing user', () => {
    expect(signInError('account_not_linked')).toMatch(/already exists here/);
  });

  it('shows other codes as words', () => {
    expect(signInError('unable_to_get_user_info')).toBe('unable to get user info');
  });
});

describe('safeRedirect', () => {
  it('returns to a page of this site, given as a router path', () => {
    expect(safeRedirect('/services/web?days=7')).toBe('/services/web?days=7');
    expect(safeRedirect('/admin/tokens')).toBe('/admin/tokens');
  });

  it('goes to the admin area instead of anywhere else', () => {
    for (const value of [null, '', 'admin', 'https://evil.example/', '//evil.example/x', '/\\evil.example'])
      expect([value, safeRedirect(value)]).toEqual([value, '/admin']);
  });
});
