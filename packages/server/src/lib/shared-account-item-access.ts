/**
 * Single writer of the visibility and deletion rule for artifacts and
 * bookmarks that may be owned by a registered shared account.
 *
 * Rule: a row is visible to, and deletable by, the caller when its owner is the
 * caller OR a registered shared account. A row owned by any other person is
 * neither listed nor deletable. With no registered shared account the rule
 * reduces to "owner only".
 *
 * REST list routes use `visibleOwnerIds` to scope the SQL query (never a
 * post-fetch filter); REST delete routes and the MCP delete tools use
 * `canDeleteOwnedItem`. Shared-account membership is read from the live
 * registry on every call, so a runtime register/unregister takes effect on the
 * next request. Update permission is deliberately NOT governed by this rule.
 */

export interface SharedAccountItemRegistry {
  isSharedUserId(userId: string): boolean;
  listUserIds(): string[];
}

/**
 * The `user_id` values whose rows are visible to `callerId`: the caller plus
 * every registered shared account, de-duplicated. The caller is always present,
 * so the result is never empty.
 */
export function visibleOwnerIds(callerId: string, registry: SharedAccountItemRegistry): string[] {
  return [...new Set([callerId, ...registry.listUserIds()])];
}

/**
 * May `callerId` delete an item owned by `ownerId`? True for the owner and for
 * any item owned by a registered shared account (including one whose OS
 * account no longer resolves -- set membership, same as `isSharedUserId`).
 */
export function canDeleteOwnedItem(
  ownerId: string,
  callerId: string,
  registry: Pick<SharedAccountItemRegistry, 'isSharedUserId'>,
): boolean {
  return ownerId === callerId || registry.isSharedUserId(ownerId);
}
