/**
 * Subprocess Boundary Test: the `credential-source` event.
 *
 * The event is produced by the REAL `SdkEngine` emit path (over a fake
 * `queryFn`, so no CLI and no credential), serialized as the subprocess writes
 * it, and fed to the REAL server line parser through a fake subprocess's
 * stdout. It must reach the server log and must not reach the worker output
 * file.
 *
 * NOTE: packages/integration uses a FLAT sibling test layout (no __tests__/).
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import type { FileSink, Subprocess } from 'bun';
import type { Query, SDKMessage, SDKSystemMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  setupTestEnvironment,
  cleanupTestEnvironment,
  getTestConfigDir,
} from '@agent-console/server/src/__tests__/test-utils';
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { rootLogger } from '@agent-console/server/src/lib/logger';
import { CLAUDE_SDK_AGENT_ID } from '@agent-console/server/src/services/embedded-agent-manager';
import type { SpawnAsUserFn } from '@agent-console/server/src/services/privilege-elevation';
import { SdkEngine, type SdkEngineDeps } from '@agent-console/embedded-agent/src/sdk-engine';

const LOCATION_PATH = '/test/credential-source-quick';
const LOG_MESSAGE = 'Embedded-agent credential source';

// Each fake below is checked with `satisfies Pick<...>` against the members it
// implements, then asserted directly to the full type.
type PipedSubprocess = Subprocess<'pipe', 'pipe', 'pipe'>;

function makeFakeSpawn(): { fn: SpawnAsUserFn; pushStdoutLine: (line: string) => void } {
  const encoder = new TextEncoder();
  let stdoutController: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
  const fn: SpawnAsUserFn = () => {
    let stderrController: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
    const stdout = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        stdoutController = controller;
      },
    });
    const stderr = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        stderrController = controller;
      },
    });
    let resolveExited: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => {
      resolveExited = resolve;
    });
    const sink = {
      // Exit on `shutdown`, as the real engine does, so teardown does not
      // run out the kill escalation.
      write: (chunk: string | Uint8Array) => {
        const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
        if (text.includes('"type":"shutdown"')) {
          resolveExited(0);
          stdoutController?.close();
          stderrController?.close();
        }
        return 0;
      },
      end: () => 0,
      flush: () => 0,
    } satisfies Pick<FileSink, 'write' | 'end' | 'flush'>;
    const stdin = sink as FileSink;
    const subprocess = {
      pid: 4242,
      exited,
      stdin,
      stdout,
      stderr,
      kill: () => {},
    } satisfies Pick<PipedSubprocess, 'pid' | 'exited' | 'stdin' | 'stdout' | 'stderr' | 'kill'>;
    return { subprocess: subprocess as PipedSubprocess, stdin, elevated: false };
  };
  return {
    fn,
    pushStdoutLine: (line) => {
      if (!stdoutController) throw new Error('stdout controller not initialized');
      stdoutController.enqueue(encoder.encode(`${line}\n`));
    },
  };
}

/** Run the real engine to its first `system:init` and return the lines it would write to stdout. */
async function engineLinesAtFirstInit(): Promise<string[]> {
  const lines: string[] = [];
  const queryFn: SdkEngineDeps['queryFn'] = () => {
    const messages = (async function* (): AsyncGenerator<SDKMessage, void> {
      const init = {
        type: 'system',
        subtype: 'init',
        apiKeySource: 'ANTHROPIC_API_KEY',
        claude_code_version: '2.1.238',
        session_id: '22222222-2222-2222-2222-222222222222',
        tools: [] as SDKSystemMessage['tools'],
        mcp_servers: [] as SDKSystemMessage['mcp_servers'],
      } satisfies Pick<
        SDKSystemMessage,
        'type' | 'subtype' | 'apiKeySource' | 'claude_code_version' | 'session_id' | 'tools' | 'mcp_servers'
      >;
      yield init as SDKMessage;
      await new Promise<never>(() => {});
    })();
    const methods = {
      accountInfo: async () => ({ email: 'email-marker', apiProvider: 'firstParty' as const }),
      close: () => {},
    } satisfies Pick<Query, 'accountInfo' | 'close'>;
    return Object.assign(messages, methods) as Query;
  };

  const engine = new SdkEngine({
    cwd: LOCATION_PATH,
    claudeCodePath: '/opt/test/claude',
    model: 'claude-sonnet-5',
    mcp: { baseUrl: 'http://mcp.local', token: 'token' },
    emit: (event) => lines.push(JSON.stringify(event)),
    autoCompaction: false,
    disableClaudeAiConnectors: false,
    queryFn,
    ruleActivator: {
      matchScopedRules: () => [],
      activate: async () => {
        throw new Error('not used');
      },
    },
    discoveredProjectMcpServers: new Map(),
    initialAllowedProjectMcpServers: [],
    expectedMcpServerNames: { userLocal: new Set(), unavailable: false },
    agents: {},
  });
  await waitFor(() => lines.some((l) => l.includes('"type":"credential-source"')));
  engine.dispose();
  return lines;
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe('Subprocess Boundary: credential-source event', () => {
  let ctx: AppContext;
  let fake: ReturnType<typeof makeFakeSpawn>;

  beforeEach(async () => {
    await setupTestEnvironment();
    setupMemfs({ [`${getTestConfigDir()}/.keep`]: '', [LOCATION_PATH]: null });
    fake = makeFakeSpawn();
    ctx = await createTestContext({ ptyProvider: createMockPtyProvider(), spawnAsUserFn: fake.fn });
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  // Mutation measured: each of these fails this test -- removing the server's
  // server-only route, appending the line before handling it, and the engine
  // spreading the whole AccountInfo into the event.
  it("an event from the engine's emit path reaches the server log and not the output file", async () => {
    const owner = await ctx.userRepository.upsertByOsUid(31415, 'cred-owner', '/home/cred-owner');
    const session = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: LOCATION_PATH },
      { createdBy: owner.id },
    );
    const worker = await ctx.sessionManager.createWorker(session.id, {
      type: 'embedded-agent',
      embeddedAgentId: CLAUDE_SDK_AGENT_ID,
    });
    if (!worker) throw new Error('createWorker returned null');
    await ctx.sessionManager.activateEmbeddedAgentWorker(session.id, worker.id);

    const lines = await engineLinesAtFirstInit();
    const infoSpy = spyOn(rootLogger, 'info');
    try {
      for (const line of lines) fake.pushStdoutLine(line);
      // A later line marks the point past which the engine's lines were handled.
      fake.pushStdoutLine(JSON.stringify({ v: 1, type: 'state', state: 'active' }));
      const history = async () =>
        (await ctx.sessionManager.getWorkerOutputHistory(session.id, worker.id))?.data ?? '';
      await waitFor(async () => (await history()).includes('"state":"active"'));

      const logged = infoSpy.mock.calls.filter((call) => (call[1] as unknown) === LOG_MESSAGE);
      expect(logged).toHaveLength(1);
      expect(logged[0]![0] as unknown).toMatchObject({
        sessionId: session.id,
        workerId: worker.id,
        engine: 'claude-sdk',
        apiKeySource: 'ANTHROPIC_API_KEY',
        claudeCodeVersion: '2.1.238',
        accountInfo: 'ok',
        apiProvider: 'firstParty',
      });
      expect(JSON.stringify(logged).includes('email-marker')).toBe(false);
      // The other engine line did go to the file, the server-only one did not.
      const data = await history();
      expect(data.includes('"sdk-session-id"')).toBe(true);
      expect(data.includes('credential-source')).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
