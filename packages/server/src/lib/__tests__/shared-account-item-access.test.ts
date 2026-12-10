import { describe, it, expect } from 'bun:test';
import { SharedAccountRegistry } from '../../services/shared-account-registry.js';
import { visibleOwnerIds, canDeleteOwnedItem } from '../shared-account-item-access.js';

function registryWith(...ids: { id: string; resolvable?: boolean }[]): SharedAccountRegistry {
  const registry = SharedAccountRegistry.createDisabled();
  for (const { id, resolvable } of ids) {
    registry.register({ userId: id, username: id, resolvable: resolvable ?? true });
  }
  return registry;
}

describe('visibleOwnerIds', () => {
  it('is just the caller when no shared account is registered', () => {
    expect(visibleOwnerIds('user-1', SharedAccountRegistry.createDisabled())).toEqual(['user-1']);
  });

  it('adds every registered shared account, resolvable or not, after the caller', () => {
    const registry = registryWith({ id: 'shared-a' }, { id: 'shared-b', resolvable: false });
    expect(visibleOwnerIds('user-1', registry)).toEqual(['user-1', 'shared-a', 'shared-b']);
  });

  it('does not repeat the caller when the caller is itself a shared account', () => {
    const registry = registryWith({ id: 'shared-a' });
    expect(visibleOwnerIds('shared-a', registry)).toEqual(['shared-a']);
  });

  it('reads the live registry on every call', () => {
    const registry = SharedAccountRegistry.createDisabled();
    expect(visibleOwnerIds('user-1', registry)).toEqual(['user-1']);
    registry.register({ userId: 'shared-a', username: 'a', resolvable: true });
    expect(visibleOwnerIds('user-1', registry)).toEqual(['user-1', 'shared-a']);
    registry.unregister('shared-a');
    expect(visibleOwnerIds('user-1', registry)).toEqual(['user-1']);
  });
});

describe('canDeleteOwnedItem', () => {
  it('allows the owner', () => {
    expect(canDeleteOwnedItem('user-1', 'user-1', SharedAccountRegistry.createDisabled())).toBe(true);
  });

  it('allows anyone for an item owned by a registered shared account, resolvable or not', () => {
    const registry = registryWith({ id: 'shared-a' }, { id: 'shared-b', resolvable: false });
    expect(canDeleteOwnedItem('shared-a', 'user-1', registry)).toBe(true);
    expect(canDeleteOwnedItem('shared-b', 'user-1', registry)).toBe(true);
  });

  it("refuses another person's item, with or without registered shared accounts", () => {
    expect(canDeleteOwnedItem('user-2', 'user-1', SharedAccountRegistry.createDisabled())).toBe(false);
    expect(canDeleteOwnedItem('user-2', 'user-1', registryWith({ id: 'shared-a' }))).toBe(false);
  });

  it('refuses an item of an unregistered account', () => {
    const registry = registryWith({ id: 'shared-a' });
    registry.unregister('shared-a');
    expect(canDeleteOwnedItem('shared-a', 'user-1', registry)).toBe(false);
  });
});
