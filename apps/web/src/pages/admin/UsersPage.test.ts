import { describe, expect, it } from 'vitest';
import { managedNote } from './UsersPage.tsx';

describe('managedNote', () => {
  it('says where a managed role comes from', () => {
    expect(managedNote({ managed: 'config' })).toMatch(/status\.yaml/);
    expect(managedNote({ managed: 'oidc' })).toMatch(/single sign-on groups/);
    expect(managedNote({ managed: null })).toBeNull();
  });
});
