/**
 * Server-to-client boundary test: a settings finding becomes a TODO item.
 *
 * Exercises session create -> the background settings check with the REAL
 * reader -> `SandboxSettingsNotifier` -> real `SqliteTodoRepository` -> the
 * `/api/todos` handler and the `todos-updated` broadcast, parsed by the shared
 * strict schemas the client uses.
 *
 * `createTestContext` reads no settings by default, so the reader is passed
 * here. It reads memfs; only the OS account lookup is faked.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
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

import { AppServerMessageSchema, TodosListResponseSchema, type AppServerMessage } from '@agent-console/shared';

const PROJECT_DIR = '/test/path';
const SETTINGS_FILE = `${PROJECT_DIR}/.claude/settings.json`;

describe('Client-Server Boundary: settings findings as TODO items', () => {
  let ctx: AppContext;
  let broadcasts: AppServerMessage[];

  beforeEach(async () => {
    await setupTestEnvironment();
    setupMemfs({
      [`${process.env.AGENT_CONSOLE_HOME}/.keep`]: '',
      [SETTINGS_FILE]: '{ not json',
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

  it('records the broken project file on session create and announces it', async () => {
    const owner = await ctx.userRepository.upsertByOsUid(54321, 'alice', '/home/alice');
    const app = await createTestApp(ctx);

    const session = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: PROJECT_DIR, agentId: 'claude-code-builtin' },
      { createdBy: owner.id },
    );
    await ctx.sandboxSettingsCheck.settled();

    const res = await app.request('/api/todos');
    expect(res.status).toBe(200);
    const { todos } = v.parse(TodosListResponseSchema, await res.json());
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ scope: 'global', status: 'open', sessionId: session.id });
    expect(todos[0].title).toContain(SETTINGS_FILE);

    const updates = broadcasts.filter((msg) => msg.type === 'todos-updated');
    expect(updates.map((msg) => v.parse(AppServerMessageSchema, msg))).toEqual([
      { type: 'todos-updated', sessionId: session.id },
    ]);
  });
});
