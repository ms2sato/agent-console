#!/usr/bin/env bun
/**
 * Counts the bytes the installed `claude` CLI prints before it rests at its
 * first screen, started the way the server starts the built-in agent
 * (`SessionManager`, login shell, the default terminal size), and says which
 * readiness path decides for it: the bytes printed and the time passed at the
 * moment the server's own wait (`waitForWorkerReady`; see
 * docs/design/session-pause-resume.md "Readiness gate") calls the terminal
 * ready. Output that arrives after that moment does not change the answer. Run
 * it again after a CLI upgrade on the host.
 *
 * Invocation: bun scripts/smoke/probe-agent-first-frame.ts
 *
 * WHAT IT MEASURES IS A LOGGED-OUT CLI. The config directory is built from a
 * minimal base that reads no person's file, so there is no account. A logged-in
 * first screen was measured once by hand on 2026-12-27: 1850 bytes at 120x30.
 * No prompt is sent; nothing is billed.
 *
 * Exit: 0 the floor was reached and the terminal settled, 1 the quiet path or
 * the cap decided, 2 it could not run or the CLI did not
 * rest at its prompt (onboarding, a dialog).
 */
import './_env.js';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertNoClaudeAuth, CLAUDE_AUTH_ENV_VARS, seedIsolatedClaudeConfig } from './isolated-claude-config.js';
import { squash, startupScreen } from './probe-claude-folder-trust.js';
import type { AppContext } from '../../packages/server/src/app-context.js';

async function main(): Promise<number> {
  const claude = Bun.which('claude');
  if (!claude) {
    console.error('cannot run: no `claude` on PATH');
    return 2;
  }
  const claudeBinary = realpathSync(claude);

  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ac-first-frame-')));
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const folder = path.join(root, 'folder');
  const configDir = path.join(root, 'claude-config');
  for (const dir of [home, binDir, folder, path.join(root, 'ac-home')]) mkdirSync(dir, { recursive: true });
  symlinkSync(claudeBinary, path.join(binDir, 'claude'));

  for (const name of Object.keys(process.env)) {
    if (name.startsWith('CLAUDE') || (CLAUDE_AUTH_ENV_VARS as readonly string[]).includes(name)) delete process.env[name];
  }
  for (const name of ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN']) delete process.env[name];
  Object.assign(process.env, {
    HOME: home,
    AGENT_CONSOLE_HOME: path.join(root, 'ac-home'),
    PATH: `${binDir}:${process.env.PATH}`,
    LOG_LEVEL: 'error',
    CLAUDE_CONFIG_DIR: configDir,
  });
  // `CLAUDE_CODE_*` is removed from a PTY's environment, so it is set by the login shell.
  writeFileSync(
    path.join(home, '.profile'),
    `export PATH='${binDir}':"$PATH"\nexport CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nexport DISABLE_AUTOUPDATER=1\n`,
  );

  let context: AppContext | undefined;
  let shutdown: ((c: AppContext) => Promise<void>) | undefined;
  let sessionId: string | undefined;
  try {
    seedIsolatedClaudeConfig(configDir, [folder], { base: 'minimal' });
    assertNoClaudeAuth(configDir, process.env);

    const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
    const { SingleUserMode } = await import('../../packages/server/src/services/user-mode.js');
    const { bunPtyProvider } = await import('../../packages/server/src/lib/pty-provider.js');
    const { createDatabaseForTest } = await import('../../packages/server/src/database/connection.js');
    const { SqliteUserRepository } = await import('../../packages/server/src/repositories/sqlite-user-repository.js');
    const { WORKER_READY_MIN_OUTPUT_BYTES, WORKER_READY_CAP_MS } = await import('../../packages/server/src/services/session-manager.js');
    shutdown = shutdownAppContext;

    const ctx = await createTestContext({
      userMode: await SingleUserMode.create(bunPtyProvider, new SqliteUserRepository(await createDatabaseForTest())),
    });
    context = ctx;
    const me = os.userInfo();
    const user = await ctx.userRepository.upsertByOsUid(me.uid, me.username, home);

    console.log(`CLI: ${Bun.spawnSync([claudeBinary, '--version']).stdout.toString().trim()} (logged out)`);
    const session = await ctx.sessionManager.createSession(
      { type: 'quick', locationPath: folder, agentId: 'claude-code-builtin' },
      { createdBy: user.id },
    );
    sessionId = session.id;
    const workerId = session.workers.find((w) => w.type === 'agent')?.id;
    if (!workerId) throw new Error('the session has no agent worker');

    const waitStartedAt = Date.now();
    await ctx.sessionManager.waitForWorkerReady(session.id, workerId);
    // The wait does not say how it ended. Its cap counts from the start of the wait; a timer may fire a little early.
    const capped = Date.now() - waitStartedAt >= WORKER_READY_CAP_MS - 100;
    const worker = ctx.sessionManager.getWorker(session.id, workerId);
    if (worker?.type !== 'agent' || worker.commandInjectedAt === null) throw new Error('the agent command was not typed');
    const bytes = worker.postInjectionOutputBytes;
    const afterTypedMs = Date.now() - worker.commandInjectedAt;
    const overFloor = bytes >= WORKER_READY_MIN_OUTPUT_BYTES;
    const path_ = capped ? 'cap (never quiet for long enough)' : overFloor ? 'fast (output floor, then settle time)' : 'quiet (under the floor)';
    console.log(`ready ${afterTypedMs} ms after the command was typed, with ${bytes} bytes (floor ${WORKER_READY_MIN_OUTPUT_BYTES})`);
    console.log(`deciding path: ${path_}`);
    const screen = startupScreen(worker.outputBuffer);
    if (screen !== 'ready') {
      console.error(`cannot measure: the CLI is not at its prompt (${screen}): ${squash(worker.outputBuffer).slice(-600)}`);
      return 2;
    }
    console.log('This is a logged-out CLI. A logged-in first screen was measured once by hand on 2026-12-27: 1850 bytes.');
    return overFloor && !capped ? 0 : 1;
  } catch (err) {
    console.error('cannot run:', err);
    return 2;
  } finally {
    if (context && sessionId) await context.sessionManager.deleteSession(sessionId);
    if (context && shutdown) await shutdown(context);
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().then((code) => process.exit(code));
}
