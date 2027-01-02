/**
 * Real-git-subprocess regression test for the `SandboxPreparationError`
 * branch of `ConditionalWakeupManager.checkCondition` (Issue #2376): a
 * non-"not a git repository" git failure (here, a session `cwd` that was
 * never created, so `Bun.spawn(['git', ...])` fails with a real ENOENT
 * before any git process exists) must propagate and fail closed as
 * `completed_blocked`, never leak the raw error text, and never leave the
 * underlying `spawnAsUserFn` invoked.
 *
 * This test must NOT share a process with any file that imports
 * `mock-git-helper.ts`: `mock.module` is process-global, so that import
 * would replace `lib/git.js`'s `git` export for every later file in the
 * shared process (`real-fs-invocation.test.ts` (iv) enforces this), and the
 * mock's default `git(...)` resolves successfully instead of throwing --
 * which defeats this test's whole premise (a REAL git ENOENT). It therefore
 * runs in `packages/server`'s second (real-fs) `bun test` invocation
 * (`package.json`) and calls `assertRealFs` before any other fs/spawn call,
 * per `testing.md`'s real-fs test placement rule, mirroring
 * `git-diff-base-reresolve.test.ts`'s own header rationale for the same
 * hazard. It is self-contained (its own tiny fixture builders, duplicated
 * from `conditional-wakeup-manager.test.ts` rather than imported from it)
 * so it pulls in none of that file's own top-level imports, one of which
 * (`mock-fs-helper.ts`) is itself a poisoner `real-fs-invocation.test.ts`
 * (iv) forbids a real-fs file from loading.
 */
import { describe, it, expect, mock } from 'bun:test';
import * as os from 'node:os';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';
import {
  ConditionalWakeupManager,
  type ConditionalWakeupSession,
  type ConditionalWakeupSessionManager,
} from '../conditional-wakeup-manager.js';
import { InteractiveProcessManager } from '../interactive-process-manager.js';
import { SandboxPreparationError } from '../caller-command-execution.js';
import type { SpawnAsUserFn, SpawnAsUserOpts } from '../privilege-elevation.js';
import { toSpawnAsUserResult, type FakeSubprocess } from '../../__tests__/utils/fake-spawn-as-user.js';
import type { EmbeddedToolPolicyRepositoryManager, EmbeddedToolPolicyRepository } from '../../mcp/mcp-tool-policy.js';
import type { EmbeddedAgentSandboxConfig } from '@agent-console/shared';

function fakePolicyManagers(opts: {
  sessions?: Record<string, ConditionalWakeupSession>;
  repositories?: Record<string, EmbeddedToolPolicyRepository>;
}): { sessionManager: ConditionalWakeupSessionManager; repositoryManager: EmbeddedToolPolicyRepositoryManager } {
  const sessions = opts.sessions ?? {};
  const repositories = opts.repositories ?? {};
  return {
    sessionManager: {
      getSession: (id) => sessions[id],
      isDeleting: () => false,
      isPausing: () => false,
      isConverting: () => false,
      isWorkerRemovedFromLiveSession: () => false,
    },
    repositoryManager: { getRepository: (id) => repositories[id] },
  };
}

/** A resolved `EmbeddedAgentSandboxConfig` fixture, `enabled` and `bashRules` overridable. */
function fakeSandboxConfig(overrides: Partial<EmbeddedAgentSandboxConfig> = {}): EmbeddedAgentSandboxConfig {
  return {
    enabled: false,
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
    bashRules: { deny: [], allow: [], ask: [] },
    ...overrides,
  };
}

/** A `FakeSubprocess` that exits with `exitCode` immediately, with empty stdout/stderr. */
function fakeImmediateExitSubprocess(exitCode: number): FakeSubprocess {
  return {
    exited: Promise.resolve(exitCode),
    stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
    stdout: new ReadableStream({ start: (c) => c.close() }),
    stderr: new ReadableStream({ start: (c) => c.close() }),
    kill: () => {},
  };
}

describe('ConditionalWakeupManager: SandboxPreparationError via a real git ENOENT (Issue #2376)', () => {
  it(
    'completes as completed_blocked via SandboxPreparationError (Issue #2376) when the ASRT wrap ' +
      'preparation fails -- a real git-directory resolution failure (a cwd that does not exist at ' +
      'all, so git itself cannot even be spawned) that is NOT the "not a git repository" shape -- ' +
      'and the raw underlying error never reaches the notification',
    async () => {
      await assertRealFs('conditional-wakeup-sandbox-prep-real-git');

      let onWakeup: ReturnType<typeof mock>;
      onWakeup = mock(async () => 'delivered' as const);
      let elevatedManager: ConditionalWakeupManager | undefined;
      try {
        // Same real, unmocked `gitImpl` as this file's whole premise --
        // `checkCondition` is called with no `SpawnCallerCommandDeps` --
        // but here the session's own cwd points at a directory that was
        // never created, so `resolveSandboxGitDirs`'s underlying
        // `Bun.spawn(['git', ...])` call throws synchronously (ENOENT,
        // confirmed empirically) BEFORE any git process exists to produce
        // a "fatal: not a git repository" stderr -- the one shape
        // `resolveSandboxGitDirs`'s own catch block tolerates as "nothing
        // to protect". Every other failure, including this one, must
        // propagate and fail closed.
        const nonexistentCwd = `${os.tmpdir()}/agent-console-smoke-nonexistent-cwd-${Math.random().toString(36).slice(2)}`;
        const { sessionManager, repositoryManager } = fakePolicyManagers({
          sessions: {
            'session-1': {
              type: 'quick',
              workers: [{ id: 'worker-1', type: 'terminal' }],
              locationPath: nonexistentCwd,
            },
          },
        });
        const resolveEmbeddedAgentSandboxConfigFn = async () => fakeSandboxConfig({ enabled: true });
        const captured: Array<{ opts: SpawnAsUserOpts }> = [];
        const fn: SpawnAsUserFn = (opts) => {
          captured.push({ opts });
          return toSpawnAsUserResult({
            subprocess: fakeImmediateExitSubprocess(0),
            stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
          });
        };
        elevatedManager = new ConditionalWakeupManager(
          onWakeup,
          fn,
          sessionManager,
          repositoryManager,
          null,
          resolveEmbeddedAgentSandboxConfigFn,
          undefined,
          // This case is about the sandbox preparation itself, so the folder question answers ok.
          { checkFolder: async () => ({ outcome: 'ok' }) },
        );

        const wakeup = await elevatedManager.createWakeup({
          sessionId: 'session-1',
          workerId: 'worker-1',
          intervalSeconds: 30,
          conditionScript: 'exit 0',
          onTrueMessage: 'Done',
        });
        await elevatedManager['checkCondition'](wakeup.id);

        // The underlying spawn must never have been reached -- the
        // preparation failure is caught BEFORE the config file would be
        // written or `spawnAsUserFn` would be called.
        expect(captured).toHaveLength(0);
        expect(onWakeup).toHaveBeenCalledTimes(1);
        const call = onWakeup.mock.calls[0]?.[0];
        expect(call.status).toBe('completed_blocked');
        // The notice goes to the worker that owns the wakeup.
        expect({ sessionId: call.sessionId, workerId: call.workerId }).toEqual({
          sessionId: 'session-1',
          workerId: 'worker-1',
        });
        expect(call.notificationMessage).toBe(
          "Conditional wakeup cancelled: This agent's OS-level sandbox could not be prepared; refusing to run this " +
            "command. Fix this agent's OS-level sandbox configuration, then create a new conditional wakeup.",
        );
        expect(call.notificationMessage).toContain("This agent's OS-level sandbox could not be prepared");
        // The follow-up guidance sentence for this error category must
        // point at the sandbox configuration -- not the Bash permission
        // policy, which is a different setting entirely and would send
        // the caller to the wrong place to fix this.
        expect(call.notificationMessage).toContain("Fix this agent's OS-level sandbox configuration");
        expect(call.notificationMessage).not.toContain('Bash permission policy');
        // The raw ENOENT text and the nonexistent cwd itself must never
        // leak into the notification -- SandboxPreparationError's message
        // is fixed and category-only.
        expect(call.notificationMessage).not.toContain('ENOENT');
        expect(call.notificationMessage).not.toContain(nonexistentCwd);
        // No further check fires afterward -- the wakeup is genuinely
        // gone, not merely marked blocked.
        expect(elevatedManager.getWakeup(call.id)).toBeUndefined();
        await elevatedManager['checkCondition'](call.id);
        expect(onWakeup).toHaveBeenCalledTimes(1);
      } finally {
        elevatedManager?.disposeAll();
      }
    },
  );
});

describe('InteractiveProcessManager.runProcess: a command directory that is missing, sandbox enabled', () => {
  it('rejects with SandboxPreparationError and starts nothing', async () => {
    await assertRealFs('conditional-wakeup-sandbox-prep-real-git: runProcess');
    const spawned: SpawnAsUserOpts[] = [];
    const spawnAsUserFn: SpawnAsUserFn = (opts) => {
      spawned.push(opts);
      return toSpawnAsUserResult({
        subprocess: fakeImmediateExitSubprocess(0),
        stdin: { write: () => 0, end: () => 0, flush: () => Promise.resolve(0) },
      });
    };
    const manager = new InteractiveProcessManager(
      () => {},
      () => {},
      undefined,
      spawnAsUserFn,
    );

    const attempt = manager.runProcess({
      sessionId: 'session-1',
      workerId: 'worker-1',
      command: 'echo hi',
      cwd: `${os.tmpdir()}/agent-console-nonexistent-cwd-${Math.random().toString(36).slice(2)}`,
      context: {
        callerKind: 'terminal-agent',
        originSessionId: 'session-1',
        isDesignatedOrchestrator: false,
        sandboxConfig: { status: 'resolved', config: fakeSandboxConfig({ enabled: true }) },
        bashRules: null,
      },
    });

    await expect(attempt).rejects.toBeInstanceOf(SandboxPreparationError);
    await expect(attempt).rejects.toThrow(
      "This agent's OS-level sandbox could not be prepared; refusing to run this command.",
    );
    expect(spawned).toHaveLength(0);
    expect(manager.listProcesses('session-1')).toHaveLength(0);
  });
});
