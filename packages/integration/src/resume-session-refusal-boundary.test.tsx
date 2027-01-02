/**
 * Client-Server Boundary Test: resuming a paused session whose agent command is refused
 *
 *   click in the real ActiveSessionsSidebar paused list
 *     -> real client resumeSession -> real POST /api/sessions/:id/resume
 *     -> real SessionManager / SessionPauseResumeService / command template
 *     -> real error handler -> the client's `handleApiError`
 *     -> the sidebar's "Resume Failed" dialog
 *
 * The refused value is a default in the agent's continue template only, so the
 * session is created normally and the refusal appears when it is resumed.
 *
 * Recorded proxies:
 *   - The filesystem is memfs.
 *   - The PTY provider is the mock one, so no agent process is spawned.
 *   - `onResumeSession` calls `resumeSession` directly; the handler in
 *     routes/__root.tsx that does the same is not rendered.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
// Before every import whose graph reaches `fs`: what is loaded ahead of it keeps the real one.
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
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

import { ActiveSessionsSidebar } from '@agent-console/client/src/components/sidebar/ActiveSessionsSidebar';
import { resumeSession } from '@agent-console/client/src/lib/api';
import { renderWithRouter } from '@agent-console/client/src/test/renderWithRouter';

import { createFetchBridge, findRequest } from './test-utils';

const REPO_PATH = '/test/repo-resume-refusal';
const WORKTREE_PATH = '/test/repo-resume-refusal-wt';
const TITLE = 'paused-with-refused-command';
const REFUSAL = 'The value of extra contains a control character and cannot be used in the agent command.';

describe('Client-Server Boundary: resuming a session whose agent command is refused', () => {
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
    const agent = await ctx.agentManager.registerAgent({
      name: 'refused-on-continue',
      commandTemplate: 'run {{prompt}}',
      continueTemplate: 'run {{extra:a\tb}}',
    });
    const session = await ctx.sessionManager.createSession({
      type: 'worktree',
      locationPath: WORKTREE_PATH,
      repositoryId: repo.id,
      worktreeId: 'feature-branch',
      title: TITLE,
      agentId: agent.id,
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

  it('shows the refusal sentence, and leaves the session paused', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await renderWithRouter(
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
      expect(within(dialog).getByText(REFUSAL)).toBeTruthy();
    } finally {
      errorSpy.mockRestore();
    }

    expect(findRequest(bridge.capturedRequests, 'POST', `/api/sessions/${sessionId}/resume`)).toBeDefined();
    expect(ctx.sessionManager.getSession(sessionId)).toBeUndefined();
    expect((await ctx.sessionManager.getAllPausedSessions()).map((s) => s.id)).toEqual([sessionId]);
  });
});
