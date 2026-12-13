/**
 * Server-to-client boundary test: resuming a session checks its settings.
 *
 * Exercises the real `POST /api/sessions/:id/pause` and `/resume` -> the
 * background settings check with the REAL reader -> `SandboxSettingsNotifier`
 * -> real `SqliteTodoRepository` -> the `/api/todos` handler and the
 * `todos-updated` broadcast, parsed by the shared strict schemas the client
 * uses.
 *
 * Session create triggers a check of its own, so the session is created with a
 * valid settings file and the file is broken only afterwards. The reader reads
 * memfs; only the OS account lookup and the PTY are faked.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fsPromises } from 'node:fs';
import * as v from 'valibot';

import {
  createTestApp,
  setupTestEnvironment,
  cleanupTestEnvironment,
} from '@agent-console/server/src/__tests__/test-utils';
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { inspectEmbeddedAgentSandboxConfig } from '@agent-console/server/src/services/embedded-agent-sandbox-config';
import { CLAUDE_CODE_AGENT_ID } from '@agent-console/server/src/services/agent-manager';

import { AppServerMessageSchema, TodosListResponseSchema, type AppServerMessage } from '@agent-console/shared';

const REPO_PATH = '/test/repo-settings-resume';
const WORKTREE_PATH = '/test/repo-settings-resume-wt';
const SETTINGS_FILE = `${WORKTREE_PATH}/.claude/settings.json`;

describe('Client-Server Boundary: settings findings on session resume', () => {
  let ctx: AppContext;
  let broadcasts: AppServerMessage[];

  beforeEach(async () => {
    await setupTestEnvironment();
    setupMemfs({
      [`${process.env.AGENT_CONSOLE_HOME}/.keep`]: '',
      [`${REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
      [SETTINGS_FILE]: '{}',
    });
    broadcasts = [];
    ctx = await createTestContext({
      ptyProvider: createMockPtyProvider(),
      assertSpawnCwdFn: async () => {},
      broadcastToApp: (msg) => void broadcasts.push(msg),
      inspectSandboxSettingsFn: (opts) =>
        inspectEmbeddedAgentSandboxConfig({
          ...opts,
          lookupOsUserFn: async () => ({ uid: 54321, homeDir: '/home/alice' }),
        }),
    });
  });

  afterEach(async () => {
    await ctx.sandboxSettingsCheck.settled();
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  async function listTodos(app: Awaited<ReturnType<typeof createTestApp>>) {
    const res = await app.request('/api/todos');
    expect(res.status).toBe(200);
    return v.parse(TodosListResponseSchema, await res.json()).todos;
  }

  const todoUpdates = () =>
    broadcasts.filter((msg) => msg.type === 'todos-updated').map((msg) => v.parse(AppServerMessageSchema, msg));

  /** Creates a session on a valid file, runs `whilePaused`, resumes it, and returns what exists then. */
  async function createPauseResume(whilePaused: () => Promise<void>) {
    const owner = await ctx.userRepository.upsertByOsUid(54321, 'alice', '/home/alice');
    const repo = await ctx.repositoryManager.registerRepository(REPO_PATH);
    const app = await createTestApp(ctx);
    const session = await ctx.sessionManager.createSession(
      {
        type: 'worktree',
        locationPath: WORKTREE_PATH,
        repositoryId: repo.id,
        worktreeId: 'feature-branch',
        agentId: CLAUDE_CODE_AGENT_ID,
      },
      { createdBy: owner.id },
    );
    await ctx.sandboxSettingsCheck.settled();
    expect(await listTodos(app)).toEqual([]);

    expect((await app.request(`/api/sessions/${session.id}/pause`, { method: 'POST' })).status).toBe(200);
    await ctx.sandboxSettingsCheck.settled();
    expect(await listTodos(app)).toEqual([]);

    await whilePaused();
    expect((await app.request(`/api/sessions/${session.id}/resume`, { method: 'POST' })).status).toBe(200);
    await ctx.sandboxSettingsCheck.settled();

    return { sessionId: session.id, todos: await listTodos(app) };
  }

  it('records the settings file broken while the session was paused and announces it', async () => {
    const { sessionId, todos } = await createPauseResume(() => fsPromises.writeFile(SETTINGS_FILE, '{ not json'));

    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ scope: 'global', status: 'open', sessionId });
    expect(todos[0].title).toContain(SETTINGS_FILE);
    expect(todoUpdates()).toEqual([{ type: 'todos-updated', sessionId }]);
  });

  it('records nothing on resume while the settings file stays valid', async () => {
    const { todos } = await createPauseResume(async () => {});

    expect(todos).toEqual([]);
    expect(todoUpdates()).toEqual([]);
  });
});
