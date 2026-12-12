/**
 * The carry-over between two accounts' Claude homes: real shell, real `tar`,
 * real files (see `claude-home-fixtures.ts`). The embedded probe runs the real
 * embedded-agent entry, so the real SDK reads the copied transcript.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { $ } from 'bun';
import { readFileSync } from 'node:fs';
import { appendFile, rm } from 'node:fs/promises';
import * as path from 'node:path';
import {
  ConversationCarryOver,
  ConversationCarryOverError,
  ConversationRefusedError,
  type CarryOverWorker,
  type ClaudeDirectories,
  type ConversationCarryOverDeps,
} from '../conversation-carry-over.js';
import { ConversionNotCompletedError } from '../../lib/errors.js';
import { ConversionManifestStore, type CopySide } from '../conversion-manifest.js';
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
const CREATED = '2026-11-01T00:00:00.000Z';
const TO = 'shared';
const ID = '11111111-1111-4111-8111-111111111111';
const NEXT_ID = '22222222-2222-4222-8222-222222222222';
const EMBEDDED_ENTRY = path.resolve(import.meta.dir, '../../../../embedded-agent/src/main.ts');
const SESSION = 'session-1';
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
      manifest: manifest(),
      readConfigDir: async (_engine, { username }) => ({ ok: true, dir: homes.homeOf(username) }),
      ...overrides,
    });
  }

  function directories(): ClaudeDirectories {
    const dirs = { from: homes.homeOf(FROM), to: homes.homeOf(TO) };
    return { terminal: dirs, 'claude-sdk': dirs };
  }

  function manifest(): ConversionManifestStore {
    return new ConversionManifestStore(path.join(homes.root, 'manifests'));
  }

  function agent(overrides: Partial<CarryOverWorker> = {}): CarryOverWorker {
    return { id: 'w1', type: 'agent', sdkSessionId: ID, agentId: 'claude-code', embeddedAgentId: null, createdAt: CREATED, ...overrides };
  }

  function embedded(overrides: Partial<CarryOverWorker> = {}): CarryOverWorker {
    return { id: 'e1', type: 'embedded-agent', sdkSessionId: ID, agentId: null, embeddedAgentId: 'def', createdAt: CREATED, ...overrides };
  }

  /** As far as a conversion gets before its commit: neither kept nor removed. */
  function carry(
    workers: CarryOverWorker[],
    service = carryOver(),
    sessionId = SESSION,
    stillPersonal = true,
    // By default the window lies after every transcript a test writes.
    resolvedSince = Date.parse('2027-01-01T00:00:00.000Z'),
    resolvedUntil = Date.parse('2027-01-02T00:00:00.000Z'),
  ) {
    return service.carry({
      sessionId,
      workers,
      fromUsername: FROM,
      toUsername: TO,
      cwd: '/wt/feature',
      directories: directories(),
      isOwnedByPreviousOwner: async () => stillPersonal,
      resolvedSince,
      resolvedUntil,
    });
  }

  /** A conversion that stands. */
  async function carryKept(workers: CarryOverWorker[], service = carryOver()) {
    const carried = await carry(workers, service);
    await carried.keep();
    return carried;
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

      const carried = await carryKept([agent()]);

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

      const carried = await carryKept([agent()]);

      expect(carried.sdkSessionIds.get('w1')).toBe(NEXT_ID);
      expect(await homes.files(TO)).toEqual(conversationFiles(NEXT_ID));
    });

    it('remove() takes away what was copied and nothing the shared account already had', async () => {
      await seedConversation();
      const bystanders = await seedSharedBystanders();

      const carried = await carry([agent()]);
      await carried.remove();

      expect(await homes.files(TO)).toEqual(bystanders);
      // The previous owner's side is never touched.
      expect(await homes.files(FROM)).toContain(transcriptPathOf(ID));
    });

    for (const existing of [SNAPSHOT, transcriptPathOf(ID), `tasks/${ID}/own.json`]) {
      it(`fails, never overwriting, when the shared account already has ${existing.split('/')[0]}`, async () => {
        await seedConversation();
        await homes.write(TO, existing, 'the shared account had this one');

        expect(await failure(carry([agent()]))).toContain('is not overwritten');

        expect(await homes.files(TO)).toEqual([existing]);
        expect(await homes.read(TO, existing)).toBe('the shared account had this one');
      });
    }

    it('does not overwrite, or remove, a file that appears after the check', async () => {
      await seedConversation();
      const service = carryOver({
        runAsUserImpl: async (opts) => {
          const result = await homes.runAsUserImpl(opts);
          if (opts.command.includes('AC_EXISTS:')) await homes.write(TO, transcriptPathOf(ID), 'late');
          return result;
        },
      });

      expect(await failure(carry([agent()], service))).toContain('destination exists');

      expect(await homes.files(TO)).toEqual([transcriptPathOf(ID)]);
      expect(await homes.read(TO, transcriptPathOf(ID))).toBe('late');
    });

    it('carries a shell snapshot two conversations refer to once', async () => {
      await seedConversation();
      await seedConversation(NEXT_ID);

      const carried = await carryKept([agent(), agent({ id: 'w2', sdkSessionId: NEXT_ID })]);

      expect(carried.sdkSessionIds).toEqual(new Map([['w1', ID], ['w2', NEXT_ID]]));
      expect((await homes.files(TO)).filter((file) => file === SNAPSHOT)).toHaveLength(1);
    });

    it('carries the id the running CLI recorded, not the stored one', async () => {
      await seedConversation(NEXT_ID);
      await homes.write(FROM, transcriptPathOf(ID), transcriptLine(ID) + '\n');

      const carried = await carryKept([agent({ liveSessionId: NEXT_ID })]);

      expect(carried.sdkSessionIds.get('w1')).toBe(NEXT_ID);
      expect(await homes.files(TO)).toEqual(conversationFiles(NEXT_ID));
    });

    it('refuses when the stored conversation may have moved without a link', async () => {
      await seedConversation();
      await homes.write(FROM, transcriptPathOf(NEXT_ID), transcriptLine(NEXT_ID, { timestamp: '2026-12-05T00:00:00.000Z' }) + '\n');

      expect(await failure(carry([agent()]))).toContain('cannot be identified');

      expect(await homes.files(TO)).toEqual([]);
    });
    it('marks a fresh start when the transcript is absent and nothing was cleared into it', async () => {
      const carried = await carryKept([agent()]);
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

  // The archive comes from the previous owner: the receiving side trusts none of it.
  describe('unsafe archive entries', () => {
    async function refused(service = carryOver()) {
      const message = await failure(carry([agent()], service));
      expect(await homes.files(TO)).toEqual([]);
      // The staging directory is gone too.
      expect((await $`ls -A ${homes.homeOf(TO)}`.text()).includes('.ac-carry')).toBe(false);
      return message;
    }

    it('refuses a symlink', async () => {
      await seedConversation();
      await $`ln -s /etc/hostname ${path.join(homes.homeOf(FROM), `file-history/${ID}/link`)}`.quiet();
      expect(await refused()).toContain('a link or a special file');
    });

    it('refuses a hard link', async () => {
      await seedConversation();
      const dir = path.join(homes.homeOf(FROM), `file-history/${ID}`);
      await $`ln ${path.join(dir, 'abc@v1')} ${path.join(dir, 'twin')}`.quiet();
      expect(await refused()).toContain('a link or a special file');
    });

    /** The archiving side sends an archive made by `craft` instead. */
    function sending(craft: string) {
      return carryOver({
        spawnAsUserImpl: (opts) =>
          homes.spawnAsUserImpl(opts.command.includes('-cf - --') ? { ...opts, command: craft } : opts),
      });
    }

    async function craftDir() {
      const dir = path.join(homes.root, 'craft');
      await $`mkdir -p ${path.join(dir, 'sub')}`.quiet();
      await Bun.write(path.join(dir, 'evil'), 'evil');
      return dir;
    }

    it('refuses an absolute path', async () => {
      await seedConversation();
      const dir = await craftDir();
      expect(await refused(sending(`tar -P -cf - '${dir}/evil'`))).toContain('refused entry');
    });

    it('refuses an absolute path that would land on a file of the conversation', async () => {
      await seedConversation();
      // Extraction drops the leading "/", which leaves exactly an expected name.
      const craft = `cd '${homes.homeOf(FROM)}' && tar -P --transform='s,^,/,' -cf - -- '${transcriptPathOf(ID)}'`;
      expect(await refused(sending(craft))).toContain('Removing leading');
    });

    it('refuses a path with ".."', async () => {
      await seedConversation();
      const dir = await craftDir();
      expect(await refused(sending(`cd '${dir}/sub' && tar -P -cf - ../evil`))).toContain("contains '..'");
    });

    it('refuses an entry that is not part of the conversation', async () => {
      await seedConversation();
      const dir = await craftDir();
      expect(await refused(sending(`cd '${dir}' && tar -cf - evil`))).toContain('outside the conversation');
    });
  });

  it('streams a large transcript and keeps bytes that are not UTF-8', async () => {
    await seedConversation();
    const size = 24 * 1024 * 1024;
    const line = transcriptLine(ID, { message: { role: 'user', content: 'x'.repeat(1024 * 1024) } }) + '\n';
    await homes.write(FROM, transcriptPathOf(ID), line.repeat(24));
    const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    const binaryPath = `file-history/${ID}/binary@v1`;
    await Bun.write(path.join(homes.homeOf(FROM), binaryPath), binary);
    const chunks: number[] = [];
    const service = carryOver({
      spawnAsUserImpl: (opts) => {
        const child = homes.spawnAsUserImpl(opts);
        if (!opts.command.includes('-xpf -')) return child;
        const stdin = child.stdin;
        return {
          ...child,
          stdin: {
            write: (data: Uint8Array) => {
              chunks.push(data.byteLength);
              return stdin.write(data);
            },
            flush: () => stdin.flush(),
            end: () => stdin.end(),
          } as typeof stdin,
        };
      },
    });

    await carryKept([agent()], service);

    expect(new Uint8Array(await Bun.file(path.join(homes.homeOf(TO), binaryPath)).arrayBuffer())).toEqual(binary);
    expect(Bun.file(path.join(homes.homeOf(TO), transcriptPathOf(ID))).size).toBeGreaterThan(size);
    // Never held whole: it went through in many pieces.
    expect(Math.max(...chunks)).toBeLessThan(size / 4);
    expect(chunks.length).toBeGreaterThan(4);
  }, 30_000);

  describe('resolveDirectories', () => {
    const resolve = (workers: CarryOverWorker[], overrides: Partial<ConversationCarryOverDeps> = {}) =>
      carryOver(overrides).resolveDirectories({
        sessionId: SESSION,
        workers,
        fromUsername: FROM,
        toUsername: TO,
        cwd: '/wt/feature',
      });
    const reading =
      (dirOf: (username: string) => string): ConversationCarryOverDeps['readConfigDir'] =>
      async (_engine, { username }) => ({ ok: true, dir: dirOf(username) });
    const mkdir = (dir: string) => Bun.$`mkdir -p ${dir}`.quiet();

    async function refused(promise: Promise<unknown>, reason: string) {
      const err = await promise.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect((err as Error).message).toContain(reason);
    }

    beforeEach(async () => {
      await mkdir(homes.homeOf(FROM));
      await mkdir(homes.homeOf(TO));
    });

    it('asks each side on its own, once per engine the workers use', async () => {
      const asked: string[] = [];

      const directories = await resolve([agent(), agent({ id: 'w2' }), embedded()], {
        readConfigDir: async (engine, { sessionId, username, cwd }) => {
          asked.push(`${engine} ${username} ${sessionId} ${cwd}`);
          return { ok: true, dir: homes.homeOf(username) };
        },
      });

      const dirs = { from: homes.homeOf(FROM), to: homes.homeOf(TO) };
      expect(directories).toEqual({ terminal: dirs, 'claude-sdk': dirs });
      expect(asked).toEqual(
        ['terminal', 'claude-sdk'].flatMap((engine) => [FROM, TO].map((user) => `${engine} ${user} ${SESSION} /wt/feature`)),
      );
    });

    it('asks nothing for a session whose workers have nothing under a Claude directory', async () => {
      const readConfigDir = async () => {
        throw new Error('not asked');
      };

      expect(await resolve([embedded({ sdkSessionId: null })], { readConfigDir })).toEqual({});
      expect(await resolve([agent({ sdkSessionId: FRESH_START_SDK_SESSION_ID })], { readConfigDir })).toEqual({});
      expect(await resolve([embedded({ sdkSessionId: FRESH_START_SDK_SESSION_ID })], { readConfigDir })).toEqual({});
      expect(await resolve([embedded()], { readConfigDir, getEmbeddedEngine: () => 'openai-api' })).toEqual({});
    });

    it('refuses a directory that could not be read', async () => {
      await refused(
        resolve([agent()], { readConfigDir: async () => ({ ok: false, reason: 'timed out' }) }),
        `the Claude directory of ${FROM} could not be determined: timed out`,
      );
    });

    it('refuses when reading fails or does not return', async () => {
      await refused(
        resolve([agent()], {
          readConfigDir: async () => {
            throw new Error('no shell');
          },
        }),
        'could not be determined: no shell',
      );
      await refused(
        resolve([agent()], { readConfigDir: () => new Promise(() => {}), timeouts: { scriptMs: 100 } }),
        'could not be determined: timed out',
      );
    });

    it('refuses a relative directory', async () => {
      await refused(resolve([agent()], { readConfigDir: reading(() => '~/claude') }), 'is not an absolute path (~/claude)');
    });

    it('refuses one directory for both accounts, however it is spelled', async () => {
      const link = `${homes.root}/link`;
      await Bun.$`ln -s ${homes.homeOf(FROM)} ${link}`.quiet();

      await refused(
        resolve([agent()], { readConfigDir: reading((user) => (user === FROM ? homes.homeOf(FROM) : link)) }),
        'use the same Claude directory',
      );
    });

    it('refuses a destination that does not exist', async () => {
      await refused(
        resolve([agent()], { readConfigDir: reading((user) => (user === FROM ? homes.homeOf(FROM) : `${homes.root}/none`)) }),
        `the Claude directory of ${TO}, ${homes.root}/none, does not exist`,
      );
    });

    it('refuses a destination that is not owned by the shared account', async () => {
      await refused(
        resolve([agent()], { readConfigDir: reading((user) => (user === FROM ? homes.homeOf(FROM) : '/usr')) }),
        `does not belong to ${TO}`,
      );
    });

    it('takes a source directory that does not exist, which has nothing to lose', async () => {
      const none = `${homes.root}/none`;

      expect(await resolve([agent()], { readConfigDir: reading((user) => (user === FROM ? none : homes.homeOf(TO))) })).toEqual({
        terminal: { from: none, to: homes.homeOf(TO) },
      });
    });
  });

  describe('accounts with different Claude directories', () => {
    it('reads from the one and installs into the other', async () => {
      await seedConversation();
      const from = `${homes.root}/elsewhere of alice`;
      const to = `${homes.root}/elsewhere of shared`;
      await Bun.$`mv ${homes.homeOf(FROM)} ${from} && mkdir -p ${to}`.quiet();

      const carried = await carryOver().carry({
        sessionId: SESSION,
        workers: [agent()],
        fromUsername: FROM,
        toUsername: TO,
        cwd: '/wt/feature',
        directories: { terminal: { from, to } },
        isOwnedByPreviousOwner: async () => true,
        resolvedSince: Date.parse('2027-01-01T00:00:00.000Z'),
        resolvedUntil: Date.parse('2027-01-02T00:00:00.000Z'),
      });
      await carried.keep();

      expect(await Bun.file(path.join(to, transcriptPathOf(ID))).exists()).toBe(true);
      expect((await Bun.$`find ${to} -name '.ac-carry-*'`.text()).trim()).toBe('');
      expect(await homes.files(TO)).toEqual([]);
    });

    it('looks for a live CLI in the source directory of its engine', async () => {
      const asked: string[] = [];
      const service = carryOver({
        runAsUserImpl: async (opts) => {
          asked.push(opts.command);
          return { exitCode: 1, stdout: '', stderr: '', timedOut: false, cwdFailed: false };
        },
      });

      await service.readLiveConversations({
        workers: [{ id: 'w1', ptyPid: 4321 }],
        username: FROM,
        cwd: '/wt/feature',
        directories: { terminal: { from: '/from dir', to: '/to' } },
      });

      expect(asked[0]).toContain("H='/from dir'");
    });
  });

  describe('probeTerminalSession', () => {
    const conversation = { projectDirName: PROJECT_DIR, sessionId: ID };
    const probe = () => carryOver().probeTerminalSession(TO, homes.homeOf(TO), conversation);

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
      // Written by the SDK's older CLI.
      await homes.write(FROM, transcriptPathOf(ID), transcriptLine(ID, { version: '2.1.238' }) + '\n');

      const carried = await carryKept([embedded()]);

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

  // A server that stops between the first copy and the commit runs neither `keep` nor `remove`.
  describe('a symbolic link above a destination', () => {
    const outside = () => path.join(homes.root, 'elsewhere');

    /** Moves the shared account's `relative` out of its home and leaves a link to it. */
    async function linkAway(relative: string) {
      const inside = path.join(homes.homeOf(TO), relative);
      await $`mv ${inside} ${outside()}`.quiet();
      await $`ln -s ${outside()} ${inside}`.quiet();
    }

    const outsideFiles = async () => (await $`cd ${outside()} && find . -type f`.text()).split('\n').filter(Boolean).sort();

    it('refuses to install through it, and installs nothing', async () => {
      await seedConversation();
      await $`mkdir -p ${homes.homeOf(TO)} ${outside()}`.quiet();
      await $`ln -s ${outside()} ${path.join(homes.homeOf(TO), 'file-history')}`.quiet();

      expect(await failure(carry([agent()]))).toContain(
        `${path.join(homes.homeOf(TO), 'file-history')} is a symbolic link`,
      );

      expect((await $`ls -A ${outside()}`.text()).trim()).toBe('');
      expect(await homes.files(TO)).toEqual([]);
      expect(await manifest().read(SESSION)).toEqual([]);
    });

    for (const [what, relative] of [
      ['an ancestor of an installed item', 'file-history'],
      ['a directory inside an installed item', `projects/${PROJECT_DIR}/${ID}/subagents`],
    ] as const) {
      it(`removes nothing through ${what}, and keeps the record`, async () => {
        await seedConversation();
        const carried = await carry([agent()]);
        await linkAway(relative);
        const moved = await outsideFiles();

        await carried.remove();

        expect(await outsideFiles()).toEqual(moved);
        expect(await manifest().read(SESSION)).not.toEqual([]);
      });
    }
  });

  it('quotes the conversation id wherever the listing script names it', async () => {
    await seedConversation();
    const scripts: string[] = [];
    await carry(
      [agent()],
      carryOver({
        runAsUserImpl: (opts) => {
          scripts.push(opts.command);
          return homes.runAsUserImpl(opts);
        },
      }),
    );

    const listing = scripts.find((script) => script.includes('AC_ITEM:'))!;
    expect(listing).toContain(`file-history/'${ID}' tasks/'${ID}' todos/'${ID}'*;`);
  });

  describe('a conversation started after the running CLI was asked', () => {
    const SINCE = Date.parse('2026-12-05T00:00:00.000Z');
    const UNTIL = Date.parse('2026-12-05T00:00:10.000Z');
    const after = '2026-12-05T00:00:01.000Z';
    const carrySince = () => carry([agent({ liveSessionId: ID })], carryOver(), SESSION, true, SINCE, UNTIL);

    /** A new conversation whose first entry is at `timestamp`. */
    async function startedAt(timestamp: number) {
      await seedConversation();
      await homes.write(
        FROM,
        transcriptPathOf(NEXT_ID),
        transcriptLine(NEXT_ID, { timestamp: new Date(timestamp).toISOString() }) + '\n',
      );
    }

    // The window is (read of the running CLI, request to pause].
    for (const [when, at] of [
      ['at the moment of the read', SINCE],
      ['after the pause was requested', UNTIL + 1],
    ] as const) {
      it(`does not refuse for a conversation started ${when}`, async () => {
        await startedAt(at);

        expect((await carrySince()).sdkSessionIds.get('w1')).toBe(ID);
      });
    }

    for (const [when, at] of [
      ['just after the read', SINCE + 1],
      ['at the moment the pause was requested', UNTIL],
    ] as const) {
      it(`refuses for a conversation started ${when}`, async () => {
        await startedAt(at);

        expect(await failure(carrySince())).toContain('changed while the conversion was starting');
      });
    }

    it('resolves a worker without a live record to the stored id when a conversation was started by the shutdown', async () => {
      await startedAt(UNTIL + 1);

      const carried = await carry([agent()], carryOver(), SESSION, true, SINCE, UNTIL);

      expect(carried.sdkSessionIds.get('w1')).toBe(ID);
    });

    it('refuses before anything is copied', async () => {
      await seedConversation();
      await homes.write(FROM, transcriptPathOf(NEXT_ID), transcriptLine(NEXT_ID, { timestamp: after }) + '\n');

      expect(await failure(carrySince())).toContain('changed while the conversion was starting; retry');

      expect(await homes.files(TO)).toEqual([]);
    });

    it('does not refuse for a conversation that existed before and is still being written', async () => {
      await seedConversation();
      await homes.write(
        FROM,
        transcriptPathOf(NEXT_ID),
        [transcriptLine(NEXT_ID), transcriptLine(NEXT_ID, { timestamp: after })].join('\n') + '\n',
      );

      expect((await carrySince()).sdkSessionIds.get('w1')).toBe(ID);
    });

    it('does not refuse for a subprocess child', async () => {
      await seedConversation();
      await homes.write(
        FROM,
        transcriptPathOf(NEXT_ID),
        [derivedFromLine(NEXT_ID, ID, 'subprocess'), transcriptLine(NEXT_ID, { timestamp: after })].join('\n') + '\n',
      );

      expect((await carrySince()).sdkSessionIds.get('w1')).toBe(ID);
    });

    it("does not refuse for another worker's conversation", async () => {
      await seedConversation();
      await homes.write(FROM, transcriptPathOf(NEXT_ID), transcriptLine(NEXT_ID, { timestamp: after }) + '\n');

      const carried = await carry(
        [agent({ liveSessionId: ID }), agent({ id: 'w2', sdkSessionId: NEXT_ID, liveSessionId: NEXT_ID })],
        carryOver(),
        SESSION,
        true,
        SINCE,
        UNTIL,
      );

      expect(carried.sdkSessionIds.get('w2')).toBe(NEXT_ID);
    });

    it('proceeds when there is no new conversation', async () => {
      await seedConversation();

      expect((await carrySince()).sdkSessionIds.get('w1')).toBe(ID);
    });
  });

  describe('the processes of an earlier copy', () => {
    const spawned: Array<ReturnType<typeof Bun.spawn>> = [];

    afterEach(async () => {
      for (const child of spawned.splice(0)) {
        child.kill(9);
        await child.exited;
      }
    });

    async function startTimeOf(pid: number): Promise<string> {
      const stat = await Bun.file(`/proc/${pid}/stat`).text();
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]!;
    }

    async function alive() {
      const child = Bun.spawn(['sleep', '30']);
      spawned.push(child);
      return { pid: child.pid, startTime: await startTimeOf(child.pid) };
    }

    async function gone() {
      const child = Bun.spawn(['sleep', '30']);
      const startTime = await startTimeOf(child.pid);
      child.kill(9);
      await child.exited;
      return { pid: child.pid, startTime };
    }

    type Started = { side: CopySide; pid?: number; startTime?: string };

    /**
     * What a server that stopped leaves: the installed files and, for each
     * process given, a start with no end.
     */
    async function leftover(started: Started[]) {
      await seedConversation();
      await carry([agent()]);
      const destinations = await manifest().read(SESSION);
      const { sessionId, attemptId, account, staging } = destinations[0]!;
      const copy = { sessionId, attemptId, account, staging };
      await manifest().delete(SESSION);
      await manifest().append([
        ...destinations,
        ...started.map((process_) => ({ kind: 'copy-started' as const, ...copy, ...process_ })),
      ]);
    }

    const markerPath = () => manifest().stopMarkerPathOf(SESSION);

    /** The next attempt is refused and changes nothing. */
    async function expectRefused(reason: string) {
      const files = await homes.files(TO);
      const manifestText = await Bun.file(manifest().pathOf(SESSION)).text();

      const err = await carry([agent()]).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect((err as Error).message).toContain(reason);

      expect(await homes.files(TO)).toEqual(files);
      expect(await Bun.file(manifest().pathOf(SESSION)).text()).toBe(manifestText);
    }

    async function expectCleanedAndCarried() {
      expect((await carryKept([agent()])).sdkSessionIds.get('w1')).toBe(ID);
      expect(await homes.files(TO)).toEqual(conversationFiles());
    }

    const STILL_COPYING = 'is still copying. Retry later.';
    const ADMINISTRATOR = 'did not stop cleanly. An administrator must confirm';

    it('are recorded for both sides before any data is passed to the receiving side', async () => {
      await seedConversation();
      let atFirstWrite: unknown;
      const service = carryOver({
        spawnAsUserImpl: (opts) => {
          const child = homes.spawnAsUserImpl(opts);
          if (!opts.command.includes('-xpf -')) return child;
          const { stdin } = child;
          return {
            ...child,
            stdin: {
              write: async (chunk: Uint8Array) => {
                atFirstWrite ??= await manifest().readCopyRecords(SESSION);
                return stdin.write(chunk);
              },
              flush: () => stdin.flush(),
              end: () => stdin.end(),
            } as unknown as typeof stdin,
          };
        },
      });

      await carry([agent()], service);

      const started = { kind: 'copy-started', pid: expect.any(Number), startTime: expect.stringMatching(/^\d+$/) };
      expect(atFirstWrite).toEqual([
        expect.objectContaining({ ...started, side: 'archive' }),
        expect.objectContaining({ ...started, side: 'extract' }),
      ]);
      const after = await manifest().readCopyRecords(SESSION);
      expect(after.filter((record) => record.kind === 'copy-ended').map((record) => record.side)).toEqual(['archive', 'extract']);
    });

    it('that all ended let the next attempt clean and carry', async () => {
      await seedConversation();
      await carry([agent()]);

      await expectCleanedAndCarried();
    });

    it('refuse the next attempt while one is alive', async () => {
      await leftover([{ side: 'extract', ...(await alive()) }]);

      await expectRefused(STILL_COPYING);
    });

    it('refuse while one side is alive though the other is gone', async () => {
      await leftover([
        { side: 'archive', ...(await gone()) },
        { side: 'extract', ...(await alive()) },
      ]);

      await expectRefused(STILL_COPYING);
    });

    it('that are gone let the next attempt clean and carry', async () => {
      await leftover([
        { side: 'archive', ...(await gone()) },
        { side: 'extract', ...(await gone()) },
      ]);

      await expectCleanedAndCarried();
    });

    it('whose id now belongs to a process started at another time count as gone', async () => {
      const { pid } = await alive();
      await leftover([{ side: 'extract', pid, startTime: '1' }]);

      await expectCleanedAndCarried();
    });

    it('marked as not confirmed stopped need an administrator even when gone', async () => {
      await leftover([{ side: 'extract', ...(await gone()) }]);
      await manifest().markStopUnconfirmed(SESSION, [4242]);

      await expectRefused(`remove only ${markerPath()} on the server`);
    });

    it('are cleaned and carried once the administrator has removed the marker file', async () => {
      await leftover([{ side: 'extract', ...(await gone()) }]);
      await manifest().markStopUnconfirmed(SESSION, [4242]);
      await expectRefused(ADMINISTRATOR);

      await rm(markerPath());

      await expectCleanedAndCarried();
    });

    it('marked as not confirmed stopped are refused though the manifest is missing', async () => {
      await seedConversation();
      await manifest().markStopUnconfirmed(SESSION, [4242]);

      const err = await carry([agent()]).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ConversionNotCompletedError);
      expect((err as Error).message).toContain(`remove only ${markerPath()} on the server`);
      expect(await homes.files(TO)).toEqual([]);
      expect(await Bun.file(markerPath()).exists()).toBe(true);
    });

    for (const [missing, record] of [
      ['process id', { startTime: '1' }],
      ['start time', { pid: 999_999 }],
    ] as const) {
      it(`recorded without a ${missing} need an administrator, who removes the marker file`, async () => {
        await leftover([{ side: 'extract', ...record }]);
        const listed = await manifest().read(SESSION);
        const files = await homes.files(TO);

        await expect(carry([agent()])).rejects.toThrow(`remove only ${markerPath()} on the server`);
        expect(await manifest().read(SESSION)).toEqual(listed);
        expect(await homes.files(TO)).toEqual(files);
        expect(await Bun.file(markerPath()).exists()).toBe(true);
        // Until the file is removed, it stays refused.
        await expectRefused(ADMINISTRATOR);

        await rm(markerPath());

        await expectCleanedAndCarried();
      });
    }

    it('count as started though a later line was cut short', async () => {
      await leftover([{ side: 'extract', ...(await alive()) }]);
      await appendFile(manifest().pathOf(SESSION), '{"kind":"copy-ended","sessionId":"sess');

      await expectRefused(STILL_COPYING);
    });
  });

  describe('a removal that cannot list what it staged', () => {
    /** `find` fails in the removal script only. */
    const failingFind: typeof homes.runAsUserImpl = (opts) =>
      homes.runAsUserImpl(
        opts.command.includes('-ef') ? { ...opts, command: `find() { return 1; }\n${opts.command}` } : opts,
      );

    it('keeps the staging directory and the manifest, so that a later attempt removes what was installed', async () => {
      await seedConversation();
      const carried = await carry([agent()], carryOver({ runAsUserImpl: failingFind }));
      const listed = await manifest().read(SESSION);
      const staging = path.join(homes.homeOf(TO), listed[0]!.staging);

      await carried.remove();

      expect(await manifest().read(SESSION)).toEqual(listed);
      expect((await $`find ${staging} -type f`.text()).trim()).not.toBe('');
      expect((await carryKept([agent()])).sdkSessionIds.get('w1')).toBe(ID);
      expect(await homes.files(TO)).toEqual(conversationFiles());
    });
  });

  describe('what an attempt that never finished left', () => {
    const recorded = async (sessionId = SESSION) => (await manifest().read(sessionId)).map((entry) => entry.path).sort();

    it('is cleared by the next attempt, which then succeeds', async () => {
      await seedConversation();
      const bystanders = await seedSharedBystanders();
      await carry([agent()]);
      expect(await recorded()).toEqual(conversationFiles().map((file) => file.replace(/\/(subagents|abc@v1|1\.json).*$/, '')).sort());

      const carried = await carryKept([agent()]);

      expect(carried.sdkSessionIds.get('w1')).toBe(ID);
      expect(await homes.files(TO)).toEqual([...conversationFiles(), ...bystanders].sort());
      expect(await recorded()).toEqual([]);
    });

    it('is cleared when the attempt stopped before anything was placed in one of its destinations', async () => {
      await seedConversation();
      await carry([agent()]);
      await $`rm -f ${path.join(homes.homeOf(TO), transcriptPathOf(ID))} ${path.join(homes.homeOf(TO), SNAPSHOT)}`.quiet();

      await carryKept([agent()]);

      expect(await homes.files(TO)).toEqual(conversationFiles());
    });

    it('never includes a destination that no manifest lists: that one refuses and is left as it is', async () => {
      await seedConversation();
      await carry([agent()]);
      await seedConversation(NEXT_ID);
      await homes.write(TO, transcriptPathOf(NEXT_ID), 'not ours');

      expect(await failure(carry([agent({ sdkSessionId: NEXT_ID })]))).toContain('is not overwritten');

      expect(await homes.read(TO, transcriptPathOf(NEXT_ID))).toBe('not ours');
    });

    it('leaves a listed destination that is not the file the attempt installed', async () => {
      await seedConversation();
      await carry([agent()]);
      const taken = path.join(homes.homeOf(TO), transcriptPathOf(ID));
      await $`rm -f ${taken}`.quiet();
      await homes.write(TO, transcriptPathOf(ID), 'written since');

      expect(await failure(carry([agent()]))).toContain('is not overwritten');

      expect(await homes.files(TO)).toEqual([transcriptPathOf(ID)]);
      expect(await homes.read(TO, transcriptPathOf(ID))).toBe('written since');
    });

    it('leaves a file inside a listed directory that is not the one the attempt installed', async () => {
      await seedConversation();
      await carry([agent()]);
      const sidecar = `projects/${PROJECT_DIR}/${ID}/subagents/agent-1.jsonl`;
      await $`rm -f ${path.join(homes.homeOf(TO), sidecar)}`.quiet();
      await homes.write(TO, sidecar, 'written since');

      expect(await failure(carry([agent()]))).toContain('is not overwritten');

      expect(await homes.files(TO)).toEqual([sidecar]);
      expect(await homes.read(TO, sidecar)).toBe('written since');
    });

    it('leaves what another session left, and its manifest', async () => {
      await seedConversation();
      // A conversation of its own, referring to nothing the other one refers to.
      await homes.write(FROM, transcriptPathOf(NEXT_ID), transcriptLine(NEXT_ID) + '\n');
      await carry([agent()], carryOver(), 'session-other');
      const before = await homes.files(TO);

      await carryKept([agent({ sdkSessionId: NEXT_ID, createdAt: '2027-01-01T00:00:00.000Z' })]);

      expect(await homes.files(TO)).toEqual([...before, transcriptPathOf(NEXT_ID)].sort());
      expect(await recorded('session-other')).toContain(transcriptPathOf(ID));
    });

    // A manifest that outlived the commit lists the shared account's live conversation.
    it('removes only staging and the manifest once the session is shared', async () => {
      await seedConversation();
      await carry([agent()]);

      const message = await failure(carry([agent()], carryOver(), SESSION, false));

      expect(message).toContain('is not overwritten');
      expect(await homes.files(TO)).toEqual(conversationFiles());
      expect(await recorded()).toEqual([]);
    });

    it('removes the installed destinations while the session is still personal', async () => {
      await seedConversation();
      await carry([agent()]);
      await homes.write(FROM, transcriptPathOf(NEXT_ID), transcriptLine(NEXT_ID) + '\n');

      await carryKept([agent({ sdkSessionId: NEXT_ID, createdAt: '2027-01-01T00:00:00.000Z' })]);

      expect(await homes.files(TO)).toEqual([transcriptPathOf(NEXT_ID)]);
      expect(await recorded()).toEqual([]);
    });

    it('stops the conversion, keeping the record, when it cannot be cleared', async () => {
      await seedConversation();
      await carry([agent()]);
      const before = await recorded();
      const service = carryOver({
        runAsUserImpl: (opts) =>
          homes.runAsUserImpl(opts.command.includes('-ef') ? { ...opts, command: 'exit 9' } : opts),
      });

      expect(await failure(carry([agent()], service))).toContain('earlier attempt');

      expect(await recorded()).toEqual(before);
    });

    it('is recorded before the first destination is created', async () => {
      await seedConversation();
      const seen: string[][] = [];
      const service = carryOver({
        spawnAsUserImpl: (opts) => {
          if (opts.command.includes('-xpf -')) seen.push(readFileSync(path.join(homes.root, 'manifests', `${SESSION}.jsonl`), 'utf-8').split('\n'));
          return homes.spawnAsUserImpl(opts);
        },
      });

      await carryKept([agent()], service);

      expect(seen).toHaveLength(1);
      expect(seen[0]!.join('\n')).toContain(transcriptPathOf(ID));
    });

    it('is not recorded any more after remove()', async () => {
      await seedConversation();

      await (await carry([agent()])).remove();

      expect(await recorded()).toEqual([]);
      expect(await homes.files(TO)).toEqual([]);
    });
  });

  // Each destination appears after the check for existing files, and before the placement.
  describe('a destination that appears after the check', () => {
    function appearing(create: () => Promise<unknown>, overrides: Partial<ConversationCarryOverDeps> = {}) {
      return carryOver({
        runAsUserImpl: async (opts) => {
          const result = await homes.runAsUserImpl(opts);
          if (opts.command.includes('AC_EXISTS:')) await create();
          return result;
        },
        ...overrides,
      });
    }

    it('is not linked into when it is a directory', async () => {
      await seedConversation();
      const taken = path.join(homes.homeOf(TO), transcriptPathOf(ID));
      const service = appearing(() => $`mkdir -p ${taken}`.quiet());

      expect(await failure(carry([agent()], service))).toContain('destination exists');

      expect(await homes.files(TO)).toEqual([]);
    });

    it('is not followed when it is a link to a directory', async () => {
      await seedConversation();
      const elsewhere = path.join(homes.root, 'elsewhere');
      const taken = path.join(homes.homeOf(TO), `tasks/${ID}`);
      const service = appearing(() => $`mkdir -p ${elsewhere} ${path.dirname(taken)} && ln -s ${elsewhere} ${taken}`.quiet());

      expect(await failure(carry([agent()], service))).toContain('destination exists');

      expect((await $`ls -A ${elsewhere}`.text()).trim()).toBe('');
    });

    it('is not removed when the copy stops before placing anything', async () => {
      await seedConversation();
      const service = appearing(() => homes.write(TO, transcriptPathOf(ID), 'late'), {
        timeouts: { copyMs: 200 },
        spawnAsUserImpl: (opts) =>
          homes.spawnAsUserImpl(opts.command.includes('-xpf') ? { ...opts, command: 'exec sleep 30' } : opts),
      });

      expect(await failure(carry([agent()], service))).toContain('timed out');

      expect(await homes.read(TO, transcriptPathOf(ID))).toBe('late');
    });
  });

  describe('which failure is a refusal', () => {
    async function refusal(promise: Promise<unknown>): Promise<unknown> {
      return promise.then(
        () => null,
        (err: unknown) => err,
      );
    }

    const unresolved = (workers: CarryOverWorker[], service = carryOver()) =>
      refusal(service.refuseUnresolvable({ sessionId: SESSION, workers, fromUsername: FROM, cwd: '/wt/feature', directories: directories() }));

    async function seedMoved() {
      await seedConversation();
      await homes.write(FROM, transcriptPathOf(NEXT_ID), transcriptLine(NEXT_ID, { timestamp: '2026-12-05T00:00:00.000Z' }) + '\n');
    }

    it('refuses, as a bad request, a conversation that cannot be told', async () => {
      await seedMoved();

      const err = await unresolved([agent()]);

      expect(err).toBeInstanceOf(ConversationRefusedError);
      expect((err as ConversationRefusedError).statusCode).toBe(400);
      expect((err as Error).message).toContain('cannot be identified');
    });

    it('refuses, as a bad request, a running CLI whose record cannot be accepted', async () => {
      const shell = Bun.spawn(['sh', '-c', 'sleep 30 & echo $!; wait'], { stdout: 'pipe' });
      const reader = shell.stdout.getReader();
      let child = 0;
      try {
        let output = '';
        while (!output.includes('\n')) {
          const { done, value } = await reader.read();
          if (done) break;
          output += new TextDecoder().decode(value);
        }
        reader.releaseLock();
        expect(output).toContain('\n');
        child = Number(output.trim());
        expect(child).toBeGreaterThan(1);
        const stat = await Bun.file(`/proc/${child}/stat`).text();
        await homes.write(
          FROM,
          `sessions/${child}.json`,
          JSON.stringify({
            pid: child,
            sessionId: ID,
            cwd: homes.root,
            procStart: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
            kind: 'interactive',
            status: 'waiting',
            waitingFor: 'dialog open',
          }),
        );

        const err = await refusal(
          carryOver().readLiveConversations({ workers: [{ id: 'w1', ptyPid: shell.pid }], username: FROM, cwd: homes.root , directories: directories()}),
        );

        expect(err).toBeInstanceOf(ConversationRefusedError);
      } finally {
        if (child > 1) process.kill(child, 'SIGKILL');
        shell.kill('SIGKILL');
      }
    });

    it('reports a look-up that did not run as a conversion that did not complete', async () => {
      await seedConversation();
      const service = carryOver({ runAsUserImpl: (opts) => homes.runAsUserImpl({ ...opts, command: 'exit 9' }) });

      const err = await unresolved([agent()], service);

      expect(err).toBeInstanceOf(ConversationCarryOverError);
      expect((err as ConversationCarryOverError).statusCode).toBe(409);
    });

    it('reports a failed copy as a conversion that did not complete', async () => {
      await seedConversation();
      await homes.write(TO, 'file-history', 'in the way');

      const err = await refusal(carry([agent()]));

      expect((err as ConversationCarryOverError).statusCode).toBe(409);
    });

    it("counts a conversation that another worker's running CLI is in as accounted for", async () => {
      await seedMoved();
      const other = agent({ id: 'w2', sdkSessionId: '33333333-3333-4333-8333-333333333333', liveSessionId: NEXT_ID });

      expect(await unresolved([agent(), other])).toBeNull();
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
      ['comparing the transcripts\' times', 'AC_T:', 'neighbouring transcripts could not be read (timed out)'],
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
      const service = carryOver({ timeouts, runAsUserImpl: hangingRun('rm -f -- ') });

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

    it('leaves the files in place when a copy process cannot be confirmed to have ended', async () => {
      await seedConversation();
      const scripts: string[] = [];
      const service = carryOver({
        timeouts: { ...timeouts, killMs: 100 },
        spawnAsUserImpl: (opts) => {
          const child = homes.spawnAsUserImpl(opts.command.includes('-xpf -') ? { ...opts, command: 'exec sleep 30' } : opts);
          if (!opts.command.includes('-xpf -')) return child;
          const { subprocess } = child;
          return {
            ...child,
            // A process that never reports its exit.
            subprocess: {
              pid: subprocess.pid,
              exitCode: null,
              exited: new Promise<number>(() => {}),
              stdout: subprocess.stdout,
              stderr: subprocess.stderr,
              kill: (signal?: number) => subprocess.kill(signal),
            } as typeof subprocess,
          };
        },
        runAsUserImpl: (opts) => {
          scripts.push(opts.command);
          return homes.runAsUserImpl(opts);
        },
      });

      expect(await failure(carry([agent()], service))).toContain('left in place');

      expect(scripts.filter((script) => script.includes('rm -f -- '))).toEqual([]);
    }, 10_000);

    it('never cleans up after a copy that was not confirmed to have ended, in this attempt or a later one', async () => {
      await seedConversation();
      await seedConversation(NEXT_ID);
      await homes.write(FROM, `projects/${PROJECT_DIR}/other-session.jsonl`, transcriptLine('other-session'));
      const logged: Array<Record<string, unknown>> = [];
      const hung: number[] = [];
      const scripts: string[] = [];
      const run: typeof homes.runAsUserImpl = (opts) => {
        scripts.push(opts.command);
        return homes.runAsUserImpl(opts);
      };
      const stuck = carryOver({
        timeouts: { ...timeouts, killMs: 100 },
        runAsUserImpl: run,
        logError: (context) => logged.push(context),
        // The second worker's extraction never reports its exit.
        spawnAsUserImpl: (opts) => {
          const hang = opts.command.includes('-xpf -') && opts.command.includes(NEXT_ID);
          const child = homes.spawnAsUserImpl(hang ? { ...opts, command: 'exec sleep 30' } : opts);
          if (!hang) return child;
          const { subprocess } = child;
          hung.push(subprocess.pid);
          return {
            ...child,
            subprocess: {
              pid: subprocess.pid,
              exitCode: null,
              exited: new Promise<number>(() => {}),
              stdout: subprocess.stdout,
              stderr: subprocess.stderr,
              kill: (signal?: number) => subprocess.kill(signal),
            } as typeof subprocess,
          };
        },
      });
      const workers = [agent({ liveSessionId: ID }), agent({ id: 'w2', sdkSessionId: NEXT_ID, liveSessionId: NEXT_ID })];

      expect(await failure(carry(workers, stuck))).toContain('left in place');
      const installed = await homes.files(TO);
      expect(installed).toContain(transcriptPathOf(ID));
      const recorded = await manifest().read(SESSION);
      const copies = await manifest().readCopyRecords(SESSION);
      const markerPath = manifest().stopMarkerPathOf(SESSION);
      expect(await Bun.file(markerPath).json()).toEqual({ pids: hung });
      // Both copies: both sides started; the hung one has no end.
      expect(copies.filter((record) => record.kind === 'copy-started')).toHaveLength(4);
      expect(copies.filter((record) => record.kind === 'copy-ended')).toHaveLength(3);
      const manifestPath = manifest().pathOf(SESSION);
      expect(logged).toEqual([{ sessionId: SESSION, manifestPath, markerPath, pids: hung }]);

      const healthy = carryOver({ runAsUserImpl: run });
      for (const attempt of [
        () => carry(workers, healthy),
        () => healthy.refuseUnresolvable({ sessionId: SESSION, workers, fromUsername: FROM, cwd: '/wt/feature', directories: directories() }),
      ]) {
        const err = await attempt().then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ConversionNotCompletedError);
        expect((err as Error).message).toBe(
          'An earlier attempt to move this session did not stop cleanly. An administrator must confirm that no copy is still running for it and then ' +
            `remove only ${markerPath} on the server before it can be moved.`,
        );
      }

      expect(scripts.filter((script) => script.includes('rm -'))).toEqual([]);
      expect(await homes.files(TO)).toEqual(installed);
      expect(await manifest().read(SESSION)).toEqual(recorded);
    }, 10_000);

    it('logs a marker file that cannot be written, and then judges the copy by its processes', async () => {
      await seedConversation();
      const logged: string[] = [];
      const hung: number[] = [];
      class Unmarkable extends ConversionManifestStore {
        override async markStopUnconfirmed(): Promise<void> {
          throw new Error('disk full');
        }
      }
      const unmarkable = new Unmarkable(path.dirname(manifest().pathOf(SESSION)));
      const stuck = carryOver({
        timeouts: { ...timeouts, killMs: 100 },
        manifest: unmarkable,
        logError: (_context, message) => logged.push(message),
        spawnAsUserImpl: (opts) => {
          const hang = opts.command.includes('-xpf -');
          const child = homes.spawnAsUserImpl(hang ? { ...opts, command: 'exec sleep 30' } : opts);
          if (!hang) return child;
          const { subprocess } = child;
          hung.push(subprocess.pid);
          return {
            ...child,
            subprocess: {
              pid: subprocess.pid,
              exitCode: null,
              exited: new Promise<number>(() => {}),
              stdout: subprocess.stdout,
              stderr: subprocess.stderr,
              kill: (signal?: number) => subprocess.kill(signal),
            } as typeof subprocess,
          };
        },
      });

      expect(await failure(carry([agent({ liveSessionId: ID })], stuck))).toContain('left in place');

      expect(logged).toContain('Could not record a copy process that was not confirmed to have ended');
      expect(await Bun.file(manifest().stopMarkerPathOf(SESSION)).exists()).toBe(false);
      // The killed process is gone, which is all that is left to go by.
      await Bun.sleep(100);
      expect((await carryKept([agent({ liveSessionId: ID })])).sdkSessionIds.get('w1')).toBe(ID);
    }, 10_000);

    for (const side of ['archive', 'extract'] as const) {
      it(`gives up on a copy whose ${side} process cannot be recorded in time, and a later write of it harms nothing`, async () => {
        await seedConversation();
        let release = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let late: Promise<void> | undefined;
        class Stalled extends ConversionManifestStore {
          override append(entries: Parameters<ConversionManifestStore['append']>[0]): Promise<void> {
            const [first] = entries;
            if (first && 'kind' in first && first.kind === 'copy-started' && first.side === side) {
              late = held.then(() => super.append(entries));
              return late;
            }
            return super.append(entries);
          }
        }
        const spawned: string[] = [];
        const service = carryOver({
          timeouts: { ...timeouts, copyMs: 300, killMs: 1_000 },
          manifest: new Stalled(path.dirname(manifest().pathOf(SESSION))),
          spawnAsUserImpl: (opts) => {
            spawned.push(opts.command.includes('-xpf -') ? 'extract' : 'archive');
            return homes.spawnAsUserImpl(opts);
          },
        });

        expect(await failure(carry([agent()], service))).toContain('timed out');
        release();
        await late;
        await Bun.sleep(100);

        expect(spawned).toEqual(side === 'archive' ? ['archive'] : ['archive', 'extract']);
        expect(await homes.files(TO)).toEqual([]);
        expect(await Bun.file(manifest().stopMarkerPathOf(SESSION)).exists()).toBe(false);
        expect((await carryKept([agent()])).sdkSessionIds.get('w1')).toBe(ID);
        expect(await homes.files(TO)).toEqual(conversationFiles());
      }, 10_000);
    }

    it('keeps everything when the check for an elevated copy group does not run', async () => {
      await seedConversation();
      const service = carryOver({
        timeouts,
        spawnAsUserImpl: (opts) => {
          const hang = opts.command.includes('-xpf -');
          const child = homes.spawnAsUserImpl(hang ? { ...opts, command: 'sleep 30 & wait' } : opts);
          return { ...child, ownsProcessGroup: false, elevatedGroup: true };
        },
        runAsUserImpl: async (opts) => {
          if (opts.command === 'sh -s') {
            const wrapper = /pgrep -P (\d+)/.exec(String(opts.stdin))![1]!;
            return { exitCode: 0, stdout: `PGID=${wrapper}\n`, stderr: '', timedOut: false, cwdFailed: false };
          }
          if (opts.command.includes('kill -s 0')) {
            const stderr = 'a password is required\n';
            return { exitCode: 1, stdout: '', stderr, timedOut: false, cwdFailed: false };
          }
          return homes.runAsUserImpl(opts);
        },
      });

      expect(await failure(carry([agent()], service))).toContain('left in place');

      expect(await manifest().read(SESSION)).not.toEqual([]);
      expect(await Bun.file(manifest().stopMarkerPathOf(SESSION)).exists()).toBe(true);
    }, 15_000);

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
});
