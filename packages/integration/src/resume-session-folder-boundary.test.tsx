/**
 * Client-Server Boundary Test: resuming a paused session whose folder cannot be used
 *
 *   click in the real ActiveSessionsSidebar paused list
 *     -> real client resumeSession -> real POST /api/sessions/:id/resume
 *     -> real SessionManager / SessionPauseResumeService / folder check
 *     -> real error handler (409 and its sentence)
 *     -> the sidebar's "Resume Failed" dialog
 *
 * Recorded proxies (pre-pr-completeness.md Q13):
 *   - The filesystem is memfs, and EACCES is injected into `stat` for the
 *     session's folder only.
 *   - The PTY provider is the mock one, so no agent process is spawned.
 *   - `onResumeSession` calls `resumeSession` directly; the handler in
 *     routes/__root.tsx that does the same is not rendered.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
// Before every import whose graph reaches `fs`: what is loaded ahead of it keeps the real one.
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import * as fsPromises from 'fs/promises';
import { screen, fireEvent, cleanup, within } from '@testing-library/react';
import { Hono } from 'hono';

import {
  setupTestEnvironment,
  cleanupTestEnvironment,
} from '@agent-console/server/src/__tests__/test-utils';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext, AppBindings } from '@agent-console/server/src/app-context';
import { createMockPtyFactory } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { onApiError } from '@agent-console/server/src/lib/error-handler';
import { api } from '@agent-console/server/src/routes/api';
import { CLAUDE_CODE_AGENT_ID } from '@agent-console/server/src/services/agent-manager';

import { ActiveSessionsSidebar } from '@agent-console/client/src/components/sidebar/ActiveSessionsSidebar';
import { resumeSession } from '@agent-console/client/src/lib/api';
import { renderWithRouter } from '@agent-console/client/src/test/renderWithRouter';

import { createFetchBridge, findRequest } from './test-utils';

const REPO_PATH = '/test/repo-resume-folder';
const WORKTREE_PATH = '/test/repo-resume-folder-wt';
const TITLE = 'paused-without-folder';
// Captured before any test can install a spy.
const REAL_STAT = fsPromises.stat;

describe('Client-Server Boundary: resuming a session whose folder cannot be used', () => {
  let ctx: AppContext;
  let bridge: ReturnType<typeof createFetchBridge<AppBindings>>;
  let sessionId: string;

  beforeEach(async () => {
    await setupTestEnvironment();
    setupMemfs({
      [`${REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      [`${WORKTREE_PATH}/.keep`]: '',
    });

    ctx = await createTestContext({ ptyProvider: createMockPtyFactory().provider });
    const repo = await ctx.repositoryManager.registerRepository(REPO_PATH);
    const session = await ctx.sessionManager.createSession({
      type: 'worktree',
      locationPath: WORKTREE_PATH,
      repositoryId: repo.id,
      worktreeId: 'feature-branch',
      title: TITLE,
      agentId: CLAUDE_CODE_AGENT_ID,
    });
    sessionId = session.id;

    const app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', ctx);
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);

    expect((await app.request(`/api/sessions/${sessionId}/pause`, { method: 'POST' })).status).toBe(200);
    bridge = createFetchBridge(app);
  });

  afterEach(async () => {
    cleanup();
    bridge.restore();
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  async function resumeFromSidebarAndExpectRefusal(sentence: string): Promise<void> {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { router } = await renderWithRouter(
        <ActiveSessionsSidebar
          collapsed={false}
          onToggle={() => {}}
          sessions={[]}
          width={280}
          onWidthChange={() => {}}
          pausedSessions={await ctx.sessionManager.getAllPausedSessions()}
          onResumeSession={async (id) => {
            await resumeSession(id);
          }}
        />
      );

      fireEvent.click(screen.getByText('Paused').closest('button')!);
      fireEvent.click(screen.getByText(TITLE).closest('button')!);

      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText('Resume Failed')).toBeTruthy();
      expect(within(dialog).getByText(sentence)).toBeTruthy();
      expect(router.state.location.pathname).toBe('/');
    } finally {
      errorSpy.mockRestore();
    }

    expect(findRequest(bridge.capturedRequests, 'POST', `/api/sessions/${sessionId}/resume`)).toBeDefined();
    // The session is left as it was: still paused, so it can be resumed later.
    expect(ctx.sessionManager.getSession(sessionId)).toBeUndefined();
    expect((await ctx.sessionManager.getAllPausedSessions()).map((s) => s.id)).toEqual([sessionId]);
  }

  it('shows the server sentence when the folder was not found', async () => {
    await fsPromises.rm(WORKTREE_PATH, { recursive: true });

    await resumeFromSidebarAndExpectRefusal(
      "This session's folder was not found. Put it back, then resume again."
    );
  });

  it('shows the server sentence with the error code when the folder could not be read', async () => {
    expect(fsPromises.stat).toBe(REAL_STAT);
    const statSpy = spyOn(fsPromises, 'stat').mockImplementation((async (
      ...args: Parameters<typeof REAL_STAT>
    ) => {
      if (args[0] === WORKTREE_PATH) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return REAL_STAT(...args);
    }) as typeof REAL_STAT);
    try {
      await resumeFromSidebarAndExpectRefusal(
        "This session's folder could not be read (EACCES). Fix the access, then resume again."
      );
    } finally {
      statSpy.mockRestore();
      expect(fsPromises.stat).toBe(REAL_STAT);
    }
  });
});
