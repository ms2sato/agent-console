import type { Bookmark } from '@agent-console/shared';

/**
 * Parameters for creating a new bookmark.
 */
export interface CreateBookmarkParams {
  id: string;
  /** Owning user's `users.id`, resolved from the authenticated caller. */
  userId: string;
  url: string;
  title: string | null;
  /**
   * Provenance (nullable). Used only as a secondary list filter in
   * `findByUserIdsAndSourceSessionId`; never as an authorization check.
   */
  sourceSessionId: string | null;
  /**
   * Who is registering this bookmark: `'user'` (REST, `POST /api/bookmarks`)
   * or `'agent'` (MCP, `create_bookmark`). Provenance only, not an
   * authorization scope -- ownership is always `userId` regardless of
   * origin (see `docs/design/session-bookmarks.md` §4.1).
   */
  origin: 'user' | 'agent';
}

/**
 * Server-internal bookmark record: the wire `Bookmark` summary plus
 * `userId`, the owning user's id. `userId` MUST NEVER be forwarded into a
 * wire response (see `packages/shared/src/schemas/bookmark.ts`'s wire-shape
 * JSDoc, which deliberately excludes it) -- it exists here only so route
 * handlers can enforce deletion (owner or registered shared account, see
 * `lib/shared-account-item-access.ts`).
 *
 * `sourceSessionId` is the OWNING session -- the session whose panel query
 * (`bookmarkKeys.listBySession`) this bookmark appears under -- never the
 * identity of whichever session happens to be calling a tool right now.
 * `delete_bookmark` MUST resolve this field (via `findById`) and use it for
 * the realtime-refresh trigger's `sessionId`, not the deleting call's own
 * `sessionId` parameter: the two coincide for `create_bookmark` but diverge
 * whenever a caller removes a bookmark from a DIFFERENT session than the one
 * that created it. See `ArtifactRecord`'s identical rationale.
 */
export interface BookmarkRecord extends Bookmark {
  userId: string;
  sourceSessionId: string | null;
}

/**
 * Repository interface for persisting bookmarks. Unlike
 * `ArtifactRepository`, bookmarks have no file-storage component -- this
 * repository is DB-only.
 */
export interface BookmarkRepository {
  /** Create a new bookmark. */
  create(params: CreateBookmarkParams): Promise<BookmarkRecord>;

  /** Find a bookmark's metadata (including owning `userId`) by its id. */
  findById(id: string): Promise<BookmarkRecord | null>;

  /**
   * Find all bookmarks owned by ANY of `userIds`, newest first (wire shape --
   * no `userId`). Callers pass the id set from `visibleOwnerIds`
   * (`lib/shared-account-item-access.ts`): the caller plus every registered
   * shared account. The scope is applied in the SQL query itself
   * (`user_id in (...)`), never as a post-fetch filter -- see
   * docs/design/html-artifacts.md §4.2 (single writer of the "why", shared
   * with `ArtifactRepository`'s identical pattern). An empty array returns `[]`.
   */
  findByUserIds(userIds: string[]): Promise<Bookmark[]>;

  /**
   * `findByUserIds` narrowed to bookmarks originating from a given session,
   * newest first (wire shape -- no `userId`). Both conditions are scoped in the
   * SQL query itself, never as a post-fetch filter: the owner-id set is
   * already small (the caller plus the registered shared accounts), so no
   * unrelated user's rows can crowd the result out, whereas a post-fetch
   * filter would lose older rows of this session behind newer rows from other
   * sessions.
   *
   * Session ownership is deliberately NOT checked here: `userIds` already
   * constrains the result set, so `sourceSessionId` is a pure secondary
   * filter, not an authorization check.
   */
  findByUserIdsAndSourceSessionId(userIds: string[], sessionId: string): Promise<Bookmark[]>;

  /**
   * Delete a bookmark. Returns `true` if a bookmark was found and deleted,
   * `false` if no bookmark existed with that id.
   */
  delete(id: string): Promise<boolean>;
}
