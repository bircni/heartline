import type { AdminMonitor } from '@heartline/shared';
import { describe, expect, it } from 'vitest';
import { groupInput, toDraft } from './MonitorsPage.tsx';

describe('groupInput', () => {
  const groups = [
    { id: 'core-services', name: 'Core services' },
    { id: 'core-services-2', name: 'core services' },
    { id: 'databases', name: 'Data stores' },
  ];

  it('keeps the loaded group by id while its name is not changed, even after a rename', () => {
    const loaded = { group: 'Databases', groupId: 'databases' };
    expect(groupInput({ group: 'Databases', loaded }, groups)).toEqual({ groupId: 'databases' });
    const lower = { group: 'core services', groupId: 'core-services-2' };
    expect(groupInput({ group: 'core services', loaded: lower }, groups)).toEqual({
      groupId: 'core-services-2',
    });
  });

  it('keeps the group a draft was loaded with when the group is renamed while the draft is open', () => {
    const monitor = {
      id: 'db',
      name: 'DB',
      group: 'Databases',
      groupId: 'databases',
      spec: { id: 'db', name: 'DB', type: 'tcp', host: 'db', port: 5432, interval: 60_000, timeout: 10_000 },
    } as AdminMonitor;
    const draft = toDraft(monitor);
    // The monitor list refetched with the new name; the open draft still shows the old one.
    expect(groupInput(draft, groups)).toEqual({ groupId: 'databases' });
    expect(groupInput({ ...draft, group: 'Data stores' }, groups)).toEqual({ groupId: 'databases' });
    expect(groupInput({ ...draft, group: 'Core services' }, groups)).toEqual({ groupId: 'core-services' });
  });

  it('picks a group by its exact name, and sends a new name to create one', () => {
    const loaded = { group: 'Core services', groupId: 'core-services' };
    expect(groupInput({ group: 'core services', loaded }, groups)).toEqual({ groupId: 'core-services-2' });
    expect(groupInput({ group: 'Data stores' }, groups)).toEqual({ groupId: 'databases' });
    expect(groupInput({ group: 'Office' }, groups)).toEqual({ group: 'Office' });
  });
});
