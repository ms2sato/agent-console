#!/usr/bin/env bun
/**
 * Real-host smoke for holding the completion message while the shared account's
 * CLI waits at the folder-trust dialog (Issue #2447;
 * `docs/design/shared-orchestrator-session.md`, "Holding the completion
 * message"). Personal sessions of account A are converted through the real
 * `/api` route to account B, whose `~/.claude.json` does not trust the
 * repository. The REAL `claude` CLI runs in real elevated PTYs; the model is a
 * stub on loopback (`stub-anthropic-api.ts`), so nothing is billed.
 *
 * Invocation (as the server's service user):
 *   bun scripts/smoke/check-conversion-trust-hold.ts <account-A> <account-B>
 * Without arguments it skips.
 *
 * Same environment as `check-conversion-conversation-carry-over.ts`: the
 * verification container (CLI in `/opt/claude-cli`, disposable accounts listed
 * in `FIXTURE_ACCOUNTS_FILE`). It writes `~/.claude`, `~/.claude.json` and a
 * block in `~/.profile` of both accounts, and removes or restores them.
 *
 * What is asserted:
 *   (0) Positive control, a repository B trusts: the completion message reaches
 *       the model, no hold todo is made, no stored row is left.
 *   (1) Untrusted repository, the dialog left unanswered past the readiness
 *       cap: nothing is written to the PTY after the resume command, no model
 *       request carries the message, the CLI is still running at the dialog,
 *       the deferred row exists, and one open hold todo exists.
 *   (2) Same session, answered "yes" in the PTY: the message is delivered
 *       exactly once, the row is gone and the todo is done.
 *   (3) Another untrusted repository, answered "no" (Enter) once the hold todo
 *       exists: the terminal ends with the CLI, nothing but that Enter is
 *       written to any PTY, the row and the todo stay. After the next
 *       activation through the worker restart route and "yes", the message is
 *       delivered exactly once and the todo is done.
 *
 * What is written to a PTY is observed by wrapping the production PtyProvider:
 * each spawned PTY's `write` is recorded, then passed on unchanged.
 *
 * Recorded proxies (none is inside the chain under test):
 *   1. The model: a stub API. Production-real: the CLI binary, its dialog, its
 *      transcripts, its records and its `--resume`.
 *   2. Onboarding and API-key approval are written into each account's
 *      `~/.claude.json` beforehand, and folder trust where an arm needs it.
 *      The trust answers under test are typed into the dialog.
 *   3. `ctx.userMode.authenticate` returns the previous owner (the seam
 *      `authMiddleware` already calls); the real router, authorization,
 *      conversion service and restart route run unchanged.
 *
 * Exit codes: 0 all assertions passed (or skipped), 1 an assertion failed,
 * 2 bad usage / could not run.
 */

import './_env.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { rm, stat as statFile } from 'node:fs/promises';
import { createDisposableMultiUserHome } from './disposable-multi-user-home.js';
import {
  SHARED_GROUP,
  UsageError,
  buildSafeDirectoryTargets,
  buildSafeDirectoryUnsetCommand,
  findSafeDirectoryResidue,
  interpretGitConfigGetAll,
  isMemberOfGroup,
  parseArgs,
} from './check-session-ownership-conversion.js';
import {
  FIXTURE_ACCOUNTS_FILE,
  buildClaudeConfig,
  buildProfileBlock,
  createCleanupSteps,
  createTeardownGate,
  findTurnRequest,
  fixtureRefusal,
} from './check-conversion-conversation-carry-over.js';
import { lastTrustDialog, squash, startupScreen } from './probe-claude-folder-trust.js';
import { startStubAnthropicApi, type StubAnthropicApi } from './stub-anthropic-api.js';
import type { AppContext } from '../../packages/server/src/app-context.js';
import type { PtyProvider } from '../../packages/server/src/lib/pty-provider.js';

/**
 * Whether the output of the current PTY ends at a trust dialog, about the folder
 * or the repository. Unlike `startupScreen`, it does not anchor on the echo of
 * the typed command, which the shell may redraw in pieces.
 */
function atTrustDialog(output: string): boolean {
  const text = squash(output);
  const trust = lastTrustDialog(text);
  return trust !== null && trust.at > text.lastIndexOf('ClaudeCodev');
}

const USAGE = 'usage: bun scripts/smoke/check-conversion-trust-hold.ts <account-A-username> <account-B-username>';

const CLI_DIR = '/opt/claude-cli';
const STUB_API_KEY = 'sk-ant-stub-not-a-key';
const CLAUDE_STATE = ['.claude', '.claude.json'];
/** What the resume digest is tagged with when it is written to a worker. */
const DIGEST_TAG = '[internal:paused-digest]';
/** How the digest names the entry the conversion queued: the completion message's. */
const COMPLETION_ENTRY = 'from=session-conversion';
const HOLD_TODO_TITLE = 'Answer the prompt in the terminal';
const DOWN = '\x1b[B';
const ENTER = '\r';
/** Keys sent as soon as the dialog is drawn can be lost. */
const INPUT_SETTLE_MS = 1500;
/** How long past the readiness cap a message that was going to be typed has certainly been typed. */
const PAST_CAP_MARGIN_MS = 15_000;

class SmokeSetupError extends Error {}

const failures: string[] = [];

function check(cond: boolean, label: string, seen?: unknown): void {
  const suffix = seen === undefined ? '' : ` (observed: ${JSON.stringify(seen)?.slice(0, 300)})`;
  console.log(`  ${cond ? 'OK' : 'FAIL'}  ${label}${suffix}`);
  if (!cond) failures.push(label);
}

/** A measured fact that no assertion depends on. Printed in the OK form so the driver shows it. */
function observe(label: string, value: unknown): void {
  console.log(`  OK  observed: ${label}: ${JSON.stringify(value)}`);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await delay(500);
  }
  return undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

/** Ids of the `claude` processes below `rootPid` in a `ps -e -o pid=,ppid=,args=` listing. */
function findCliProcesses(listing: string, rootPid: number): number[] {
  const rows = listing.split('\n').flatMap((row) => {
    const [pid, ppid, command] = row.trim().split(/\s+/);
    return command === undefined ? [] : [{ pid: Number(pid), ppid: Number(ppid), command }];
  });
  const below = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (below.has(row.ppid) && !below.has(row.pid)) {
        below.add(row.pid);
        grew = true;
      }
    }
  }
  return rows.filter((row) => below.has(row.pid) && path.basename(row.command) === 'claude').map((row) => row.pid);
}

function cliProcesses(rootPid: number): number[] {
  const listed = Bun.spawnSync(['ps', '-e', '-o', 'pid=,ppid=,args=']);
  if (listed.exitCode !== 0) throw new SmokeSetupError(`ps exited ${listed.exitCode}: ${listed.stderr.toString()}`);
  return findCliProcesses(listed.stdout.toString(), rootPid);
}

interface PtyWrite {
  pid: number;
  data: string;
  at: number;
}

/** The production provider, with every write to a PTY it spawns also recorded. */
function recordWrites(provider: PtyProvider, writes: PtyWrite[]): PtyProvider {
  return {
    spawn(command, args, options) {
      const pty = provider.spawn(command, args, options);
      const write = pty.write.bind(pty);
      pty.write = (data: string) => {
        writes.push({ pid: pty.pid, data, at: Date.now() });
        write(data);
      };
      return pty;
    },
  };
}

interface Repo {
  id: string;
  path: string;
  /** Every spelling of the main repository's path, which is where the CLI looks for trust. */
  trustPaths: string[];
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`error: ${err.message}`);
      console.error(USAGE);
      return 2;
    }
    throw err;
  }
  if (parsed.kind === 'skip') {
    console.log(`SKIP: ${USAGE} (needs two accounts without Claude Code state and the CLI in ${CLI_DIR})`);
    return 0;
  }
  const { accountA, accountB } = parsed;
  process.chdir('/');

  // `os.userInfo()` reads the environment, which `docker compose exec` does not fill in.
  const whoami = Bun.spawnSync(['id', '-un']);
  const invokingName = whoami.exitCode === 0 ? whoami.stdout.toString().trim() : os.userInfo().username;
  for (const name of [invokingName, accountA, accountB]) {
    const groups = Bun.spawnSync(['id', '-nG', name]);
    if (groups.exitCode !== 0 || !isMemberOfGroup(groups.stdout.toString(), SHARED_GROUP)) {
      console.error(`cannot run: '${name}' does not resolve or is not a member of '${SHARED_GROUP}'`);
      return 2;
    }
  }
  const pinnedVersionFile = Bun.file(`${CLI_DIR}/claude-version`);
  if (!(await pinnedVersionFile.exists())) {
    console.error(`cannot run: no pinned CLI at ${CLI_DIR} (this smoke runs in the verification container)`);
    return 2;
  }
  const pinnedVersion = (await pinnedVersionFile.text()).trim();
  const fixtures = await statFile(FIXTURE_ACCOUNTS_FILE).then(
    async ({ uid, mode }) => ({ uid, mode, text: await Bun.file(FIXTURE_ACCOUNTS_FILE).text() }),
    () => null,
  );
  const refusal = fixtureRefusal(fixtures, [accountA, accountB]);
  if (refusal !== null) {
    console.error(`cannot run: ${refusal}`);
    return 2;
  }

  // Must be set before any module that reads `serverConfig` at load time.
  process.env.AUTH_MODE = 'multi-user';
  const scratchResult = await createDisposableMultiUserHome('ac-trust-hold-smoke-', { group: SHARED_GROUP });
  if (!scratchResult.ok) {
    console.error(`cannot run: cannot build the scratch root: ${scratchResult.reason}`);
    return 2;
  }
  const scratchRoot = scratchResult.path;
  const prevUmask = scratchResult.prevUmask;
  // A throw is handled as a refusal: the umask and the first scratch root must not be left behind.
  const homeResult = await createDisposableMultiUserHome('ac-trust-hold-smoke-home-', { group: SHARED_GROUP }).catch(
    (err: unknown) => ({ ok: false as const, reason: errorText(err) }),
  );
  if (!homeResult.ok) {
    process.umask(prevUmask);
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => {});
    console.error(`cannot run: cannot build a disposable AGENT_CONSOLE_HOME: ${homeResult.reason}`);
    return 2;
  }
  const home = homeResult.path;
  process.env.AGENT_CONSOLE_HOME = home;

  const { runAsUser, rmRecursiveAsUser } = await import('../../packages/server/src/services/privilege-elevation.js');

  /** Run as an account, in its login shell; a non-zero exit is a setup failure. */
  const runOrThrow = async (username: string, command: string, stdin?: string): Promise<string> => {
    const result = await runAsUser({ username, command, cwd: '/', stdin, timeoutMs: 60_000 });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new SmokeSetupError(`as ${username}: \`${command}\` exited ${result.exitCode}: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
  const gate = createTeardownGate();
  /** `runOrThrow` for the run itself; the teardown uses `runOrThrow` directly. */
  const must = (username: string, command: string, stdin?: string): Promise<string> =>
    gate.run(() => runOrThrow(username, command, stdin));

  let stub: StubAnthropicApi | undefined;
  let ctx: AppContext | undefined;
  let shutdown: ((c: AppContext) => Promise<void>) | undefined;
  let appServer: ReturnType<typeof Bun.serve> | undefined;
  const scratchRepoCleanups: Array<() => Promise<void>> = [];
  const sessionIds = new Set<string>();
  const safeDirPaths = new Set<string>();
  /** Accounts this run wrote to, with their `~/.profile` as it was (null: there was none). */
  const touched = new Map<string, string | null>();

  const removals = createCleanupSteps();
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      // First: no further write into a home, and none still under way.
      await gate.close();
      process.umask(prevUmask);
      if (ctx) {
        for (const sid of sessionIds) {
          await removals.run(`session ${sid}`, async () => {
            await ctx?.sessionManager.deleteSession(sid);
          });
        }
        await removals.run('the server context', async () => {
          if (ctx) await shutdown?.(ctx);
        });
      }
      await removals.run('the server', async () => {
        await appServer?.stop(true);
      });
      await removals.run('the stub API', async () => {
        await stub?.stop();
      });

      for (const target of buildSafeDirectoryTargets(accountA, accountB, invokingName)) {
        const username = target.elevated ? target.username : null;
        await removals.run(`safe.directory of ${target.username}`, async () => {
          const read = interpretGitConfigGetAll(
            await runAsUser({ username, command: 'git config --global --get-all safe.directory', cwd: '/', timeoutMs: 30_000 }),
          );
          if (!read.ok) throw new Error(read.reason);
          for (const value of findSafeDirectoryResidue(read.lines, [...safeDirPaths], [scratchRoot, home])) {
            await removals.run(`safe.directory entry ${value} of ${target.username}`, () =>
              runAsUser({ username, command: buildSafeDirectoryUnsetCommand(value), cwd: '/', timeoutMs: 30_000 }),
            );
          }
        });
      }

      for (const [account, profile] of touched) {
        await removals.run(`${account}'s home`, async () => {
          const userHome = (await runOrThrow(account, 'printf %s "$HOME"')).trim();
          const remove = (name: string) =>
            removals.run(`${account}'s ${name}`, () =>
              rmRecursiveAsUser(path.join(userHome, name), account, { timeoutMs: 60_000 }),
            );
          for (const name of CLAUDE_STATE) await remove(name);
          if (profile === null) await remove('.profile');
          else {
            await removals.run(`${account}'s .profile`, async () => {
              await runOrThrow(account, 'cat > "$HOME/.profile"', profile);
            });
          }
        });
      }

      for (const dir of [home, scratchRoot]) {
        // Each owner can remove only its own part, so a single attempt may fail; what is left at the end counts.
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        for (const account of [accountA, accountB]) {
          await rmRecursiveAsUser(dir, account, { timeoutMs: 60_000 }).catch(() => {});
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
        await removals.run(`scratch directory ${dir}`, async () => {
          if (existsSync(dir)) throw new Error('could not be removed');
        });
      }
      for (const removeRepo of scratchRepoCleanups) await removals.run('scratch repository', removeRepo);
    })();
    return cleanupPromise;
  };
  /** Set once a signal asked the run to stop: the exit status that says so. */
  let interruptedStatus: number | undefined;
  for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.on(signal, () => {
      interruptedStatus ??= status;
      void cleanup().then(() => process.exit(interruptedStatus));
    });
  }

  try {
    const { lookupOsUser } = await import('../../packages/server/src/services/os-user-lookup.js');
    const osUserA = await lookupOsUser(accountA);
    const osUserB = await lookupOsUser(accountB);
    if (!osUserA || !osUserB) throw new SmokeSetupError('both accounts must exist; this smoke creates none');
    for (const account of [accountA, accountB]) {
      if (account === invokingName) throw new SmokeSetupError(`'${account}' is the invoking user; nothing would be elevated`);
      const listing = `ls -d ${CLAUDE_STATE.map((name) => `"$HOME/${name}"`).join(' ')} 2>/dev/null || true`;
      const state = (await must(account, listing)).trim();
      if (state !== '') {
        throw new SmokeSetupError(`${account} already has Claude Code state (${state}); this smoke writes and removes it`);
      }
    }

    // ---- The CLI and the stub ----
    stub = startStubAnthropicApi();
    const api_ = stub;
    for (const account of [accountA, accountB]) {
      // A failed read throws: taken for "no profile", the cleanup would delete the file.
      const hasProfile = (await must(account, 'if [ -e "$HOME/.profile" ]; then echo yes; fi')).trim() === 'yes';
      touched.set(account, hasProfile ? await must(account, 'cat "$HOME/.profile"') : null);
      await must(account, 'cat >> "$HOME/.profile"', buildProfileBlock(stub.baseUrl, STUB_API_KEY, CLI_DIR));
      const version = (await must(account, 'claude --version')).trim();
      check(version.startsWith(`${pinnedVersion} `), `${account}'s claude is the pinned ${pinnedVersion}`, version);
    }

    // ---- The server, in this process ----
    const { createTestContext, shutdownAppContext } = await import('../../packages/server/src/app-context.js');
    shutdown = shutdownAppContext;
    const { api } = await import('../../packages/server/src/routes/api.js');
    const { onApiError } = await import('../../packages/server/src/lib/error-handler.js');
    const { createScratchGitRepo } = await import('../../packages/server/src/__tests__/utils/scratch-git.js');
    const { MultiUserMode } = await import('../../packages/server/src/services/user-mode.js');
    const { getPtyProvider } = await import('../../packages/server/src/lib/pty-provider.js');
    const { serverConfig } = await import('../../packages/server/src/lib/server-config.js');
    const { createDatabaseForTest } = await import('../../packages/server/src/database/connection.js');
    const { SqliteUserRepository } = await import('../../packages/server/src/repositories/sqlite-user-repository.js');
    const { createWorktreeWithSession } = await import('../../packages/server/src/services/worktree-creation-service.js');
    const { readLiveConversation } = await import('../../packages/server/src/services/claude-live-session.js');
    const { WORKER_READY_CAP_MS } = await import('../../packages/server/src/services/session-manager.js');
    const serverSrcDir = path.join(import.meta.dir, '../../packages/server/src');
    // The value is resolved from the server's own directory; the type is the one its routes have.
    const { Hono } = (await import(Bun.resolveSync('hono', serverSrcDir))) as { Hono: new () => typeof api };

    const writes: PtyWrite[] = [];
    let mcpBaseUrl = '';
    const userRepoDb = await createDatabaseForTest();
    const context = await createTestContext({
      userMode: await MultiUserMode.create(
        recordWrites(getPtyProvider(serverConfig.PTY_PROVIDER), writes),
        new SqliteUserRepository(userRepoDb),
      ),
      getMcpBaseUrl: () => mcpBaseUrl,
    });
    ctx = context;
    const userA = await context.userRepository.upsertByOsUid(osUserA.uid, accountA, osUserA.homeDir);
    await context.userRepository.upsertByOsUid(osUserB.uid, accountB, osUserB.homeDir);
    context.userMode.authenticate = () => userA;

    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('appContext', context);
      await next();
    });
    app.onError(onApiError);
    app.route('/api', api);
    appServer = Bun.serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    // No `/mcp` route: no turn of the stub model calls a tool.
    mcpBaseUrl = `http://127.0.0.1:${appServer.port}/mcp`;

    // Gated too: a conversion under way writes into the shared account's home.
    const request = (method: string, url: string, body?: unknown): Promise<{ status: number; body: unknown }> =>
      gate.run(async () => {
        const res: Response = await app.request(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json().catch(() => null) };
      });

    // ---- Three scratch repositories bound to account B as their shared account ----
    const sharedAccount = await request('POST', '/api/shared-accounts', { username: accountB });
    if (sharedAccount.status !== 201) throw new SmokeSetupError(`registering ${accountB} returned ${sharedAccount.status}`);
    const makeRepo = async (name: string): Promise<Repo> => {
      const scratch = await createScratchGitRepo({ parentDir: path.join(scratchRoot, 'repo'), name });
      scratchRepoCleanups.push(() => scratch.cleanup());
      // `mkdtemp` made the top directory 0700; open it to the group only.
      Bun.spawnSync(['chmod', '-R', 'g+rwX', scratch.dir]);
      safeDirPaths.add(scratch.dir);
      const registered = await request('POST', '/api/repositories', { path: scratch.dir });
      const repo = (registered.body as { repository?: { id: string; path: string } }).repository;
      if (registered.status !== 201 || !repo) {
        throw new SmokeSetupError(`registering ${name} returned ${registered.status}: ${JSON.stringify(registered.body)}`);
      }
      safeDirPaths.add(repo.path);
      const bound = await request('PATCH', `/api/repositories/${repo.id}`, { sharedAccountUsername: accountB });
      if (bound.status !== 200) throw new SmokeSetupError(`binding ${accountB} to ${name} returned ${bound.status}`);
      await context.worktreeService.bootstrapSafeDirectoryForUser(accountB, repo.path);
      return { id: repo.id, path: repo.path, trustPaths: [...new Set([scratch.dir, repo.path, realpathSync(repo.path)])] };
    };
    const trustedRepo = await makeRepo('trusted-');
    const yesRepo = await makeRepo('untrusted-yes-');
    const noRepo = await makeRepo('untrusted-no-');

    const makeWorktree = async (repo: Repo, branch: string): Promise<{ branch: string; path: string }> => {
      const result = await createWorktreeWithSession(
        {
          repoPath: repo.path,
          repoId: repo.id,
          branch,
          baseBranch: 'main',
          useRemote: false,
          autoStartSession: false,
          context: { createdBy: userA.id },
          requestUsername: accountA,
        },
        context.sessionManager,
        context.worktreeService,
      );
      if (!result.success || !result.worktree) throw new SmokeSetupError(`creating worktree ${branch} failed: ${result.error}`);
      safeDirPaths.add(result.worktree.path);
      return { branch: result.worktree.branch, path: result.worktree.path };
    };
    const trustedTree = await makeWorktree(trustedRepo, 'smoke-hold-trusted');
    const yesTree = await makeWorktree(yesRepo, 'smoke-hold-yes');
    const noTree = await makeWorktree(noRepo, 'smoke-hold-no');

    // A trusts everything; B trusts the positive control's main repository only.
    const trustedByA = [trustedRepo, yesRepo, noRepo].flatMap((repo) => repo.trustPaths);
    for (const [account, folders] of [[accountA, trustedByA], [accountB, trustedRepo.trustPaths]] as const) {
      await must(account, 'umask 077; mkdir -p "$HOME/.claude" && cat > "$HOME/.claude.json"', buildClaudeConfig(STUB_API_KEY, folders));
    }
    const trustedByB = async (): Promise<string[]> => {
      const config = JSON.parse(await must(accountB, 'cat "$HOME/.claude.json"')) as {
        projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
      };
      return Object.entries(config.projects ?? {})
        .filter(([, project]) => project.hasTrustDialogAccepted)
        .map(([key]) => key);
    };

    /** A personal session of A with one turn taken, so that there is a conversation to carry over. */
    const openSession = async (repo: Repo, tree: { branch: string; path: string }, marker: string) => {
      const session = await gate.run(async () => {
        const created = await context.sessionManager.createSession(
          { type: 'worktree', repositoryId: repo.id, worktreeId: tree.branch, locationPath: tree.path, agentId: 'claude-code-builtin' },
          { createdBy: userA.id },
        );
        sessionIds.add(created.id);
        return created;
      });
      const workerId = session.workers.find((w) => w.type === 'agent')?.id;
      if (!workerId) throw new SmokeSetupError('the session has no agent worker');

      const worker = () => {
        const found = context.sessionManager.getWorker(session.id, workerId);
        return found?.type === 'agent' ? found : undefined;
      };
      const pid = (): number => {
        const found = worker()?.pty?.pid;
        if (found === undefined) throw new SmokeSetupError('the worker has no PTY');
        return found;
      };
      /** True once the worker's PTY has ended. */
      const ended = (): boolean => worker()?.pty === null;
      /** The current process's output only. */
      const output = (): string => worker()?.outputBuffer ?? '';
      const screen = (): string => squash(output()).slice(-600);
      const press = async (...keys: string[]) => {
        for (const key of keys) {
          context.sessionManager.writeWorkerInput(session.id, workerId, key);
          await delay(500);
        }
      };
      const type = async (text: string) => {
        context.sessionManager.writeWorkerInput(session.id, workerId, text);
        await delay(1000);
        context.sessionManager.writeWorkerInput(session.id, workerId, ENTER);
      };
      const isLive = async (username: string): Promise<boolean> => {
        const ptyPid = worker()?.pty?.pid;
        if (ptyPid === undefined) return false;
        const configDir = path.join((username === accountA ? osUserA : osUserB).homeDir, '.claude');
        const live = await readLiveConversation({ username, ptyPid, cwd: tree.path, configDir, timeoutMs: 20_000 });
        return live.kind === 'live';
      };
      const rows = () =>
        context.db
          .selectFrom('deferred_worker_notifications')
          .selectAll()
          .where('session_id', '=', session.id)
          .where('worker_id', '=', workerId)
          .execute();
      const holdTodos = async () =>
        (await context.todoRepository.list({ sessionId: session.id })).filter((todo) => todo.title === HOLD_TODO_TITLE);
      /** Every write to any PTY this worker has had, from `from` on in the record. */
      const pids = new Set<number>();
      const written = (from: number): string =>
        writes
          .slice(from)
          .filter((w) => pids.has(w.pid))
          .map((w) => w.data)
          .join('');

      if (!(await waitFor(async () => ((await isLive(accountA)) ? true : undefined), 90_000))) {
        throw new SmokeSetupError(`no running CLI seen as ${accountA}. Screen: ${screen()}`);
      }
      await delay(6000);
      const before = api_.requests.length;
      await type(marker);
      const sent = await waitFor(
        () => (findTurnRequest(api_.requests.slice(before), [marker], []).found ? true : undefined),
        90_000,
      );
      if (!sent) throw new SmokeSetupError(`the CLI never sent '${marker}'. Screen: ${screen()}`);
      await delay(6000);

      /** Convert, and wait for the resume command to be typed into B's shell. */
      const convert = async () => {
        const writesFrom = writes.length;
        const requestsFrom = api_.requests.length;
        const converted = await request('POST', `/api/sessions/${session.id}/convert-to-shared`);
        const body = converted.body as { outcome?: string; error?: string } | null;
        check(converted.status === 200 && body?.outcome === 'converted', `${marker}: the conversion reports converted`, {
          status: converted.status,
          outcome: body?.outcome,
          error: body?.error,
        });
        const resume = await resumeCommand(writesFrom);
        return { writesFrom, requestsFrom, ...resume };
      };
      /** The write that types `claude --resume` into the current PTY. */
      const resumeCommand = async (writesFrom: number) => {
        const found = await waitFor(() => {
          const ptyPid = worker()?.pty?.pid;
          if (ptyPid === undefined) return undefined;
          const index = writes.findIndex((w, i) => i >= writesFrom && w.pid === ptyPid && w.data.includes('--resume'));
          return index < 0 ? undefined : { ptyPid, commandIndex: index, resumedAt: writes[index].at };
        }, 90_000);
        if (!found) throw new SmokeSetupError(`no resume command was typed. Screen: ${screen()}`);
        pids.add(found.ptyPid);
        return found;
      };
      const waitForDialog = async (label: string) => {
        const shown = await waitFor(() => (atTrustDialog(output()) ? true : undefined), 90_000);
        check(shown === true, `${label}: the folder-trust dialog is shown to ${accountB}`, shown ? undefined : screen());
        observe(`${label} reading anchored on the echoed command`, startupScreen(output()));
        await delay(INPUT_SETTLE_MS);
      };
      const close = async () => {
        await gate.run(async () => {
          await context.sessionManager.deleteSession(session.id);
          sessionIds.delete(session.id);
        });
      };

      return {
        session, workerId, pid, ended, output, screen, press, type, isLive, rows, holdTodos, written,
        convert, resumeCommand, waitForDialog, close,
      };
    };
    type Opened = Awaited<ReturnType<typeof openSession>>;

    const digestRequest = (since: number, marker: string): boolean =>
      findTurnRequest(api_.requests.slice(since), [DIGEST_TAG, COMPLETION_ENTRY, marker], []).found;

    /**
     * The delivery, exactly once: one copy written to the session's PTYs since
     * `writesFrom`, and one copy in the history a later turn sends.
     */
    const checkDeliveredOnce = async (
      label: string,
      opened: Opened,
      since: { writesFrom: number; requestsFrom: number },
      marker: string,
      timeoutMs: number,
    ): Promise<void> => {
      const arrived = await waitFor(() => (digestRequest(since.requestsFrom, marker) ? true : undefined), timeoutMs);
      check(arrived === true, `${label}: the completion message reaches the model`, arrived ? undefined : opened.screen());
      // Past a second delivery, had one been made.
      await delay(10_000);
      const copies = occurrences(opened.written(since.writesFrom), DIGEST_TAG);
      check(copies === 1, `${label}: it was written to the terminal exactly once`, copies);
      const followUp = marker.replace('TURN', 'AFTER');
      const before = api_.requests.length;
      await opened.type(followUp);
      const body = await waitFor(
        () => api_.requests.slice(before).find((r) => r.path.endsWith('/v1/messages') && r.body.includes(followUp) && r.body.includes(marker))?.body,
        90_000,
      );
      const inHistory = body === undefined ? undefined : occurrences(body, DIGEST_TAG);
      check(inHistory === 1, `${label}: the conversation holds it exactly once`, inHistory);
    };

    const checkHoldResolved = async (label: string, opened: Opened): Promise<void> => {
      const todos = await waitFor(async () => {
        const found = await opened.holdTodos();
        return found.length > 0 && found.every((todo) => todo.status === 'done') ? found : undefined;
      }, 30_000);
      check(todos !== undefined, `${label}: the hold todo is resolved as done`, (await opened.holdTodos()).map((t) => t.status));
      const left = await opened.rows();
      check(left.length === 0, `${label}: the stored row is deleted after delivery`, left.length);
    };

    /** Wait for the hold, then past the point where an ungated message would have been typed. */
    const waitPastDelivery = async (opened: Opened, resumedAt: number, commandIndex: number): Promise<void> => {
      await waitFor(async () => {
        const open = (await opened.holdTodos()).some((todo) => todo.status === 'open');
        return open || opened.written(commandIndex + 1).includes(DIGEST_TAG) ? true : undefined;
      }, resumedAt + WORKER_READY_CAP_MS + 60_000 - Date.now());
      await delay(Math.max(5000, resumedAt + WORKER_READY_CAP_MS + PAST_CAP_MARGIN_MS - Date.now()));
    };

    /** What holds while the message is held, whatever the terminal shows. */
    const checkHeld = async (label: string, opened: Opened, requestsFrom: number): Promise<void> => {
      check(
        !findTurnRequest(api_.requests.slice(requestsFrom), [DIGEST_TAG], []).found,
        `${label}: no model request carries the completion message`,
      );
      const rows = await opened.rows();
      check(
        rows.length === 1 && rows[0].params_json.includes('session-conversion'),
        `${label}: the completion message's deferred row still exists`,
        rows.map((row) => row.kind),
      );
      const todos = await opened.holdTodos();
      const open = todos.filter((todo) => todo.status === 'open');
      check(
        open.length === 1 && open[0].kind === 'action' && open[0].scope === 'session' && open[0].assigneeUserId === null,
        `${label}: one open, unassigned session action todo "${HOLD_TODO_TITLE}" exists`,
        todos.map((t) => ({ status: t.status, kind: t.kind, scope: t.scope })),
      );
    };

    // =======================================================================
    console.log('==> (0) positive control: a repository the shared account trusts');
    try {
      const opened = await openSession(trustedRepo, trustedTree, 'TURN-TRUSTED');
      const converted = await opened.convert();
      const arrived = await waitFor(
        () => (digestRequest(converted.requestsFrom, 'TURN-TRUSTED') ? true : undefined),
        150_000,
      );
      check(arrived === true, '(0) the completion message reaches the model', arrived ? undefined : opened.screen());
      // The control for the process lookup the other arms use.
      check(cliProcesses(opened.pid()).length === 1, '(0) control: the running CLI is found below its PTY');
      await delay(5000);
      const todos = await opened.holdTodos();
      check(todos.length === 0, '(0) no hold todo was made', todos.map((t) => t.status));
      const rows = await opened.rows();
      check(rows.length === 0, '(0) no stored row is left', rows.length);
      await opened.close();
    } catch (err) {
      check(false, '(0) ran to its end', errorText(err));
    }

    // =======================================================================
    console.log('==> (1) untrusted: the dialog is left unanswered past the readiness cap');
    try {
      const before = await trustedByB();
      check(
        !yesRepo.trustPaths.some((p) => before.includes(p)),
        `(1) control: ${accountB} has not trusted the repository`,
        before,
      );
      const opened = await openSession(yesRepo, yesTree, 'TURN-YES');
      const converted = await opened.convert();
      await opened.waitForDialog('(1)');
      const cli = cliProcesses(converted.ptyPid);
      check(cli.length === 1, '(1) control: the CLI is running at the dialog', cli);
      await waitPastDelivery(opened, converted.resumedAt, converted.commandIndex);
      observe('(1) ms from the resume command to the reading', Date.now() - converted.resumedAt);
      const typed = opened.written(converted.commandIndex + 1);
      check(typed === '', '(1) nothing was typed into the terminal after the resume command', typed.slice(0, 200));
      const still = cliProcesses(converted.ptyPid);
      check(
        still.length === 1 && still[0] === cli[0] && atTrustDialog(opened.output()),
        '(1) the same CLI is still running, at the dialog',
        { before: cli, now: still, screen: opened.screen().slice(-200) },
      );
      await checkHeld('(1)', opened, converted.requestsFrom);

      // ---- (2) ----
      console.log('==> (2) the dialog is answered "yes" in the terminal');
      const answeredFrom = writes.length;
      await opened.press(DOWN, ENTER);
      await checkDeliveredOnce(
        '(2)',
        opened,
        { writesFrom: answeredFrom, requestsFrom: converted.requestsFrom },
        'TURN-YES',
        90_000,
      );
      check(await opened.isLive(accountB), `(2) the CLI is running as ${accountB}`);
      await checkHoldResolved('(2)', opened);
      const after = await trustedByB();
      check(yesRepo.trustPaths.some((p) => after.includes(p)), '(2) the CLI itself recorded the answer', after);
      await opened.close();
    } catch (err) {
      check(false, '(1)/(2) ran to their end', errorText(err));
    }

    // =======================================================================
    console.log('==> (3) untrusted: the dialog is answered "no", then the worker is activated again');
    try {
      const before = await trustedByB();
      check(!noRepo.trustPaths.some((p) => before.includes(p)), `(3) control: ${accountB} has not trusted the repository`, before);
      const opened = await openSession(noRepo, noTree, 'TURN-NO');
      const converted = await opened.convert();
      await opened.waitForDialog('(3)');
      check(cliProcesses(converted.ptyPid).length === 1, '(3) control: the CLI is running at the dialog');
      check(!opened.ended(), '(3) control: the terminal has not ended at the dialog');
      // The hold has looked at the CLI and told the user before the answer is given.
      const told = await waitFor(
        async () => ((await opened.holdTodos()).some((todo) => todo.status === 'open') ? true : undefined),
        converted.resumedAt + WORKER_READY_CAP_MS + 60_000 - Date.now(),
      );
      check(told === true, '(3) the hold todo exists while the dialog is open');
      // "No, exit" is preselected.
      await opened.press(ENTER);
      const exited = await waitFor(() => (cliProcesses(converted.ptyPid).length === 0 ? true : undefined), 30_000);
      check(exited === true, '(3) answering "no" ends the CLI');
      const terminalEnded = await waitFor(() => (opened.ended() ? true : undefined), 30_000);
      check(terminalEnded === true, '(3) the terminal ends with the CLI: no shell is left', opened.screen().slice(-200));
      await waitPastDelivery(opened, converted.resumedAt, converted.commandIndex);
      const typed = opened.written(converted.commandIndex + 1);
      check(typed === ENTER, '(3) nothing but the answer was written to any PTY after the resume command', typed.slice(0, 200));
      const shown = squash(opened.output());
      check(
        !shown.includes(DIGEST_TAG) && !shown.includes(COMPLETION_ENTRY),
        "(3) and the completion message appears nowhere in the worker's output",
        opened.screen().slice(-200),
      );
      await checkHeld('(3)', opened, converted.requestsFrom);

      const restartedFrom = writes.length;
      const restarted = await request('POST', `/api/sessions/${opened.session.id}/workers/${opened.workerId}/restart`, {
        continueConversation: true,
      });
      check(restarted.status === 200, '(3) the worker restarts through the route', restarted);
      const resumed = await opened.resumeCommand(restartedFrom);
      await opened.waitForDialog('(3) after the restart');
      await opened.press(DOWN, ENTER);
      // Delivered once over the whole arm: counted from the first resume, not from the restart.
      await checkDeliveredOnce(
        '(3)',
        opened,
        { writesFrom: converted.commandIndex + 1, requestsFrom: converted.requestsFrom },
        'TURN-NO',
        WORKER_READY_CAP_MS + 60_000,
      );
      observe('(3) ms from the restart command to the last reading', Date.now() - resumed.resumedAt);
      await checkHoldResolved('(3)', opened);
      await opened.close();
    } catch (err) {
      check(false, '(3) ran to its end', errorText(err));
    }
  } catch (err) {
    console.log(`  FAIL  the smoke could not finish: ${errorText(err)}`);
    console.error(err);
    const interrupted = gate.isClosed();
    await cleanup();
    if (interrupted) return interruptedStatus ?? 130;
    return err instanceof SmokeSetupError && failures.length === 0 && removals.failed.length === 0 ? 2 : 1;
  }

  await cleanup();
  failures.push(...removals.failed.map((failure) => `cleanup of ${failure}`));
  console.log(
    failures.length === 0
      ? 'PASSED: the completion message is held until the trust dialog is answered'
      : `FAILED: ${failures.length} assertion(s): ${failures.join('; ')}`,
  );
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(2);
    },
  );
}
