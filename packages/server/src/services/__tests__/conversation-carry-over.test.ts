/**
 * The carry-over between two accounts' Claude homes: real shell, real `tar`,
 * real files (see `claude-home-fixtures.ts`). The embedded probe runs the real
 * embedded-agent entry, so the real SDK reads the copied transcript.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { $ } from 'bun';
import * as path from 'node:path';
import {
  ConversationCarryOver,
  ConversationCarryOverError,
  type CarryOverWorker,
  type ConversationCarryOverDeps,
} from '../conversation-carry-over.js';
import { CLAUDE_HOME_ASSIGNMENT } from '../claude-conversation-tip.js';
import { FRESH_START_SDK_SESSION_ID } from '../startup-intent.js';
import {
  createClaudeHomes,
  derivedFromLine,
  transcriptLine,
  transcriptPathOf,
  PROJECT_DIR,
  type ClaudeHomes,
} from '../../__tests__/utils/claude-home-fixtures.js';
import { assertRealFs } from '../../__tests__/utils/memfs-detection.js';

const FROM = 'alice';
const TO = 'shared';
const ID = '11111111-1111-4111-8111-111111111111';
const NEXT_ID = '22222222-2222-4222-8222-222222222222';
const EMBEDDED_ENTRY = path.resolve(import.meta.dir, '../../../../embedded-agent/src/main.ts');
const SNAPSHOT = 'shell-snapshots/snapshot-bash-1-abc.sh';

describe('ConversationCarryOver', () => {
  let homes: ClaudeHomes;

  beforeEach(async () => {
    await assertRealFs('conversation-carry-over');
    homes = createClaudeHomes();
  });

  afterEach(async () => {
    await homes.cleanup();
  });

  function carryOver(overrides: Partial<ConversationCarryOverDeps> = {}): ConversationCarryOver {
    return new ConversationCarryOver({
      getContinueTemplate: () => 'claude {{conversationId:+--resume}}',
      getEmbeddedEngine: () => 'claude-sdk',
      getEmbeddedProbeCommand: () => ({ bunPath: process.execPath, entryPath: EMBEDDED_ENTRY }),
      runAsUserImpl: homes.runAsUserImpl,
      spawnAsUserImpl: homes.spawnAsUserImpl,
      ...overrides,
    });
  }

  function agent(overrides: Partial<CarryOverWorker> = {}): CarryOverWorker {
    return { id: 'w1', type: 'agent', sdkSessionId: ID, agentId: 'claude-code', embeddedAgentId: null, ...overrides };
  }

  function embedded(overrides: Partial<CarryOverWorker> = {}): CarryOverWorker {
    return { id: 'e1', type: 'embedded-agent', sdkSessionId: ID, agentId: null, embeddedAgentId: 'def', ...overrides };
  }

  function carry(workers: CarryOverWorker[], service = carryOver()) {
    return service.carry({ workers, fromUsername: FROM, toUsername: TO, cwd: '/wt/feature' });
  }

  /** A conversation with every kind of sidecar, plus things that must stay behind. */
  async function seedConversation(id = ID) {
    await homes.write(
      FROM,
      transcriptPathOf(id),
      [transcriptLine(id, { message: { role: 'user', content: `see ${homes.homeOf(FROM)}/${SNAPSHOT}` } }), transcriptLine(id)].join('\n') + '\n',
    );
    await homes.write(FROM, `projects/${PROJECT_DIR}/${id}/subagents/agent-1.jsonl`, '{}\n');
    await homes.write(FROM, `file-history/${id}/abc@v1`, 'old content');
    await homes.write(FROM, `tasks/${id}/1.json`, '{}');
    await homes.write(FROM, `todos/${id}-agent-${id}.json`, '[]');
    await homes.write(FROM, SNAPSHOT, 'alias x=y', '644');
    await homes.write(FROM, 'shell-snapshots/snapshot-bash-2-unreferenced.sh', 'secret');
    await homes.write(FROM, `projects/${PROJECT_DIR}/other-session.jsonl`, transcriptLine('other-session'));
    await homes.write(FROM, `projects/${PROJECT_DIR}/memory/MEMORY.md`, 'notes');
    await homes.write(FROM, 'history.jsonl', '{}');
  }

  function conversationFiles(id = ID): string[] {
    return [
      `file-history/${id}/abc@v1`,
      `projects/${PROJECT_DIR}/${id}.jsonl`,
      `projects/${PROJECT_DIR}/${id}/subagents/agent-1.jsonl`,
      SNAPSHOT,
      `tasks/${id}/1.json`,
      `todos/${id}-agent-${id}.json`,
    ].sort();
  }

  /** The shared account's own things in the same project directory. */
  async function seedSharedBystanders() {
    await homes.write(TO, `projects/${PROJECT_DIR}/shared-own.jsonl`, transcriptLine('shared-own'));
    await homes.write(TO, `projects/${PROJECT_DIR}/memory/MEMORY.md`, 'shared notes');
    return [`projects/${PROJECT_DIR}/memory/MEMORY.md`, `projects/${PROJECT_DIR}/shared-own.jsonl`];
  }

  async function failure(promise: Promise<unknown>): Promise<string> {
    const err = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConversationCarryOverError);
    return (err as Error).message;
  }

  describe('a terminal conversation', () => {
    it('copies the transcript and its sidecars, and nothing else, keeping modes', async () => {
      await seedConversation();

      const carried = await carry([agent()]);

      expect(carried.sdkSessionIds).toEqual(new Map([['w1', ID]]));
      expect(await homes.files(TO)).toEqual(conversationFiles());
      expect(await homes.read(TO, transcriptPathOf(ID))).toBe(await homes.read(FROM, transcriptPathOf(ID)));
      expect(await homes.mode(TO, transcriptPathOf(ID))).toBe('600');
      expect(await homes.mode(TO, SNAPSHOT)).toBe('644');
      expect(await homes.mode(TO, `projects/${PROJECT_DIR}`)).toBe('700');
      expect(await homes.mode(TO, `file-history/${ID}`)).toBe('700');
    });

    it('copies the conversation a /clear moved to, and reports its id', async () => {
      await seedConversation(NEXT_ID);
      await homes.write(FROM, transcriptPathOf(ID), transcriptLine(ID) + '\n');
      await homes.write(
        FROM,
        transcriptPathOf(NEXT_ID),
        [derivedFromLine(NEXT_ID, ID, 'clear'), transcriptLine(NEXT_ID, { note: SNAPSHOT })].join('\n') + '\n',
      );

      const carried = await carry([agent()]);

      expect(carried.sdkSessionIds.get('w1')).toBe(NEXT_ID);
      expect(await homes.files(TO)).toEqual(conversationFiles(NEXT_ID));
    });

    it('remove() takes away what was copied and nothing the shared account already had', async () => {
      await seedConversation();
      const bystanders = await seedSharedBystanders();
      await homes.write(TO, SNAPSHOT, 'the shared account had this one');

      const carried = await carry([agent()]);
      await carried.remove();

      expect(await homes.files(TO)).toEqual([...bystanders, SNAPSHOT].sort());
      // The previous owner's side is never touched.
      expect(await homes.files(FROM)).toContain(transcriptPathOf(ID));
    });

    it('marks a fresh start when the transcript is absent and nothing was cleared into it', async () => {
      const carried = await carry([agent()]);
      expect(carried.sdkSessionIds.get('w1')).toBe(FRESH_START_SDK_SESSION_ID);
      expect(await homes.files(TO)).toEqual([]);
    });

    it('leaves a worker already marked for a fresh start alone', async () => {
      const carried = await carry([agent({ sdkSessionId: FRESH_START_SDK_SESSION_ID, agentId: 'whatever' })]);
      expect(carried.sdkSessionIds.get('w1')).toBe(FRESH_START_SDK_SESSION_ID);
    });

    it('refuses a worker with no recorded conversation id', async () => {
      expect(await failure(carry([agent({ sdkSessionId: null })]))).toContain('no recorded conversation id');
    });

    it('refuses an agent whose continue command does not take the conversation id', async () => {
      await seedConversation();
      for (const template of ['claude -c', undefined]) {
        const service = carryOver({ getContinueTemplate: () => template });
        expect(await failure(carry([agent()], service))).toContain('does not take a conversation id');
      }
      expect(await homes.files(TO)).toEqual([]);
    });

    it('fails and leaves nothing behind when the copy fails', async () => {
      await seedConversation();
      // A file where a directory has to be: the extraction cannot complete.
      await homes.write(TO, 'file-history', 'in the way');

      expect(await failure(carry([agent()]))).toContain('could not be copied');

      expect(await homes.files(TO)).toEqual(['file-history']);
    });

    it('fails and leaves nothing behind when the copy does not finish in time', async () => {
      await seedConversation();
      const service = carryOver({
        timeouts: { copyMs: 200 },
        spawnAsUserImpl: (opts) =>
          homes.spawnAsUserImpl(opts.command.includes('-xpf') ? { ...opts, command: 'exec sleep 30' } : opts),
      });

      expect(await failure(carry([agent()], service))).toContain('timed out');

      expect(await homes.files(TO)).toEqual([]);
    });

    it('fails and removes the copy when the copied transcript does not verify', async () => {
      await seedConversation();
      const bystanders = await seedSharedBystanders();
      // A transcript cut off mid-line: the copy succeeds, the verification must not.
      await homes.write(FROM, transcriptPathOf(ID), `${transcriptLine(ID)}\n{"type":"user","sess`);

      expect(await failure(carry([agent()]))).toContain('last line is not a complete entry');

      expect(await homes.files(TO)).toEqual(bystanders);
    });

    it('removes the first conversation when a later worker fails', async () => {
      await seedConversation();

      await failure(carry([agent(), agent({ id: 'w2', sdkSessionId: null })]));

      expect(await homes.files(TO)).toEqual([]);
    });
  });

  describe('probeTerminalSession', () => {
    const conversation = { projectDirName: PROJECT_DIR, sessionId: ID };
    const probe = () => carryOver().probeTerminalSession(TO, conversation);

    it('finds a readable transcript whose last naming line carries the expected id', async () => {
      await homes.write(TO, transcriptPathOf(ID), `${transcriptLine(ID)}\n{"type":"file-history-snapshot"}\n\n`);
      expect(await probe()).toEqual({ probe: 'found' });
    });

    it('reports a missing file as not-found', async () => {
      expect((await probe()).probe).toBe('not-found');
    });

    it('reports another conversation under the expected name as an error', async () => {
      await homes.write(TO, transcriptPathOf(ID), transcriptLine(NEXT_ID) + '\n');
      expect(await probe()).toEqual({ probe: 'error', detail: 'it does not belong to the expected conversation' });
    });

    it('reports an unreadable file as an error', async () => {
      await homes.write(TO, transcriptPathOf(ID), transcriptLine(ID) + '\n', '000');
      expect((await probe()).probe).toBe('error');
    });
  });

  describe('an embedded conversation', () => {
    it('is left as it is for the openai-api engine, which is rebuilt from the server transcript', async () => {
      const carried = await carry([embedded()], carryOver({ getEmbeddedEngine: () => 'openai-api' }));
      expect(carried.sdkSessionIds.get('e1')).toBe(ID);
      expect(await homes.files(TO)).toEqual([]);
    });

    it('has no conversation when a claude-sdk worker was never spoken to', async () => {
      const carried = await carry([embedded({ sdkSessionId: null })]);
      expect(carried.sdkSessionIds.get('e1')).toBeNull();
    });

    it('is copied and found by the SDK itself, run as the shared account', async () => {
      // Written by the SDK's older CLI: no version gate applies to an embedded worker.
      await homes.write(FROM, transcriptPathOf(ID), transcriptLine(ID, { version: '2.1.238' }) + '\n');

      const carried = await carry([embedded()]);

      expect(carried.sdkSessionIds.get('e1')).toBe(ID);
      expect(await homes.files(TO)).toEqual([transcriptPathOf(ID)]);
    }, 30_000);

    it('fails and removes the copy when the SDK does not find the copied session', async () => {
      await seedConversation();
      const service = carryOver({
        // The probe looks in a home the files were not copied to.
        runAsUserImpl: (opts) =>
          homes.runAsUserImpl(opts.command.includes('--probe-session') ? { ...opts, username: 'nobody-home' } : opts),
      });

      expect(await failure(carry([embedded()], service))).toContain('does not find the copied conversation');

      expect(await homes.files(TO)).toEqual([]);
    }, 30_000);

    it('fails and removes the copy when the probe cannot be run', async () => {
      await seedConversation();
      const service = carryOver({
        getEmbeddedProbeCommand: () => ({ bunPath: process.execPath, entryPath: '/nonexistent/entry.js' }),
      });

      expect(await failure(carry([embedded()], service))).toContain('could not be run');

      expect(await homes.files(TO)).toEqual([]);
    });

    it('fails when the stored session has no transcript', async () => {
      expect(await failure(carry([embedded()]))).toContain('was not found');
    });

    it('refuses a worker whose definition is gone', async () => {
      const service = carryOver({ getEmbeddedEngine: () => undefined });
      expect(await failure(carry([embedded()], service))).toContain('no longer exists');
    });
  });

  // Each step runs while the session's lifecycle lock is held: a hang must end as a failed step.
  describe('time bounds', () => {
    const BOUND = 300;
    const timeouts = { scriptMs: BOUND, copyMs: BOUND, probeMs: BOUND };

    /** The real helper, with the command containing `marker` replaced by one that never finishes. */
    function hangingRun(marker: string, seen: string[] = []): typeof homes.runAsUserImpl {
      return (opts) => {
        const hang = opts.command.includes(marker);
        if (hang) seen.push(opts.command);
        return homes.runAsUserImpl(hang ? { ...opts, command: 'sleep 30' } : opts);
      };
    }

    const scriptSteps = [
      ['locating the transcript', `-name '${ID}.jsonl'`, 'could not be looked up (timed out)'],
      ['walking the /clear chain', 'derived-from', 'neighbouring transcripts could not be read (timed out)'],
      ['reading the CLI version', '"version":"', 'version could not be read (timed out)'],
      ['listing the conversation files', 'AC_ITEM:', 'could not be listed (timed out)'],
      ["checking the shared account's files", 'AC_EXISTS:', 'could not be read (timed out)'],
      ['verifying the terminal conversation', 'AC_LAST:', 'could not be verified (it could not be read: timed out)'],
    ] as const;

    for (const [step, marker, reason] of scriptSteps) {
      it(`fails, leaving nothing, when ${step} hangs`, async () => {
        await seedConversation();
        const seen: string[] = [];
        const service = carryOver({ timeouts, runAsUserImpl: hangingRun(marker, seen) });

        expect(await failure(carry([agent()], service))).toContain(reason);

        expect(seen.length).toBeGreaterThan(0);
        expect(await homes.files(TO)).toEqual([]);
      }, 10_000);
    }

    it('fails, leaving nothing, when the embedded probe process hangs', async () => {
      await seedConversation();
      const service = carryOver({ timeouts, runAsUserImpl: hangingRun('--probe-session') });

      expect(await failure(carry([embedded()], service))).toContain('could not be run');

      expect(await homes.files(TO)).toEqual([]);
    }, 10_000);

    it('gives up on a cleanup that hangs, and still reports why the carry-over failed', async () => {
      await seedConversation();
      const service = carryOver({ timeouts, runAsUserImpl: hangingRun('rm -rf -- ') });

      expect(await failure(carry([agent(), agent({ id: 'w2', sdkSessionId: null })], service))).toContain(
        'no recorded conversation id',
      );
    }, 10_000);

    async function isRunning(pid: number): Promise<boolean> {
      // A killed process may linger as a zombie until it is reaped.
      const state = (await $`ps -o stat= -p ${pid}`.nothrow().text()).trim();
      return state !== '' && !state.startsWith('Z');
    }

    for (const [side, marker] of [
      ['archiving', '-cf - --'],
      ['extracting', '-xpf -'],
    ] as const) {
      it(`fails and leaves no process behind when the ${side} side of a copy hangs`, async () => {
        await seedConversation();
        const pidFile = path.join(homes.root, 'hung.pid');
        const service = carryOver({
          timeouts,
          spawnAsUserImpl: (opts) =>
            homes.spawnAsUserImpl(
              // A child of the shell, as `tar` is: killing the shell alone would leave it running.
              opts.command.includes(marker) ? { ...opts, command: `sleep 30 & echo $! > '${pidFile}'; wait` } : opts,
            ),
        });

        expect(await failure(carry([agent()], service))).toContain('could not be copied to the shared account (timed out)');

        expect(await isRunning(Number((await Bun.file(pidFile).text()).trim()))).toBe(false);
        expect(await homes.files(TO)).toEqual([]);
      }, 10_000);
    }

    it('kills an elevated copy process group as the account it runs as', async () => {
      await seedConversation();
      const kills: Array<{ username: string | null | undefined; command: string }> = [];
      const leaders: number[] = [];
      const service = carryOver({
        timeouts,
        spawnAsUserImpl: (opts) => {
          const hang = opts.command.includes('-xpf -');
          const child = homes.spawnAsUserImpl(hang ? { ...opts, command: 'sleep 30 & wait' } : opts);
          if (hang) leaders.push(child.subprocess.pid);
          // What an elevated spawn reports: the group belongs to the other user.
          return { ...child, ownsProcessGroup: false, elevatedGroup: true };
        },
        runAsUserImpl: async (opts) => {
          // Discovery of the group behind the elevation wrapper; here the wrapper leads it itself.
          if (opts.command === 'sh -s') {
            const wrapper = /pgrep -P (\d+)/.exec(String(opts.stdin))![1]!;
            return { exitCode: 0, stdout: `PGID=${wrapper}\n`, stderr: '', timedOut: false, cwdFailed: false };
          }
          if (opts.command.startsWith('kill ')) kills.push({ username: opts.username, command: opts.command });
          return homes.runAsUserImpl(opts);
        },
      });

      expect(await failure(carry([agent()], service))).toContain('timed out');

      expect(kills).toContainEqual({ username: TO, command: `kill -s KILL -- -${leaders[0]}` });
    }, 10_000);
  });

  it('uses CLAUDE_CONFIG_DIR of the account, falling back to ~/.claude', async () => {
    // The fixtures set the variable; this pins the fallback the production login shell relies on.
    const out = await $`env -u CLAUDE_CONFIG_DIR HOME=/home/someone sh -c ${`${CLAUDE_HOME_ASSIGNMENT}; echo "$H"`}`.text();
    expect(out.trim()).toBe('/home/someone/.claude');
  });
});
