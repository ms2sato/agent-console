/**
 * Topic-split test for `createMcpApp`: the `restart_agent` tool over the real
 * MCP transport, with the real SessionManager, SQLite and a mock PTY.
 */
// First: it installs the fs mocks that the production modules below need.
import {
  h,
  EMBEDDED_DEF,
  installConversionHoldHarness,
  internalAgent,
  ptyOf,
  ready,
  spawnedPtys,
  spawnCount,
  beforeClose,
  until,
  rowsOf,
} from '../../services/__tests__/conversion-hold-harness.js';
import { describe, it, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { createMcpApp, type McpDependencies } from '../mcp-server.js';
import { McpTokenRegistry, type McpAuthMode } from '../mcp-auth.js';
import { rootLogger } from '../../lib/logger.js';
import { initializeMcp, callTool, parseToolResult } from './mcp-protocol-test-helpers.js';

const ASKING =
  'The agent is waiting for an answer on its screen. A restart would lose the question. Ask a person.';
const PAUSED = 'The session is paused: it has no process; resume it.';
const NOT_TERMINAL = 'restart_agent restarts terminal agents only, not an embedded-agent or a terminal worker.';
const IN_PROGRESS = 'This agent is already restarting. Try again in a moment.';

const managed = new Set<string>();
const orchestrators: string[] = [];

async function mcp(auth: { mode?: McpAuthMode; registry?: McpTokenRegistry } = {}) {
  const app = new Hono();
  app.route(
    '',
    createMcpApp({
      sessionManager: h.manager,
      repositoryManager: { getRepository: () => ({ orchestratorSessionIds: orchestrators }) },
      isManagedSession: (id: string) => managed.has(id),
      mcpAuthMode: auth.mode ?? 'off',
      mcpTokenRegistry: auth.registry,
    } as unknown as McpDependencies),
  );
  const session = await initializeMcp(app);
  let id = 10;
  return async (args: Record<string, unknown>, headers?: Record<string, string>) => {
    const response = await callTool(app, session, 'restart_agent', args, id++, headers);
    return {
      isError: response.result?.isError === true,
      data: parseToolResult(response) as { error?: string; message?: string; outcome?: string; workerId?: string },
    };
  };
}

async function newSession(options: { parent?: string; embedded?: boolean; initialPrompt?: string } = {}) {
  const session = await h.manager.createSession(
    {
      type: 'worktree',
      locationPath: '/test/path',
      repositoryId: 'repo-1',
      worktreeId: `branch-${Math.random().toString(36).slice(2, 8)}`,
      parentSessionId: options.parent,
      initialPrompt: options.initialPrompt,
      ...(options.embedded ? { embeddedAgentId: EMBEDDED_DEF.id } : { agentId: 'claude-code-builtin' }),
    },
    { createdBy: h.ownerId, initiatedBy: h.ownerId },
  );
  return {
    id: session.id,
    workerId: session.workers.find((w) => w.type === 'agent' || w.type === 'embedded-agent')!.id,
    diffWorkerId: session.workers.find((w) => w.type === 'git-diff')!.id,
  };
}

async function family(options: { initialPrompt?: string; embedded?: boolean } = {}) {
  managed.clear();
  orchestrators.length = 0;
  const parent = await newSession();
  const child = await newSession({ parent: parent.id, ...options });
  return { parent, child };
}

/** The command typed into a terminal once its shell is ready. */
const command = (sessionId: string, workerId: string) => ptyOf(sessionId, workerId).writtenData.join('');

/** Everything a refused call must leave alone. */
async function snapshot(sessionId: string) {
  return {
    spawned: spawnCount(),
    killed: spawnedPtys().map((pty) => pty.killed),
    written: spawnedPtys().map((pty) => [...pty.writtenData]),
    queued: await rowsOf(sessionId),
  };
}

async function expectRefused(
  call: Awaited<ReturnType<typeof mcp>>,
  sessionId: string,
  args: Record<string, unknown>,
  error: string,
) {
  const before = await snapshot(sessionId);
  const result = await call(args);
  expect(result).toMatchObject({ isError: true });
  expect(result.data.error).toContain(error);
  expect(await snapshot(sessionId)).toEqual(before);
}

describe('restart_agent', () => {
  installConversionHoldHarness();

  it('restarts the only terminal agent of a child, continuing its conversation, and logs ids only', async () => {
    const { parent, child } = await family();
    const call = await mcp();
    const old = ptyOf(child.id, child.workerId);
    const conversation = internalAgent(child.id, child.workerId).sdkSessionId;
    const info = spyOn(rootLogger, 'info');
    beforeClose.push(async () => info.mockRestore());

    const result = await call({ sessionId: child.id, fromSessionId: parent.id });

    expect(result).toEqual({
      isError: false,
      data: {
        sessionId: child.id,
        workerId: child.workerId,
        outcome: 'restarted',
        message:
          'The agent is starting and continues its conversation if it had one; if it was still at its first ' +
          'prompt, send that again. Notices waiting for it are delivered when it is ready. Send it a message to ' +
          'tell it what to do. A message delivered to it shortly before the restart may not have been processed: ' +
          'send again what matters.',
      } as never,
    });
    expect(old.killed).toBe(true);
    expect(ptyOf(child.id, child.workerId)).not.toBe(old);
    expect(command(child.id, child.workerId)).toContain(`--resume`);
    expect(internalAgent(child.id, child.workerId).sdkSessionId).toBe(conversation);
    const lines = info.mock.calls
      .map((args) => args as unknown[])
      .filter(([fields]) => (fields as { event?: string }).event === 'agent_worker_restart_requested');
    expect(lines.map(([fields]) => fields)).toEqual([
      {
        event: 'agent_worker_restart_requested',
        callerSessionId: parent.id,
        sessionId: child.id,
        workerId: child.workerId,
      },
    ]);
  });

  it('delivers an initial prompt that was never delivered, once', async () => {
    // The prompt file is written by a child process, which is not run here.
    h.manager['workerManager']['runAsUserImpl'] = async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      cwdFailed: false,
    });
    const { parent, child } = await family({ initialPrompt: 'do the work' });
    const call = await mcp();
    h.manager['sessions'].get(child.id)!.initialPromptDelivered = false;

    await call({ sessionId: child.id, fromSessionId: parent.id });
    await until(() => h.manager.getSession(child.id)!.initialPromptDelivered === true);
    expect(command(child.id, child.workerId)).toContain('.prompt');

    await call({ sessionId: child.id, fromSessionId: parent.id });
    expect(command(child.id, child.workerId)).toContain('--resume');
    expect(command(child.id, child.workerId)).not.toContain('.prompt');
  });

  for (const state of ['active', 'idle'] as const) {
    it(`restarts an ${state} agent`, async () => {
      const { parent, child } = await family();
      const call = await mcp();
      internalAgent(child.id, child.workerId).activityState = state;
      spyOn(h.manager, 'getWorkerActivityState').mockReturnValue(state);

      expect((await call({ sessionId: child.id, fromSessionId: parent.id })).data.outcome).toBe('restarted');
    });
  }

  it('allows a designated Orchestrator and a declared (managed) target', async () => {
    const { child } = await family();
    const boss = await newSession();
    orchestrators.push(boss.id);
    managed.add(child.id);
    const call = await mcp();

    expect((await call({ sessionId: child.id, fromSessionId: boss.id })).data.outcome).toBe('restarted');
  });

  it('refuses an unrelated session, a missing caller session and the caller itself', async () => {
    const { parent, child } = await family();
    const unrelated = await newSession();
    const call = await mcp();

    await expectRefused(call, child.id, { sessionId: child.id, fromSessionId: unrelated.id }, 'may not restart the agent of');
    await expectRefused(call, child.id, { sessionId: child.id, fromSessionId: 'no-such' }, 'Sender session no-such not found');
    orchestrators.push(child.id);
    await expectRefused(call, child.id, { sessionId: child.id, fromSessionId: child.id }, 'cannot restart itself');
    await expectRefused(call, parent.id, { sessionId: 'no-such', fromSessionId: parent.id }, 'Session not found');
  });

  it("refuses another user's session to a verified caller", async () => {
    const { parent, child } = await family();
    const registry = new McpTokenRegistry();
    const call = await mcp({ mode: 'enforce', registry });
    const token = registry.mint({ sessionId: parent.id, workerId: parent.workerId, userId: 'someone-else' });
    const before = await snapshot(child.id);

    const result = await call({ sessionId: child.id }, { Authorization: `Bearer ${token}` });

    expect(result.isError).toBe(true);
    expect(result.data.error).toContain('identity mismatch');
    expect(await snapshot(child.id)).toEqual(before);
  });

  it('refuses a paused target', async () => {
    const { parent, child } = await family();
    const call = await mcp();
    await h.manager.pauseSession(child.id, 'user');

    await expectRefused(call, child.id, { sessionId: child.id, fromSessionId: parent.id }, PAUSED);
  });

  it('refuses a pausing target', async () => {
    const { parent, child } = await family();
    const call = await mcp();
    spyOn(h.manager, 'isPausing').mockImplementation((id) => id === child.id);

    await expectRefused(call, child.id, { sessionId: child.id, fromSessionId: parent.id }, PAUSED);
  });

  it('refuses a target that is asking', async () => {
    const { parent, child } = await family();
    const call = await mcp();
    spyOn(h.manager, 'getWorkerActivityState').mockReturnValue('asking');

    await expectRefused(call, child.id, { sessionId: child.id, fromSessionId: parent.id }, ASKING);
  });

  it('refuses while a restart is in progress, without the info line', async () => {
    const { parent, child } = await family();
    const call = await mcp();
    const manager = h.manager['workerManager'];
    const original = manager.activateAgentWorkerPty.bind(manager);
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    beforeClose.push(async () => gate.resolve());
    spyOn(manager, 'activateAgentWorkerPty').mockImplementationOnce(async (worker, params) => {
      reached.resolve();
      await gate.promise;
      return original(worker, params);
    });
    const first = h.manager.restartAgentWorker(child.id, child.workerId, 'system');
    beforeClose.push(async () => first);
    await reached.promise;
    const info = spyOn(rootLogger, 'info');
    beforeClose.push(async () => info.mockRestore());

    await expectRefused(call, child.id, { sessionId: child.id, fromSessionId: parent.id }, IN_PROGRESS);

    expect(
      info.mock.calls.filter(
        (args) => ((args as unknown[])[0] as { event?: string }).event === 'agent_worker_restart_requested',
      ),
    ).toEqual([]);
    gate.resolve();
    await first;
  });

  it('refuses an embedded-agent target, with or without its workerId', async () => {
    const { parent, child } = await family({ embedded: true });
    const call = await mcp();
    const args = { sessionId: child.id, fromSessionId: parent.id };

    await expectRefused(call, child.id, args, 'has no terminal agent');
    await expectRefused(call, child.id, { ...args, workerId: child.workerId }, NOT_TERMINAL);
  });

  it('selects the worker: another type and an unknown id are errors, two agents need workerId', async () => {
    const { parent, child } = await family();
    const call = await mcp();
    const args = { sessionId: child.id, fromSessionId: parent.id };

    await expectRefused(call, child.id, { ...args, workerId: child.diffWorkerId }, NOT_TERMINAL);
    await expectRefused(call, child.id, { ...args, workerId: 'nope' }, 'Worker not found');

    const second = (await h.manager.createWorker(child.id, {
      type: 'agent',
      agentId: 'claude-code-builtin',
      name: 'Second',
    }))!;
    await expectRefused(call, child.id, args, `pass workerId: ${child.workerId}, ${second.id}`);

    const untouched = ptyOf(child.id, child.workerId);
    ready(untouched);
    expect((await call({ ...args, workerId: second.id })).data.workerId).toBe(second.id);
    expect(untouched.killed).toBe(false);
  });
});
