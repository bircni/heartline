import { describe, expect, it } from 'vitest';
import { signInError } from './LoginPage.tsx';

describe('signInError', () => {
  it('explains why single sign-on did not take over an existing user', () => {
    expect(signInError('account_not_linked')).toMatch(/already exists here/);
  });

  it('shows other codes as words', () => {
    expect(signInError('unable_to_get_user_info')).toBe('unable to get user info');
  });
});
