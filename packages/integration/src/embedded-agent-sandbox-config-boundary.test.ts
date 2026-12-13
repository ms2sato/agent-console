/**
 * Client-Server Boundary Test: `init.sandboxConfig` wire field (Layer 2 PR
 * D2, Issue #2359). Per pre-pr-completeness.md Q10, a shared-type field
 * crossing the server/subprocess wire needs an integration test exercising
 * the REAL chain end to end -- a schema unit test never touches the wire
 * boundary, and a service unit test (embedded-agent-worker-service.test.ts's
 * own "sandboxConfig wire composition" describe block) mocks its
 * collaborators and never serializes the init command to a real stdin write
 * and re-parses it through the real `EmbeddedAgentCommandSchema`.
 *
 * This test drives the real chain: `EmbeddedAgentWorkerService.activate`
 * (via `SessionManager`) -> the REAL `JSON.stringify`d init line written to
 * the fake subprocess's stdin -> re-parsed through the REAL
 * `EmbeddedAgentCommandSchema` (the exact parser `main.ts` uses) -- for each
 * of the three rows of the Issue's reduction table, driven via the
 * `resolveSandboxConfigFn` DI seam on `createTestContext`.
 *
 * NOTE: packages/integration uses a FLAT sibling test layout (no __tests__/).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fs } from 'node:fs';
import * as v from 'valibot';

import {
  setupTestEnvironment,
  cleanupTestEnvironment,
  getTestConfigDir,
} from '@agent-console/server/src/__tests__/test-utils';
import { setupMemfs } from '@agent-console/server/src/__tests__/utils/mock-fs-helper';
import { createTestContext, shutdownAppContext } from '@agent-console/server/src/app-context';
import type { AppContext } from '@agent-console/server/src/app-context';
import { createMockPtyProvider } from '@agent-console/server/src/__tests__/utils/mock-pty';
import { CLAUDE_SDK_AGENT_ID } from '@agent-console/server/src/services/embedded-agent-manager';
import { resolveEmbeddedAgentSandboxConfig } from '@agent-console/server/src/services/embedded-agent-sandbox-config';
import type { SpawnAsUserFn, SpawnAsUserResult } from '@agent-console/server/src/services/privilege-elevation';

import { EmbeddedAgentCommandSchema, type EmbeddedAgentSandboxConfig } from '@agent-console/shared';

const TEST_REPO_PATH = '/test/sandbox-config-repo';

/** Minimal subset of Bun's FileSink consumed by EmbeddedAgentWorkerService. */
interface FakeFileSink {
  write: (chunk: string | Uint8Array) => number;
  end: () => void;
  flush: () => number;
}

function makeFakeSpawn(): {
  fn: SpawnAsUserFn;
  stdinWrites: string[];
} {
  const stdinWrites: string[] = [];
  const fn: SpawnAsUserFn = (_opts) => {
    let localStdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let localStderrController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        localStdoutController = controller;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        localStderrController = controller;
      },
    });
    let resolveExited: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => {
      resolveExited = resolve;
    });
    const stdin: FakeFileSink = {
      write: (chunk) => {
        const line = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
        stdinWrites.push(line);
        try {
          const parsed: unknown = JSON.parse(line.trim());
          if (typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === 'shutdown') {
            resolveExited(0);
            localStdoutController?.close();
            localStderrController?.close();
          }
        } catch {
          // Not a single-line JSON command; ignore.
        }
        return 0;
      },
      end: () => {},
      flush: () => 0,
    };
    const subprocess = { pid: 31337, exited, stdin, stdout, stderr, kill: () => {} };
    return { subprocess, stdin, elevated: false } as unknown as SpawnAsUserResult;
  };
  return { fn, stdinWrites };
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe('Client-Server Boundary: init.sandboxConfig wire field (Layer 2 PR D2, #2359)', () => {
  let ctx: AppContext;

  beforeEach(async () => {
    await setupTestEnvironment();
    setupMemfs({
      [`${getTestConfigDir()}/.keep`]: '',
      [`${TEST_REPO_PATH}/.git/HEAD`]: 'ref: refs/heads/main',
    });
  });

  afterEach(async () => {
    await ctx.sandboxSettingsCheck.settled();
    await shutdownAppContext(ctx);
    await cleanupTestEnvironment();
  });

  async function activateAndGetFirstInit(
    resolveSandboxConfigFnOverride: typeof resolveEmbeddedAgentSandboxConfig,
    opts: { engine?: 'claude-sdk' | 'openai-api' } = {},
  ) {
    const engine = opts.engine ?? 'claude-sdk';
    const fake = makeFakeSpawn();
    ctx = await createTestContext({
      ptyProvider: createMockPtyProvider(),
      spawnAsUserFn: fake.fn,
      resolveSandboxConfigFn: resolveSandboxConfigFnOverride,
      // The background checks of session creation: kept off the host.
      inspectSandboxSettingsFn: async () => ({
        findings: [],
        config: null,
        checkedFiles: [],
        managedSettingsDropInDir: '/test/no-managed-settings.d',
      }),
    });
    const owner = await ctx.userRepository.upsertByOsUid(97531, 'sandbox-config-owner', '/home/sandbox-config-owner');
    const repository = await ctx.repositoryManager.registerRepository(TEST_REPO_PATH);
    const session = await ctx.sessionManager.createSession(
      {
        type: 'worktree',
        locationPath: TEST_REPO_PATH,
        repositoryId: repository.id,
        worktreeId: 'main',
        agentId: 'claude-code-builtin',
      },
      { createdBy: owner.id },
    );
    const embeddedAgentId =
      engine === 'claude-sdk'
        ? CLAUDE_SDK_AGENT_ID
        : (
            await ctx.embeddedAgentManager.createEmbeddedAgent(
              { engine: 'openai-api', name: 'Local model', provider: { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' } },
              owner.id,
            )
          ).id;
    const worker = await ctx.sessionManager.createWorker(session.id, {
      type: 'embedded-agent',
      embeddedAgentId,
    });
    expect(worker).not.toBeNull();

    await ctx.sessionManager.activateEmbeddedAgentWorker(session.id, worker!.id);
    await waitFor(() => fake.stdinWrites.length >= 1);

    const initRaw = JSON.parse(fake.stdinWrites[0]);
    const parsed = v.safeParse(EmbeddedAgentCommandSchema, initRaw);
    expect(parsed.success).toBe(true);
    if (!parsed.success || parsed.output.type !== 'init' || parsed.output.engine !== engine) {
      throw new Error(`expected a ${engine} init command`);
    }
    return parsed.output;
  }

  it('resolver returns a disabled config -> sandboxConfig carries the FULL config object (enabled: false preserved) on the real wire frame (#2371)', async () => {
    const disabledConfig = {
      enabled: false,
      filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      bashRules: { deny: ['rm -rf *'], allow: [], ask: [] },
    };
    const init = await activateAndGetFirstInit(async () => disabledConfig);
    expect(init.sandboxConfig).toEqual(disabledConfig);
  });

  it('resolver returns an enabled config with non-empty lists -> sandboxConfig equals that exact config on the real wire frame', async () => {
    const enabledConfig: EmbeddedAgentSandboxConfig = {
      enabled: true,
      filesystem: { denyRead: ['/home/x/.ssh'], allowRead: [], allowWrite: [], denyWrite: ['/srv/repo.git/hooks'] },
      network: { allowedDomains: ['example.com'], deniedDomains: [] },
      bashRules: { deny: ['rm -rf *'], allow: [], ask: [] },
    };
    const init = await activateAndGetFirstInit(async () => enabledConfig);
    expect(init.sandboxConfig).toEqual(enabledConfig);
  });

  it('resolver throws (unresolved) -> sandboxConfig: null on the real wire frame', async () => {
    const init = await activateAndGetFirstInit(async () => {
      throw new Error('simulated managed settings read failure');
    });
    expect(init.sandboxConfig).toBeNull();
  });

  // Layer 2 PR E (#2365): the same three-row reduction, now extended to a
  // real `openai-api` worker's own wire frame.
  describe('openai-api arm (Layer 2 PR E, #2365)', () => {
    it('resolver returns a disabled config -> sandboxConfig carries the FULL config object (enabled: false preserved) on the real wire frame (#2371)', async () => {
      const disabledConfig = {
        enabled: false,
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        network: { allowedDomains: [], deniedDomains: [] },
        bashRules: { deny: ['rm -rf *'], allow: [], ask: [] },
      };
      const init = await activateAndGetFirstInit(async () => disabledConfig, { engine: 'openai-api' });
      expect(init.sandboxConfig).toEqual(disabledConfig);
    });

    it('resolver returns an enabled config with non-empty lists -> sandboxConfig equals that exact config on the real wire frame', async () => {
      const enabledConfig: EmbeddedAgentSandboxConfig = {
        enabled: true,
        filesystem: { denyRead: ['/home/x/.ssh'], allowRead: [], allowWrite: [], denyWrite: ['/srv/repo.git/hooks'] },
        network: { allowedDomains: ['example.com'], deniedDomains: [] },
        bashRules: { deny: ['rm -rf *'], allow: [], ask: [] },
      };
      const init = await activateAndGetFirstInit(async () => enabledConfig, { engine: 'openai-api' });
      expect(init.sandboxConfig).toEqual(enabledConfig);
    });

    it('resolver throws (unresolved) -> sandboxConfig: null on the real wire frame', async () => {
      const init = await activateAndGetFirstInit(
        async () => {
          throw new Error('simulated managed settings read failure');
        },
        { engine: 'openai-api' },
      );
      expect(init.sandboxConfig).toBeNull();
    });
  });

  // Issue #2440: the server's own text, not a hand-built one. The real
  // resolver reads and classifies the file (the test server does not elevate,
  // so the read is its own `fs` call); only the home lookup is substituted.
  describe.each(['claude-sdk', 'openai-api'] as const)('init.sandboxRefusalText (%s, #2440)', (engine) => {
    const HOME = '/home/sandbox-config-owner';

    async function activateWithUserSettings(content: string) {
      await fs.mkdir(`${HOME}/.claude`, { recursive: true });
      await fs.writeFile(`${HOME}/.claude/settings.json`, content);
      return activateAndGetFirstInit(
        (opts) =>
          resolveEmbeddedAgentSandboxConfig({
            ...opts,
            managedSettingsPath: '/test/no-managed-settings.json',
            managedSettingsDropInDir: '/test/no-managed-settings.d',
            lookupOsUserFn: async () => ({ uid: 97531, homeDir: HOME }),
          }),
        { engine },
      );
    }

    it('carries the file, the defect and the fix when the settings block', async () => {
      const init = await activateWithUserSettings('{"permissions": {},}');
      expect(init.sandboxConfig).toBeNull();
      expect(init.sandboxRefusalText).toStartWith(`Refused: ${HOME}/.claude/settings.json cannot be applied`);
      expect(init.sandboxRefusalText).toContain('a trailing comma at 1:19');
      expect(init.sandboxRefusalText).toContain('Fix: Make the file plain JSON: remove the trailing commas.');
    });

    it('is absent when the settings resolve', async () => {
      const init = await activateWithUserSettings('{"permissions": {}}');
      expect(init.sandboxConfig).not.toBeNull();
      expect(init).not.toHaveProperty('sandboxRefusalText');
    });
  });
});
