import type { Artifact } from '@agent-console/shared';

/**
 * Parameters for creating a new HTML artifact (HTML Artifacts phase 1).
 * `content` is the raw HTML bytes -- persisted to disk by the
 * implementation (see `lib/artifact-storage.ts`), never stored in the
 * `artifacts` table itself.
 */
export interface CreateArtifactParams {
  id: string;
  /** Owning user's `users.id`, resolved from the calling session's `createdBy` -- never from MCP caller identity. */
  userId: string;
  title: string;
  content: string;
  /**
   * Provenance (nullable). Used only as a secondary list filter in
   * `findByUserIdsAndSourceSessionId`; never as an authorization check.
   */
  sourceSessionId: string | null;
}

/** Parameters for replacing an existing artifact's content (docs/design/html-artifacts.md section 5.4). */
export interface UpdateArtifactParams {
  /** The new raw HTML bytes -- persisted to disk, never stored in the table. */
  content: string;
  /** Replaces the stored title only when passed; otherwise the stored title is kept. */
  title?: string;
}

/**
 * Server-internal artifact record: the wire `Artifact` summary plus
 * `userId`, the owning user's id. `userId` MUST NEVER be forwarded into a
 * wire response (see `packages/shared/src/schemas/artifact.ts`'s wire-shape
 * JSDoc, which deliberately excludes it) -- it exists here only so route
 * handlers can resolve the on-disk file location (`lib/artifact-storage.ts`
 * keys files by `userId`) and enforce deletion (owner or registered shared account, see
 * `lib/shared-account-item-access.ts`; docs/design/html-artifacts.md §5.1).
 *
 * `sourceSessionId` is the OWNING session -- the session whose panel query
 * (`artifactKeys.listBySession`) this artifact appears under -- never the
 * identity of whichever session happens to be calling a tool right now.
 * `delete_html_artifact` MUST resolve this field (via `findById`) and use it
 * for the realtime-refresh trigger's `sessionId`, not the deleting call's own
 * `sessionId` parameter: the two coincide for `create_html_artifact` (the
 * creating session IS the owning session) but diverge for delete, whenever a
 * caller removes an artifact from a DIFFERENT session than the one that
 * created it -- the exact shape of this repo's own orchestrator-cleans-up-
 * delegate-session-artifacts operational pattern, not a rare edge case.
 */
export interface ArtifactRecord extends Artifact {
  userId: string;
  sourceSessionId: string | null;
}

/**
 * Repository interface for persisting HTML artifacts. Combines metadata
 * (the `artifacts` DB table) and file storage (`lib/artifact-storage.ts`)
 * behind one interface so callers never have to keep the two in sync by
 * hand -- `create` and `delete` each touch both in one call.
 */
export interface ArtifactRepository {
  /** Create a new artifact: writes the HTML file, then inserts the metadata row. */
  create(params: CreateArtifactParams): Promise<ArtifactRecord>;

  /** Find an artifact's metadata (including owning `userId`) by its id. */
  findById(id: string): Promise<ArtifactRecord | null>;

  /**
   * Find all artifacts owned by exactly one user, newest first (wire shape --
   * no `userId`). Used by the personal notification feed, which deliberately
   * does NOT include shared-account artifacts; the list routes use
   * `findByUserIds` instead.
   */
  findByUserId(userId: string): Promise<Artifact[]>;

  /**
   * Find all artifacts owned by ANY of `userIds`, newest first (wire shape --
   * no `userId`). Callers pass the id set from `visibleOwnerIds`
   * (`lib/shared-account-item-access.ts`): the caller plus every registered
   * shared account. The scope is applied in the SQL query itself
   * (`user_id in (...)`), never as a post-fetch filter -- see
   * docs/design/html-artifacts.md §4.2 (single writer of the "why"). An empty
   * array returns `[]`.
   */
  findByUserIds(userIds: string[]): Promise<Artifact[]>;

  /**
   * `findByUserIds` narrowed to artifacts originating from a given session,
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
  findByUserIdsAndSourceSessionId(userIds: string[], sessionId: string): Promise<Artifact[]>;

  /**
   * Replace an artifact's content in place (same id, same URL): checks the
   * row first (a missing row returns `null` and the file is NOT touched),
   * replaces the file atomically (`replaceArtifactFile`), then sets
   * `size_bytes`, `updated_at` (now, ISO 8601) and, only when `title` is
   * passed, `title`. A title-less update keeps the stored title -- it is
   * never re-derived from the new document (docs/design/html-artifacts.md
   * section 5.4). Returns the updated record, or `null` when no row matched.
   */
  update(id: string, params: UpdateArtifactParams): Promise<ArtifactRecord | null>;

  /**
   * Delete an artifact: removes the metadata row and the on-disk HTML file
   * together (docs/design/html-artifacts.md §5.1's lifecycle). Returns
   * `true` if an artifact was found and deleted, `false` if no artifact
   * existed with that id.
   */
  delete(id: string): Promise<boolean>;
}
