/**
 * Client-Server Boundary Test: Session.managedByConfig
 *
 * The session schema is a strict object: a field the server sends and the
 * schema does not list makes the client drop the whole frame. This carries the
 * field from the server's `SessionManager` through JSON and the client's
 * parser, for a live and a paused session, and on to a delete dialog.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as v from 'valibot';
import { createElement } from 'react';
import { screen, cleanup } from '@testing-library/react';

import {
  setupTestEnvironment,
  cleanupTestEnvironment,
} from '@agent-console/server/src/__tests__/test-utils';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';

import { AppServerMessageSchema, type Session } from '@agent-console/shared';

import { EndSessionDialog } from '@agent-console/client/src/components/sessions/EndSessionDialog';
import { MANAGED_SESSION_DELETE_NOTICE } from '@agent-console/client/src/components/sessions/ManagedSessionNotice';
import { SessionStopTasksContext } from '@agent-console/client/src/contexts/root-contexts';
import type { UseSessionStopTasksReturn } from '@agent-console/client/src/hooks/useSessionStopTasks';
import { renderWithRouter } from '@agent-console/client/src/test/renderWithRouter';

const idleStopTasks: UseSessionStopTasksReturn = {
  tasks: [],
  addTask: () => false,
  removeTask: () => {},
  getTask: () => undefined,
  markAsFailed: () => {},
  markAsSucceeded: () => {},
  markAsPending: () => {},
  hookFailure: null,
  reportHookFailure: () => {},
  dismissHookFailure: () => {},
};

describe('Client-Server Boundary: Session.managedByConfig', () => {
  let ctx: AppContext;
  const managedIds = new Set<string>();

  beforeEach(async () => {
    await setupTestEnvironment();
    managedIds.clear();
    ctx = await createTestContext({
      ptyProvider: createMockPtyProvider(),
      assertSpawnCwdFn: async () => {},
      isManagedSession: (id) => managedIds.has(id),
    });
  });

  afterEach(async () => {
    cleanup();
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  function parseOverTheWire(sessions: Session[]) {
    const wire = JSON.parse(JSON.stringify({ type: 'sessions-sync', sessions, activityStates: [] }));
    const parsed = v.parse(AppServerMessageSchema, wire);
    if (parsed.type !== 'sessions-sync') throw new Error(`Expected sessions-sync, got: ${parsed.type}`);
    return new Map(parsed.sessions.map((s) => [s.id, s]));
  }

  async function createSession(): Promise<string> {
    const session = await ctx.sessionManager.createSession({
      type: 'quick',
      locationPath: '/test/path',
      agentId: 'claude-code-builtin',
    });
    return session.id;
  }

  it('reaches the client as true for a declared session, live or paused, and is absent otherwise', async () => {
    const live = await createSession();
    const byHand = await createSession();
    // A paused session exists only as its stored row.
    const paused = 'paused-session';
    await ctx.sessionRepository.save({
      id: paused,
      type: 'quick',
      locationPath: '/test/path',
      serverPid: null,
      createdAt: new Date().toISOString(),
      pausedAt: new Date().toISOString(),
      workers: [],
    });
    managedIds.add(live).add(paused);

    const received = parseOverTheWire([
      ...ctx.sessionManager.getAllSessions(),
      ...(await ctx.sessionManager.getAllPausedSessions()),
    ]);

    expect(received.get(live)?.managedByConfig).toBe(true);
    expect(received.get(paused)?.pausedAt).toBeDefined();
    expect(received.get(paused)?.managedByConfig).toBe(true);
    expect('managedByConfig' in received.get(byHand)!).toBe(false);
  });

  it('makes the End Session dialog say that the declared session comes back, and not for another', async () => {
    const declared = await createSession();
    const byHand = await createSession();
    managedIds.add(declared);
    const received = parseOverTheWire(ctx.sessionManager.getAllSessions());

    const openDialog = (id: string) =>
      renderWithRouter(
        createElement(
          SessionStopTasksContext.Provider,
          { value: idleStopTasks },
          createElement(EndSessionDialog, {
            open: true,
            onOpenChange: () => {},
            sessionId: id,
            session: received.get(id),
          }),
        ),
      );

    await openDialog(declared);
    expect(screen.getByText(MANAGED_SESSION_DELETE_NOTICE)).toBeTruthy();

    cleanup();
    await openDialog(byHand);
    expect(screen.getByRole('button', { name: 'End Session' })).toBeTruthy();
    expect(screen.queryByText(MANAGED_SESSION_DELETE_NOTICE)).toBeNull();
  });
});
