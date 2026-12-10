/**
 * Bookmark routes.
 *
 * Mounted inside the `/api` mount (`routes/api.ts`), AFTER
 * `.use('*', authMiddleware)`, mirroring `routes/artifacts.ts` -- auth
 * comes ONLY from that middleware, so this route relies on it for
 * `authUser` rather than asserting its own auth.
 *
 * A bookmark is owned by its creator. Listing (`GET /`) and deleting
 * (`DELETE /:id`) are open to the owner and, for a bookmark owned by a
 * registered shared account, to every authenticated user -- one rule, written
 * in `lib/shared-account-item-access.ts`. A bookmark owned by any other
 * person is neither listed nor deletable by the caller. Agents register and
 * remove bookmarks through the MCP tools `create_bookmark` / `delete_bookmark`
 * (mcp/mcp-server.ts). There is no server-side URL fetch -- the client's
 * `<title>` is never resolved server-side (SSRF surface, not requested).
 */
import { Hono } from 'hono';
import type { AppBindings } from '../app-context.js';
import { NotFoundError, ForbiddenError } from '../lib/errors.js';
import { vValidator } from '../middleware/validation.js';
import { CreateBookmarkRequestSchema } from '@agent-console/shared';
import { emitBookmarkCreated, emitBookmarkDeleted } from '../lib/artifact-bookmark-triggers.js';
import { toWireBookmark } from '../lib/bookmark-wire.js';
import { visibleOwnerIds, canDeleteOwnedItem } from '../lib/shared-account-item-access.js';

const bookmarks = new Hono<AppBindings>()
  // List the bookmarks visible to the authenticated user -- their own plus
  // those owned by a registered shared account -- newest first.
  //
  // Optional `?sessionId=` narrows the list to bookmarks originating from
  // that session. Session ownership is NOT checked -- the owner-id scope
  // (caller + shared accounts) already constrains the result set, so
  // `sessionId` is a pure secondary filter, not an authorization check.
  .get('/', async (c) => {
    const { bookmarkRepository, sharedAccountRegistry } = c.get('appContext');
    const authUser = c.get('authUser');
    const sessionId = c.req.query('sessionId');
    const ownerIds = visibleOwnerIds(authUser.id, sharedAccountRegistry);
    const list = sessionId
      ? await bookmarkRepository.findByUserIdsAndSourceSessionId(ownerIds, sessionId)
      : await bookmarkRepository.findByUserIds(ownerIds);
    return c.json({ bookmarks: list });
  })
  // Register a new bookmark. `url` is scheme-allowlisted (http:/https:
  // only) by CreateBookmarkRequestSchema (S4) -- validated here, at the
  // server boundary, since the client is not a trust boundary. `title` is
  // never synthesized server-side: empty/omitted stays null, and the
  // client displays the URL when title is absent.
  .post('/', vValidator(CreateBookmarkRequestSchema), async (c) => {
    const body = c.req.valid('json');
    const { bookmarkRepository, broadcastToApp } = c.get('appContext');
    const authUser = c.get('authUser');

    const created = await bookmarkRepository.create({
      id: crypto.randomUUID(),
      userId: authUser.id,
      url: body.url,
      title: body.title && body.title.length > 0 ? body.title : null,
      sourceSessionId: body.sessionId,
      // REST is human-only by construction (a browser session cookie is
      // the only way to reach this handler) -- there is no REST path to
      // register an 'agent'-origin bookmark (see
      // docs/design/session-bookmarks.md §6.1).
      origin: 'user',
    });

    emitBookmarkCreated(broadcastToApp, { sessionId: body.sessionId, bookmarkId: created.id });

    // `create` returns the server-internal BookmarkRecord; `toWireBookmark`
    // picks just the wire fields (see lib/bookmark-wire.ts).
    const bookmark = toWireBookmark(created);
    return c.json({ bookmark }, 201);
  })
  // Delete a bookmark -- allowed for its owner and for any authenticated
  // user when the owner is a registered shared account. Anyone else gets 403
  // and the bookmark survives untouched; deleting a nonexistent id is 404.
  .delete('/:id', async (c) => {
    const id = c.req.param('id');
    const { bookmarkRepository, broadcastToApp, sharedAccountRegistry } = c.get('appContext');
    const authUser = c.get('authUser');

    const bookmark = await bookmarkRepository.findById(id);
    if (!bookmark) {
      throw new NotFoundError('Bookmark');
    }
    if (!canDeleteOwnedItem(bookmark.userId, authUser.id, sharedAccountRegistry)) {
      throw new ForbiddenError('Only the owner can delete this bookmark, unless it belongs to a shared account');
    }

    const deleted = await bookmarkRepository.delete(id);
    if (!deleted) {
      // Deleted between the existence check and delete (race); idempotent 404.
      throw new NotFoundError('Bookmark');
    }

    // Owning-session resolution rationale: see
    // lib/artifact-bookmark-triggers.ts's module doc comment. No fallback
    // here -- REST has no "calling session" concept to fall back to.
    emitBookmarkDeleted(broadcastToApp, bookmark, id);

    return c.json({ success: true });
  });

export { bookmarks };
