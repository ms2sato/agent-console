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
import { inOwnProcessGroup } from '../process-group-handshake.js';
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

  /**
   * The script that removes what an attempt installed, told by its file
   * comparison. Not by a bare `-ef`: every script holds the homes' path, and a
   * random UUID in it can spell that (`...-ef01-...`), which stubbed the
   * transcript look-up too and made it exit 3.
   */
  function isRemovalScript(command: string): boolean {
    return command.includes(' -ef "$H/');
  }

  /** The same spawn running `command` instead, still as the leader of its own group. */
  function running(opts: Parameters<typeof homes.spawnAsUserImpl>[0], command: string) {
    return leading({ ...opts, command: inOwnProcessGroup(command, markerOf(opts.command)) });
  }

  /**
   * Without a session of its own the process spawned under no elevation is
   * itself the copy's group leader, so a test knows the group from its pid.
   */
  function leading(opts: Parameters<typeof homes.spawnAsUserImpl>[0]) {
    return { ...opts, ownSession: false };
  }

  /** The marker the server made for the copy `command` is. */
  function markerOf(command: string): string {
    return /AC_COPY_[0-9a-f]+/.exec(command)![0];
  }

  /** The kill commands for these groups do nothing, as when the elevation will not run them. */
  function sparing(groups: number[]): typeof homes.runAsUserImpl {
    return (opts) =>
      homes.runAsUserImpl(
        groups.some((pgid) => opts.command === `kill -s KILL -- -${pgid}`) ? { ...opts, command: 'exit 0' } : opts,
      );
  }

  /** `child`, calling `before` ahead of each write to its stdin. */
  function observingWrites(child: ReturnType<typeof homes.spawnAsUserImpl>, before: () => void) {
    const { stdin } = child;
    return {
      ...child,
      stdin: {
        write: (data: Uint8Array) => {
          before();
          return stdin.write(data);
        },
        flush: () => stdin.flush(),
        end: () => stdin.end(),
      } as typeof stdin,
    };
  }

  function killGroups(groups: number[]): void {
    for (const pgid of groups.splice(0)) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }

  async function failure(promise: Promise<unknown>): Promise<string> {
    const err = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConversationCarryOverError);
    return (err as Error).message;
  }

  it('refuses before the pause, and never starts fresh, when the working directory cannot be resolved', async () => {
    const input = {
      sessionId: SESSION,
      workers: [agent()],
      fromUsername: FROM,
      cwd: path.join(homes.root, 'gone'),
      directories: directories(),
    };
    const service = carryOver();

    const refusal = await service.refuseUnresolvable(input).then(
      () => null,
      (err: unknown) => err,
    );

    expect(refusal).toBeInstanceOf(ConversationCarryOverError);
    expect((refusal as Error).message).toContain('the working directory could not be resolved');
  });

  // A rollback resumes the previous owner from these: see the conversion service's restore.
  it("never deletes or rewrites anything of the previous owner's, whether the copy is kept, removed or failed", async () => {
    await seedConversation();
    const state = async () =>
      Promise.all(
        (await homes.files(FROM)).map(async (file) => {
          const stat = await Bun.file(path.join(homes.homeOf(FROM), file)).stat();
          return [file, await homes.read(FROM, file), stat.ino, stat.mtimeMs, stat.mode];
        }),
      );
    const before = await state();

    const removed = await carry([agent()]);
    expect(await state()).toEqual(before);
    await removed.remove();
    expect(await state()).toEqual(before);

    await (await carry([agent()])).keep();
    expect(await state()).toEqual(before);

    // The shared account has it already now, so this attempt fails.
    await expect(carry([agent()])).rejects.toThrow('which is not overwritten');
    expect(await state()).toEqual(before);
    expect(before.length).toBeGreaterThan(1);
  });

  describe('a terminal conversation', () => {
    // Ordinary modes only: the set-id, sticky and group/other write bits have their own cases.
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

    it('warns with where it looked and for what when a terminal worker starts fresh for want of its conversation', async () => {
      const warnings: Array<{ context: Record<string, unknown>; message: string }> = [];
      const service = carryOver({ logWarn: (context, message) => warnings.push({ context, message }) });

      await carry([agent()], service);

      expect(warnings).toEqual([
        {
          context: { sessionId: SESSION, workerId: 'w1', searchedDir: homes.homeOf(FROM), searchedId: ID },
          message: 'The conversation of a terminal worker was not found; it starts a new one',
        },
      ]);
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
          homes.spawnAsUserImpl(opts.command.includes('-xpf') ? running(opts, 'exec sleep 30') : opts),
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

    it('removes the first conversation when the copy for a later worker fails', async () => {
      await seedConversation();
      await seedConversation(NEXT_ID);
      // The second extraction fails, saying whether the first conversation is there by then.
      const service = carryOver({
        spawnAsUserImpl: (opts) =>
          homes.spawnAsUserImpl(
            opts.command.includes('-xpf -') && opts.command.includes(NEXT_ID)
              ? running(opts, `[ ! -f "$CLAUDE_CONFIG_DIR/${transcriptPathOf(ID)}" ] || echo FIRST-IS-THERE >&2; exit 4`)
              : opts,
          ),
      });

      const message = await failure(
        carry([agent({ liveSessionId: ID }), agent({ id: 'w2', sdkSessionId: NEXT_ID, liveSessionId: NEXT_ID })], service),
      );

      expect(message).toContain('FIRST-IS-THERE');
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

    for (const [what, mode] of [
      ['a setuid file', '4700'],
      ['a setgid file', '2700'],
      ['a sticky file', '1600'],
    ] as const) {
      it(`refuses ${what}, naming it`, async () => {
        await seedConversation();
        await $`chmod ${mode} ${path.join(homes.homeOf(FROM), `file-history/${ID}/abc@v1`)}`.quiet();

        const message = await refused();

        expect(message).toContain('a setuid, setgid or sticky bit');
        expect(message).toContain(`file-history/${ID}/abc@v1`);
      });
    }

    for (const [what, mode] of [
      ['setuid', 'u+s'],
      ['sticky', '+t'],
    ] as const) {
      it(`refuses a ${what} directory, naming it`, async () => {
        await seedConversation();
        await $`chmod ${mode} ${path.join(homes.homeOf(FROM), `file-history/${ID}`)}`.quiet();

        const message = await refused();

        expect(message).toContain('a setuid, setgid or sticky bit');
        expect(message).toContain(`file-history/${ID}`);
      });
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
          homes.spawnAsUserImpl(opts.command.includes('-cf - --') ? running(opts, craft) : opts),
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

  // A directory under a setgid parent is setgid itself, on either side.
  for (const side of [FROM, TO] as const) {
    it(`carries when the ${side === FROM ? "previous owner's" : "shared account's"} directories are setgid`, async () => {
      await seedConversation();
      await $`mkdir -p ${homes.homeOf(side)}`.quiet();
      await $`find ${homes.homeOf(side)} -type d -exec chmod g+s {} +`.quiet();

      await carryKept([agent()]);

      expect(await homes.files(TO)).toEqual(conversationFiles());
    });
  }

  it('drops group and other write bits, which a umask of 002 gives ordinary files', async () => {
    await seedConversation();
    await $`chmod 664 ${path.join(homes.homeOf(FROM), `file-history/${ID}/abc@v1`)}`.quiet();
    await $`chmod 777 ${path.join(homes.homeOf(FROM), SNAPSHOT)}`.quiet();

    await carryKept([agent()]);

    expect(await homes.mode(TO, `file-history/${ID}/abc@v1`)).toBe('644');
    expect(await homes.mode(TO, SNAPSHOT)).toBe('755');
  });

  it('streams a large transcript and keeps bytes that are not UTF-8', async () => {
    await seedConversation();
    const size = 24 * 1024 * 1024;
    const line = transcriptLine(ID, { message: { role: 'user', content: 'x'.repeat(1024 * 1024) } }) + '\n';
    // Small entries last: the check after the copy reads the last 20 entries
    // line by line in the shell, which for entries this large outlasts any limit here.
    await homes.write(FROM, transcriptPathOf(ID), line.repeat(24) + `${transcriptLine(ID)}\n`.repeat(20));
    const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    const binaryPath = `file-history/${ID}/binary@v1`;
    await Bun.write(path.join(homes.homeOf(FROM), binaryPath), binary);
    const chunks: number[] = [];
    let archiving: ReturnType<typeof homes.spawnAsUserImpl> | undefined;
    let archivingExitAtFirstWrite: number | null | undefined;
    const service = carryOver({
      spawnAsUserImpl: (opts) => {
        if (!opts.command.includes('-xpf -')) {
          const child = homes.spawnAsUserImpl(opts);
          if (opts.command.includes('-cf - --')) archiving = child;
          return child;
        }
        // The archive is produced for a while before anything can receive it.
        const child = homes.spawnAsUserImpl({ ...opts, command: `sleep 0.5; ${opts.command}` });
        const stdin = child.stdin;
        return {
          ...child,
          stdin: {
            write: (data: Uint8Array) => {
              if (chunks.push(data.byteLength) > 1) return stdin.write(data);
              // Time for a side whose output had all been taken to end.
              return Bun.sleep(300).then(() => {
                archivingExitAtFirstWrite = archiving!.subprocess.exitCode;
                return stdin.write(data);
              });
            },
            flush: () => stdin.flush(),
            end: () => stdin.end(),
          } as typeof stdin,
        };
      },
    });

    await carryKept([agent()], service);

    // Held back by the server: most of the archive is still to be produced.
    expect(archivingExitAtFirstWrite).toBeNull();

    expect(new Uint8Array(await Bun.file(path.join(homes.homeOf(TO), binaryPath)).arrayBuffer())).toEqual(binary);
    expect(Bun.file(path.join(homes.homeOf(TO), transcriptPathOf(ID))).size).toBeGreaterThan(size);
    // Never held whole: it went through in many pieces.
    expect(Math.max(...chunks)).toBeLessThan(size / 4);
    expect(chunks.length).toBeGreaterThan(4);
  }, 30_000);

  it('passes nothing on to the receiving side once the transfer is abandoned', async () => {
    await seedConversation();
    const groups: number[] = [];
    let writes = 0;
    let ends = 0;
    // The archiving side cannot be stopped, and produces more after the deadline.
    const service = carryOver({
      timeouts: { copyMs: 500, killMs: 1_500 },
      runAsUserImpl: sparing(groups),
      spawnAsUserImpl: (opts) => {
        if (opts.command.includes('-cf - --')) {
          const child = homes.spawnAsUserImpl(running(opts, 'printf x; sleep 1; printf y; exec sleep 30'));
          groups.push(child.subprocess.pid);
          child.subprocess.kill = () => {};
          return child;
        }
        const child = homes.spawnAsUserImpl(opts.command.includes('-xpf -') ? running(opts, 'exec sleep 30') : opts);
        if (!opts.command.includes('-xpf -')) return child;
        const stdin = child.stdin;
        return {
          ...child,
          stdin: {
            write: (data: Uint8Array) => {
              writes += 1;
              return stdin.write(data);
            },
            flush: () => stdin.flush(),
            end: () => {
              ends += 1;
              return stdin.end();
            },
          } as typeof stdin,
        };
      },
    });

    try {
      expect(await failure(carry([agent()], service))).toContain('left in place');

      expect(writes).toBe(1);
      // Closed once, by the stop: not by the pump, as at the end of an archive.
      expect(ends).toBe(1);
    } finally {
      killGroups(groups);
    }
  }, 10_000);

  it('passes the archive on while it is still being produced', async () => {
    await seedConversation();
    const archive = path.join(homes.root, 'archive.tar');
    const received = path.join(homes.root, 'received');
    const service = carryOver({
      // One that collects the whole archive first never gets the producer to finish.
      timeouts: { copyMs: 5_000 },
      spawnAsUserImpl: (opts) => {
        if (opts.command.includes('-cf - --')) {
          return homes.spawnAsUserImpl(
            running(
              opts,
              `(${opts.command}) > '${archive}' || exit 1; head -c 512 '${archive}'; ` +
                `while [ ! -e '${received}' ]; do sleep 0.05; done; tail -c +513 '${archive}'`,
            ),
          );
        }
        const child = homes.spawnAsUserImpl(opts);
        // The marker releases the producer once something was passed on; a failure to write it fails the copy.
        const stdin = new Proxy(child.stdin, {
          get: (sink, key) => {
            if (key === 'flush') return () => Bun.write(received, '').then(() => sink.flush());
            const value: unknown = Reflect.get(sink, key);
            return typeof value === 'function' ? value.bind(sink) : value;
          },
        });
        return { ...child, stdin };
      },
    });

    await carryKept([agent()], service);

    expect(await homes.files(TO)).toEqual(conversationFiles());
  }, 15_000);

  // A login profile of the shared account can write any amount to stdout before the copy's command runs.
  describe('what the receiving side writes to stdout', () => {
    const FLOOD_CHUNKS = 32;

    /**
     * The receiving side's stdout replaced by one that never ends and yields a
     * chunk only when a reader asks, and its stderr held back until the first
     * chunks were taken: as a login profile blocked on a full pipe never gets to
     * the line that names the group.
     */
    function flooding() {
      const flood = { taken: 0, cancelled: false };
      const stdout = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await Bun.sleep(1);
            flood.taken += 1;
            controller.enqueue(new Uint8Array(64 * 1024));
          },
          cancel() {
            flood.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const spawnAsUserImpl: typeof homes.spawnAsUserImpl = (opts) => {
        const child = homes.spawnAsUserImpl(opts);
        if (!opts.command.includes('-xpf -')) return child;
        const stderr = new ReadableStream<Uint8Array>({
          async start(controller) {
            while (flood.taken < FLOOD_CHUNKS && !flood.cancelled) await Bun.sleep(5);
            for await (const chunk of child.subprocess.stderr) controller.enqueue(chunk);
            controller.close();
          },
        });
        return {
          ...child,
          subprocess: new Proxy(child.subprocess, {
            get: (real, key) => {
              if (key === 'stdout') return stdout;
              if (key === 'stderr') return stderr;
              const value: unknown = Reflect.get(real, key);
              return typeof value === 'function' ? value.bind(real) : value;
            },
          }),
        };
      };
      return { flood, spawnAsUserImpl };
    }

    const timeouts = { pgidMs: 2_000, copyMs: 8_000 };

    it('is read from the moment the process is spawned, and never decides when the copy is over', async () => {
      await seedConversation();
      const { flood, spawnAsUserImpl } = flooding();

      await carryKept([agent()], carryOver({ spawnAsUserImpl, timeouts }));

      expect(flood.cancelled).toBe(true);
      expect(await homes.files(TO)).toEqual(conversationFiles());
    }, 15_000);

    it('is read also when the side cannot be started', async () => {
      await seedConversation();
      const { flood, spawnAsUserImpl } = flooding();
      class Unrecordable extends ConversionManifestStore {
        override async append(entries: Parameters<ConversionManifestStore['append']>[0]): Promise<void> {
          if (entries.some((entry) => 'kind' in entry && entry.kind === 'copy-started' && entry.side === 'extract')) {
            throw new Error('disk full');
          }
          await super.append(entries);
        }
      }
      const manifest = new Unrecordable(path.join(homes.root, 'manifests'));

      const message = await failure(carry([agent()], carryOver({ spawnAsUserImpl, manifest, timeouts })));

      // Not that the group was never named: the line arrives only once the output is being read.
      expect(message).toContain('disk full');
      expect(flood.cancelled).toBe(true);
    }, 15_000);
  });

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

    it('reports a read that fails as an error', async () => {
      await homes.write(TO, transcriptPathOf(ID), transcriptLine(ID) + '\n');
      const failing = carryOver({ runAsUserImpl: (opts) => homes.runAsUserImpl({ ...opts, command: 'exit 3' }) });

      const result = await failing.probeTerminalSession(TO, homes.homeOf(TO), {
        projectDirName: PROJECT_DIR,
        sessionId: ID,
      });

      expect(result).toEqual({ probe: 'error', detail: 'it could not be read: exit code 3' });
    });

    // Root reads it whatever the mode says.
    it.skipIf(process.getuid?.() === 0)('reports a file it may not read as an error', async () => {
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

      const commands: string[] = [];
      const service = carryOver({
        runAsUserImpl: (opts) => {
          commands.push(opts.command);
          return homes.runAsUserImpl(opts);
        },
      });

      const carried = await carryKept([embedded()], service);

      expect(carried.sdkSessionIds.get('e1')).toBe(ID);
      expect(await homes.files(TO)).toEqual([transcriptPathOf(ID)]);
      // The probe starts the loop entry, which must never fetch a package at run time.
      expect(commands.filter((command) => command.includes('--probe-session'))).toEqual([
        expect.stringContaining("'--config=/dev/null' '--no-env-file' '--no-install' '" + EMBEDDED_ENTRY + "' '--probe-session'"),
      ]);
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

  describe('the record of a running CLI, read again before the pause', () => {
    const shells: Array<ReturnType<typeof Bun.spawn>> = [];
    afterEach(async () => {
      for (const shell of shells.splice(0)) {
        try {
          process.kill(-shell.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
        await shell.exited;
      }
    });

    /** A PTY shell with one child, standing for the CLI that records itself. */
    async function terminal() {
      // Leading its own group, and tracked before anything can fail.
      const shell = Bun.spawn(['sh', '-c', 'sleep 30 & echo $!; wait'], { stdout: 'pipe', detached: true });
      shells.push(shell);
      const reader = shell.stdout.getReader();
      const child = Number(new TextDecoder().decode((await reader.read()).value).trim());
      reader.releaseLock();
      expect(child).toBeGreaterThan(1);
      const stat = await Bun.file(`/proc/${child}/stat`).text();
      const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]!;
      return {
        worker: (id: string) => ({ id, ptyPid: shell.pid }),
        record: (sessionId: string, fields: Record<string, unknown> = {}) =>
          homes.write(
            FROM,
            `sessions/${child}.json`,
            JSON.stringify({ pid: child, sessionId, cwd: homes.root, procStart, kind: 'interactive', ...fields }),
          ),
        removeRecord: () => rm(path.join(homes.homeOf(FROM), `sessions/${child}.json`)),
      };
    }

    const asked = () => ({ sessionId: SESSION, username: FROM, cwd: homes.root, directories: directories() });

    /** What is read first, then what `change` leaves to be read again. */
    async function reread(
      workers: Array<{ id: string; ptyPid: number }>,
      change: () => Promise<unknown>,
      second: ConversationCarryOver = carryOver(),
    ): Promise<string | null> {
      const earlier = await carryOver().readLiveConversations({ ...asked(), workers });
      await change();
      return second.confirmLiveConversations({ ...asked(), workers, earlier }).then(
        () => null,
        (err: unknown) => {
          expect(err).toBeInstanceOf(ConversionNotCompletedError);
          return (err as Error).message;
        },
      );
    }

    it('lets the conversion proceed while it names the same conversation, and logs how long that took', async () => {
      const cli = await terminal();
      await cli.record(ID);
      const logged: Array<Record<string, unknown>> = [];

      const refused = await reread([cli.worker('w1')], async () => {}, carryOver({ logInfo: (context) => logged.push(context) }));

      expect(refused).toBeNull();
      expect(logged).toEqual([{ sessionId: SESSION, workers: 1, durationMs: expect.any(Number) }]);
    });

    it('refuses when it names another conversation', async () => {
      const cli = await terminal();
      await cli.record(ID);

      expect(await reread([cli.worker('w1')], () => cli.record(NEXT_ID))).toContain(
        'the conversation was switched while the move was being prepared; try again',
      );
    });

    it('refuses when it is gone', async () => {
      const cli = await terminal();
      await cli.record(ID);

      expect(await reread([cli.worker('w1')], () => cli.removeRecord())).toContain('is gone or no longer matches its process');
    });

    for (const [what, fields] of [
      ['process start', { procStart: '1' }],
      ['directory', { cwd: '/elsewhere' }],
      ['process id', { pid: 2 }],
    ] as const) {
      it(`refuses when its ${what} no longer matches`, async () => {
        const cli = await terminal();
        await cli.record(ID);

        expect(await reread([cli.worker('w1')], () => cli.record(ID, fields))).toContain('is gone or no longer matches its process');
      });
    }

    it('refuses when another process records the same conversation', async () => {
      const first = await terminal();
      await first.record(ID);
      const earlier = await carryOver().readLiveConversations({ ...asked(), workers: [first.worker('w1')] });
      await first.removeRecord();
      const restarted = await terminal();
      await restarted.record(ID);

      await expect(
        carryOver().confirmLiveConversations({ ...asked(), workers: [restarted.worker('w1')], earlier }),
      ).rejects.toThrow('is gone or no longer matches its process');
    });

    it('refuses when the worker has no process any more', async () => {
      const cli = await terminal();
      await cli.record(ID);
      const earlier = await carryOver().readLiveConversations({ ...asked(), workers: [cli.worker('w1')] });

      await expect(
        carryOver().confirmLiveConversations({ ...asked(), workers: [{ id: 'w1', ptyPid: null }], earlier }),
      ).rejects.toThrow('is gone or no longer matches its process');
    });

    it('refuses when a dialog has been opened', async () => {
      const cli = await terminal();
      await cli.record(ID);

      expect(await reread([cli.worker('w1')], () => cli.record(ID, { status: 'waiting', waitingFor: 'dialog open' }))).toContain(
        'a dialog is open',
      );
    });

    it('refuses when it cannot be read', async () => {
      const cli = await terminal();
      await cli.record(ID);
      const unreading = carryOver({ runAsUserImpl: (opts) => homes.runAsUserImpl({ ...opts, command: 'exit 9' }) });

      expect(await reread([cli.worker('w1')], async () => {}, unreading)).toContain('could not be read');
    });

    it('refuses when a worker that had no record has one now', async () => {
      const cli = await terminal();

      expect(await reread([cli.worker('w1')], () => cli.record(ID))).toContain('was switched while the move was being prepared');
    });

    it('lets a worker that had no record and has none proceed', async () => {
      const cli = await terminal();

      expect(await reread([cli.worker('w1')], async () => {})).toBeNull();
    });

    it('refuses for the one of two workers whose conversation changed', async () => {
      const first = await terminal();
      const second = await terminal();
      await first.record(ID);
      await second.record('33333333-3333-4333-8333-333333333333');

      const refused = await reread([first.worker('w1'), second.worker('w2')], () => second.record(NEXT_ID));

      expect(refused).toContain('worker w2: the conversation was switched');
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

    /** A process leading its own group, ready once this returns. */
    async function leader() {
      const child = Bun.spawn(['setsid', 'sh', '-c', 'echo; exec sleep 30'], { stdout: 'pipe' });
      spawned.push(child);
      const reader = child.stdout.getReader();
      await reader.read();
      reader.releaseLock();
      return child;
    }

    async function alive() {
      return { pgid: (await leader()).pid };
    }

    async function gone() {
      const child = await leader();
      child.kill(9);
      await child.exited;
      return { pgid: child.pid };
    }

    type Started = { side: CopySide; pgid?: number };

    /**
     * What a server that stopped leaves: the installed files and, for each side
     * given, the records of a start with no end. `recordedGroup: false` leaves
     * only the record written before the group is known.
     */
    async function leftover(started: Started[], recordedGroup = true) {
      await seedConversation();
      await carry([agent()]);
      const destinations = await manifest().read(SESSION);
      const { sessionId, attemptId, account, staging } = destinations[0]!;
      const copy = { sessionId, attemptId, account, staging };
      await manifest().delete(SESSION);
      await manifest().append([
        ...destinations,
        ...started.map(({ side }) => ({ kind: 'copy-spawning' as const, ...copy, side, user: TO })),
        ...(recordedGroup ? started.map((side) => ({ kind: 'copy-started' as const, ...copy, user: TO, ...side })) : []),
      ]);
    }

    const markerPath = () => manifest().stopMarkerPathOf(SESSION);

    /** The next attempt is refused and changes nothing. */
    async function expectRefused(reason: string, service = carryOver()) {
      const files = await homes.files(TO);
      const manifestText = await Bun.file(manifest().pathOf(SESSION)).text();

      const err = await carry([agent()], service).then(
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

    it('leave a marker that stands as it is when a copy is handed over to the administrator later', async () => {
      await leftover([{ side: 'extract' }], false);
      await manifest().markStopUnconfirmed(SESSION, [4321]);

      await expect(carry([agent()])).rejects.toThrow(ADMINISTRATOR);

      expect(await Bun.file(markerPath()).json()).toEqual({ pgids: [4321] });
      const records = await manifest().readCopyRecords(SESSION);
      expect(records.filter((record) => record.kind === 'copy-handed-over')).toHaveLength(1);
    });

    const STILL_COPYING = 'is still copying. Retry later.';
    const NOT_CHECKED = 'could not be checked (the check did not run (exit code 1: a password is required)). Retry later.';
    const ADMINISTRATOR = 'did not stop cleanly. An administrator must confirm';
    /** The elevation refuses the check of a group. */
    const refusingProbe: typeof homes.runAsUserImpl = async (opts) =>
      opts.command.includes('kill -s 0')
        ? { exitCode: 1, stdout: '', stderr: 'a password is required\n', timedOut: false, cwdFailed: false }
        : homes.runAsUserImpl(opts);

    it('have their group recorded for both sides before any data is passed to the receiving side', async () => {
      await seedConversation();
      let atFirstWrite = '';
      const groups: number[] = [];
      const service = carryOver({
        spawnAsUserImpl: (opts) => {
          const child = homes.spawnAsUserImpl(leading(opts));
          groups.push(child.subprocess.pid);
          if (!opts.command.includes('-xpf -')) return child;
          return observingWrites(child, () => {
            atFirstWrite ||= readFileSync(manifest().pathOf(SESSION), 'utf-8');
          });
        },
      });

      await carry([agent()], service);

      const records = atFirstWrite
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind?: string; side?: string; user?: string; pgid?: number })
        .flatMap(({ kind, side, user, pgid }) => (kind ? [{ kind, side, user, pgid }] : []));
      expect(records).toEqual([
        { kind: 'copy-spawning', side: 'archive', user: FROM, pgid: undefined },
        { kind: 'copy-started', side: 'archive', user: FROM, pgid: groups[0] },
        { kind: 'copy-spawning', side: 'extract', user: TO, pgid: undefined },
        { kind: 'copy-started', side: 'extract', user: TO, pgid: groups[1] },
      ]);
    });

    it('are ended once their groups are checked and gone, with nothing killed', async () => {
      await seedConversation();
      const scripts: Array<{ username: string | null | undefined; command: string }> = [];
      const service = carryOver({
        runAsUserImpl: (opts) => {
          scripts.push({ username: opts.username, command: opts.command });
          return homes.runAsUserImpl(opts);
        },
      });

      await carry([agent()], service);

      const records = await manifest().readCopyRecords(SESSION);
      const groups = records.flatMap((record) => (record.kind === 'copy-started' ? [record.pgid] : []));
      const probed = scripts
        .filter(({ command }) => command.includes('kill -s 0'))
        .map(({ username, command }) => [username, Number(/-- -(\d+)/.exec(command)![1])]);
      expect(probed).toEqual([
        [FROM, groups[0]],
        [TO, groups[1]],
      ]);
      expect(scripts.filter(({ command }) => command.includes('kill -s KILL'))).toEqual([]);
      expect(records.filter((record) => record.kind === 'copy-ended').map((record) => record.side)).toEqual(['archive', 'extract']);
    });

    /** The copy of `side` runs what `alter` makes of its command; writes to the receiving side are counted. */
    function altered(
      side: CopySide,
      alter: (command: string) => string,
      overrides: Partial<ConversationCarryOverDeps> = {},
    ) {
      const seen: { writes: number; wrapper?: ReturnType<typeof homes.spawnAsUserImpl> } = { writes: 0 };
      const service = carryOver({
        timeouts: { pgidMs: 1_000, killMs: 2_000 },
        spawnAsUserImpl: (opts) => {
          const chosen = opts.command.includes(side === 'extract' ? '-xpf -' : '-cf - --');
          const child = homes.spawnAsUserImpl(chosen ? { ...opts, command: alter(opts.command) } : opts);
          if (chosen) seen.wrapper = child;
          if (!opts.command.includes('-xpf -')) return child;
          return observingWrites(child, () => {
            seen.writes += 1;
          });
        },
        ...overrides,
      });
      return { service, seen };
    }

    for (const [what, before] of [
      ['three lines of profile output', `echo one >&2; echo two >&2; echo three >&2`],
      ['output a profile left without a newline', `printf 'no newline' >&2`],
      ["another copy's line", `echo 'ac-copy-pgid:AC_COPY_0123456789abcdef:123' >&2`],
      ['a very long line, which is skipped', `head -c 20000 /dev/zero | tr '\\0' x >&2; echo >&2`],
    ] as const) {
      it(`carries when the line naming the group comes after ${what}`, async () => {
        await seedConversation();
        const { service } = altered('extract', (command) => `${before}; ${command}`);

        await carryKept([agent()], service);

        expect(await homes.files(TO)).toEqual(conversationFiles());
      }, 15_000);
    }

    /** The line never arrives, or not where it is looked for. */
    const unnamed: Array<[string, CopySide, (command: string) => string]> = [
      ['the copy ends without writing it', 'extract', () => 'exit 0'],
      ['the copy hangs without writing it', 'extract', () => 'exec sleep 30'],
      ['the copy of the archiving side hangs without writing it', 'archive', () => 'exec sleep 30'],
      ['it is late', 'extract', (command) => `sleep 30; ${command}`],
      ['only part of it is written', 'extract', (command) => `printf 'ac-copy-pgid:${markerOf(command)}:4321' >&2; exec sleep 30`],
      ['it comes after 64 KiB of other output', 'extract', (command) => `head -c 70000 /dev/zero | tr '\\0' x >&2; echo >&2; ${command}`],
    ];
    for (const [when, side, alter] of unnamed) {
      it(`gives no data and needs no administrator, once nothing of the copy is left, when ${when}`, async () => {
        await seedConversation();
        const { service, seen } = altered(side, alter);

        const message = await failure(carry([agent()], service));

        expect(message).toContain(`the ${side} process did not report its process group`);
        expect(seen.writes).toBe(0);
        await seen.wrapper!.subprocess.exited;
        expect(await homes.files(TO)).toEqual([]);
        expect(await Bun.file(markerPath()).exists()).toBe(false);
        expect(await manifest().readCopyRecords(SESSION)).toEqual([]);
        // The next attempt is an ordinary one.
        await expectCleanedAndCarried();
      }, 15_000);
    }

    it("kills what a copy started in a session of its own before it says nothing is left", async () => {
      await seedConversation();
      const pidFile = path.join(homes.root, 'escaped-pid');
      // It leaves a child that does not carry the marker, and only then writes its line, past what is searched.
      const { service } = altered('extract', (command) =>
        command
          .replace(
            'printf ',
            `sleep 30 >/dev/null 2>&1 </dev/null & echo $! > "${pidFile}"; head -c 70000 /dev/zero | tr "\\0" x >&2; echo >&2; printf `,
          )
          .replace('>&2\n', '>&2\nwait\n'),
      );

      await failure(carry([agent()], service));

      expect(await isRunning(pidFile)).toBe(false);
      expect(await Bun.file(markerPath()).exists()).toBe(false);
    }, 15_000);

    it("kills what is left in the wrapper's session, which carries no marker, before it says nothing is left", async () => {
      await seedConversation();
      const pidFile = path.join(homes.root, 'profile-pid');
      // As a login profile may leave behind: started before the copy's own shell.
      const { service } = altered('extract', () => `sleep 30 >/dev/null 2>&1 </dev/null & echo $! > "${pidFile}"`);

      await failure(carry([agent()], service));

      expect(await isRunning(pidFile)).toBe(false);
      expect(await Bun.file(markerPath()).exists()).toBe(false);
    }, 15_000);

    for (const [when, answer] of [
      ['the processes cannot be listed', { includes: 'ps -ww', stderr: 'a password is required' }],
      ['the processes left cannot be killed', { includes: 'kill -s KILL', stderr: 'Operation not permitted' }],
    ] as const) {
      it(`needs an administrator when the line is missing and ${when}`, async () => {
        await seedConversation();
        const logged: Array<Record<string, unknown>> = [];
        // What would be left is in a session of its own, so killing the wrapper does not end it.
        const { service, seen } = altered('extract', (command) => `sleep 6; ${command}`, {
          timeouts: { pgidMs: 300, killMs: 500 },
          logError: (context) => logged.push(context),
          runAsUserImpl: (opts) =>
            opts.command.includes(answer.includes)
              ? Promise.resolve({ exitCode: 1, stdout: '', stderr: `${answer.stderr}\n`, timedOut: false, cwdFailed: false })
              : homes.runAsUserImpl(opts),
        });

        await failure(carry([agent()], service));
        await seen.wrapper!.subprocess.exited;

        expect(await Bun.file(markerPath()).exists()).toBe(true);
        expect(JSON.stringify(logged)).toContain(when === 'the processes cannot be listed' ? 'password' : 'still running');
        await expectRefused(ADMINISTRATOR);
      }, 15_000);
    }

    /** The extracting side leaves a child in its group that outlives the wrapper. */
    function leavingChild(pidFile: string, overrides: Partial<ConversationCarryOverDeps> = {}) {
      return carryOver({
        spawnAsUserImpl: (opts) =>
          homes.spawnAsUserImpl(
            opts.command.includes('-xpf -')
              ? {
                  ...opts,
                  // Right after the line naming the group.
                  command: opts.command.replace('>&2\n', `>&2\nsleep 30 >/dev/null 2>&1 </dev/null & echo $! > "${pidFile}"\n`),
                }
              : opts,
          ),
        ...overrides,
      });
    }

    async function isRunning(pidFile: string): Promise<boolean> {
      const pid = Number((await Bun.file(pidFile).text()).trim());
      const state = (await $`ps -o stat= -p ${pid}`.nothrow().text()).trim();
      return state !== '' && !state.startsWith('Z');
    }

    it('are not ended by the wrapper exiting: what is left of the group is stopped first', async () => {
      await seedConversation();
      const pidFile = path.join(homes.root, 'left.pid');

      await carry([agent()], leavingChild(pidFile, { timeouts: { killMs: 500 } }));

      expect(await isRunning(pidFile)).toBe(false);
      expect((await manifest().readCopyRecords(SESSION)).filter((record) => record.kind === 'copy-ended')).toHaveLength(2);
      expect(await Bun.file(markerPath()).exists()).toBe(false);
    }, 15_000);

    it('need an administrator when what is left of the group cannot be stopped', async () => {
      await seedConversation();
      const pidFile = path.join(homes.root, 'left.pid');
      const service = leavingChild(pidFile, {
        timeouts: { killMs: 300 },
        runAsUserImpl: (opts) =>
          homes.runAsUserImpl(opts.command.startsWith('kill -s KILL') ? { ...opts, command: 'exit 0' } : opts),
      });
      try {
        expect(await failure(carry([agent()], service))).toContain('could not be confirmed to have ended');

        expect(await isRunning(pidFile)).toBe(true);
        expect(await Bun.file(markerPath()).exists()).toBe(true);
        // What was installed stays: something may still be writing.
        expect(await homes.files(TO)).not.toEqual([]);
        const ended = (await manifest().readCopyRecords(SESSION)).filter((record) => record.kind === 'copy-ended');
        expect(ended.map((record) => record.side)).toEqual(['archive']);
      } finally {
        process.kill(Number((await Bun.file(pidFile).text()).trim()), 'SIGKILL');
      }
    }, 15_000);

    it('need an administrator when the check of the group gets no answer, and the log says why', async () => {
      await seedConversation();
      let probes = 0;
      const logged: Array<Record<string, unknown>> = [];
      const service = carryOver({
        timeouts: { killMs: 300 },
        logError: (context) => logged.push(context),
        runAsUserImpl: (opts) => {
          if (opts.command.includes('kill -s 0')) probes += 1;
          return refusingProbe(opts);
        },
      });

      expect(await failure(carry([agent()], service))).toContain('could not be confirmed to have ended');

      // Asked again within the bound.
      expect(probes).toBeGreaterThan(2);
      const groups = (await manifest().readCopyRecords(SESSION)).flatMap((record) =>
        record.kind === 'copy-started' ? [record.pgid!] : [],
      );
      expect(await Bun.file(markerPath()).json()).toEqual({ pgids: groups });
      expect(logged[0]).toMatchObject({
        pgids: groups,
        reasons: groups.map(() => 'the check did not run (exit code 1: a password is required)'),
      });
    }, 15_000);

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

    it('refuse, saying why and marking nothing, while they cannot be checked', async () => {
      await leftover([{ side: 'extract', ...(await gone()) }]);

      await expectRefused(NOT_CHECKED, carryOver({ runAsUserImpl: refusingProbe }));

      expect(await Bun.file(markerPath()).exists()).toBe(false);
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

    for (const [missing, recordedGroup] of [
      ['with a start that names no group', true],
      ['with only the record written before the group was known', false],
    ] as const) {
      it(`recorded ${missing} need an administrator, who removes the marker file`, async () => {
        await leftover([{ side: 'extract' }], recordedGroup);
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

    it('say that handing over to an administrator was not recorded, and record it at a later attempt', async () => {
      await leftover([{ side: 'extract' }]);
      let failures = 1;
      class Unrecordable extends ConversionManifestStore {
        override append(entries: Parameters<ConversionManifestStore['append']>[0]): Promise<void> {
          const [first] = entries;
          if (first && 'kind' in first && first.kind === 'copy-handed-over' && failures-- > 0) {
            return Promise.reject(new Error('disk full'));
          }
          return super.append(entries);
        }
      }
      const service = carryOver({ manifest: new Unrecordable(path.dirname(manifest().pathOf(SESSION))), logError: () => {} });

      await expect(carry([agent()], service)).rejects.toThrow('could not be recorded');
      await expect(carry([agent()], service)).rejects.toThrow(ADMINISTRATOR);
      await rm(markerPath());

      await expectCleanedAndCarried();
    });

    it('count as started though a later line was cut short', async () => {
      await leftover([{ side: 'extract', ...(await alive()) }]);
      await appendFile(manifest().pathOf(SESSION), '{"kind":"copy-ended","sessionId":"sess');

      await expectRefused(STILL_COPYING);
    });
  });

  describe('a staging directory that cannot be removed', () => {
    it('keeps the manifest, which names it', async () => {
      await seedConversation();
      const service = carryOver({
        runAsUserImpl: (opts) =>
          homes.runAsUserImpl(
            opts.command.includes('for s in ') ? { ...opts, command: `rm() { return 1; }\n${opts.command}` } : opts,
          ),
      });
      const carried = await carry([agent()], service);
      const listed = await manifest().read(SESSION);

      await carried.keep();

      expect(await manifest().read(SESSION)).toEqual(listed);
      expect(await homes.files(TO)).toEqual(expect.arrayContaining(conversationFiles()));
    });
  });

  it('does not take a shell snapshot of another source directory for the one already copied', async () => {
    await seedConversation();
    const otherHome = homes.homeOf('carol');
    await homes.write(
      'carol',
      transcriptPathOf(NEXT_ID),
      transcriptLine(NEXT_ID, { message: { role: 'user', content: `see ${otherHome}/${SNAPSHOT}` } }) + '\n',
    );
    await homes.write('carol', SNAPSHOT, 'alias other=1', '644');
    const workers = [agent(), embedded({ sdkSessionId: NEXT_ID })];

    const carrying = carryOver().carry({
      sessionId: SESSION,
      workers,
      fromUsername: FROM,
      toUsername: TO,
      cwd: '/wt/feature',
      directories: { terminal: directories().terminal, 'claude-sdk': { from: otherHome, to: homes.homeOf(TO) } },
      isOwnedByPreviousOwner: async () => true,
      resolvedSince: Date.parse('2027-01-01T00:00:00.000Z'),
      resolvedUntil: Date.parse('2027-01-02T00:00:00.000Z'),
    });

    expect(await failure(carrying)).toContain(`already has ${SNAPSHOT}, which is not overwritten`);
    expect(await homes.files(TO)).toEqual([]);
  });

  describe('a removal that cannot list what it staged', () => {
    /** `find` fails in the removal script only. */
    const failingFind: typeof homes.runAsUserImpl = (opts) =>
      homes.runAsUserImpl(
        isRemovalScript(opts.command) ? { ...opts, command: `find() { return 1; }\n${opts.command}` } : opts,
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
          homes.runAsUserImpl(isRemovalScript(opts.command) ? { ...opts, command: 'exit 9' } : opts),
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
          homes.spawnAsUserImpl(opts.command.includes('-xpf') ? running(opts, 'exec sleep 30') : opts),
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
      // Cut off mid-line: installed, and then the verification fails.
      await homes.write(FROM, transcriptPathOf(ID), `${transcriptLine(ID)}\n{"type":"user","sess`);
      const seen: string[] = [];
      const service = carryOver({ timeouts, runAsUserImpl: hangingRun('rm -f -- ', seen) });

      expect(await failure(carry([agent()], service))).toContain('last line is not a complete entry');

      expect(seen).toHaveLength(1);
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
              opts.command.includes(marker) ? running(opts, `sleep 30 & echo $! > '${pidFile}'; wait`) : opts,
            ),
        });

        expect(await failure(carry([agent()], service))).toContain('could not be copied to the shared account (timed out)');

        expect(await isRunning(Number((await Bun.file(pidFile).text()).trim()))).toBe(false);
        expect(await homes.files(TO)).toEqual([]);
      }, 10_000);
    }

    /**
     * Makes the extracting side of a matching spawn a process nothing stops,
     * and adds its group to `spared`.
     */
    function stubborn(
      spared: number[],
      matches: (command: string) => boolean = (command) => command.includes('-xpf -'),
    ): typeof homes.spawnAsUserImpl {
      return (opts) => {
        if (!matches(opts.command)) return homes.spawnAsUserImpl(opts);
        const child = homes.spawnAsUserImpl(running(opts, 'exec sleep 30'));
        spared.push(child.subprocess.pid);
        child.subprocess.kill = () => {};
        return child;
      };
    }

    const groups: number[] = [];
    afterEach(() => killGroups(groups));

    it('leaves the files in place when a copy process cannot be confirmed to have ended', async () => {
      await seedConversation();
      const scripts: string[] = [];
      const spare = sparing(groups);
      const service = carryOver({
        timeouts: { ...timeouts, killMs: 100 },
        spawnAsUserImpl: stubborn(groups),
        runAsUserImpl: (opts) => {
          scripts.push(opts.command);
          return spare(opts);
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
      const scripts: string[] = [];
      const spare = sparing(groups);
      const run: typeof homes.runAsUserImpl = (opts) => {
        scripts.push(opts.command);
        return spare(opts);
      };
      const stuck = carryOver({
        timeouts: { ...timeouts, killMs: 100 },
        runAsUserImpl: run,
        logError: (context) => logged.push(context),
        // The second worker's extraction.
        spawnAsUserImpl: stubborn(groups, (command) => command.includes('-xpf -') && command.includes(NEXT_ID)),
      });
      const workers = [agent({ liveSessionId: ID }), agent({ id: 'w2', sdkSessionId: NEXT_ID, liveSessionId: NEXT_ID })];

      expect(await failure(carry(workers, stuck))).toContain('left in place');
      const installed = await homes.files(TO);
      expect(installed).toContain(transcriptPathOf(ID));
      const recorded = await manifest().read(SESSION);
      const copies = await manifest().readCopyRecords(SESSION);
      const markerPath = manifest().stopMarkerPathOf(SESSION);
      expect(await Bun.file(markerPath).json()).toEqual({ pgids: groups });
      // Both copies: both sides started; the hung one has no end.
      expect(copies.filter((record) => record.kind === 'copy-started')).toHaveLength(4);
      expect(copies.filter((record) => record.kind === 'copy-ended')).toHaveLength(3);
      const manifestPath = manifest().pathOf(SESSION);
      expect(logged).toEqual([{ sessionId: SESSION, manifestPath, markerPath, pgids: groups, reasons: ['it is still running'] }]);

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

    it('logs a marker file that cannot be written, and then judges the copy by its group', async () => {
      await seedConversation();
      const logged: string[] = [];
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
        runAsUserImpl: sparing(groups),
        spawnAsUserImpl: stubborn(groups),
      });

      expect(await failure(carry([agent({ liveSessionId: ID })], stuck))).toContain('left in place');

      expect(logged).toContain('Could not record a copy process that was not confirmed to have ended');
      expect(await Bun.file(manifest().stopMarkerPathOf(SESSION)).exists()).toBe(false);
      // Once the group is gone, that is all there is to go by.
      killGroups(groups);
      await Bun.sleep(100);
      expect((await carryKept([agent({ liveSessionId: ID })])).sdkSessionIds.get('w1')).toBe(ID);
    }, 10_000);

    for (const kind of ['copy-spawning', 'copy-started'] as const) {
      for (const side of ['archive', 'extract'] as const) {
        it(`gives up on a copy whose ${kind} record of the ${side} side is not written in time, and the late write harms nothing`, async () => {
          await seedConversation();
          let release = () => {};
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          let late: Promise<void> | undefined;
          class Stalled extends ConversionManifestStore {
            override append(entries: Parameters<ConversionManifestStore['append']>[0]): Promise<void> {
              const [first] = entries;
              if (first && 'kind' in first && first.kind === kind && first.side === side) {
                late = held.then(() => super.append(entries));
                return late;
              }
              return super.append(entries);
            }
          }
          const spawnedSides: string[] = [];
          const service = carryOver({
            timeouts: { ...timeouts, copyMs: 300, killMs: 1_000 },
            manifest: new Stalled(path.dirname(manifest().pathOf(SESSION))),
            spawnAsUserImpl: (opts) => {
              spawnedSides.push(opts.command.includes('-xpf -') ? 'extract' : 'archive');
              return homes.spawnAsUserImpl(opts);
            },
          });

          expect(await failure(carry([agent()], service))).toContain('timed out');
          release();
          await late;
          await Bun.sleep(100);

          // A side is spawned only after the record that announces it.
          const sides = ['archive', 'extract'];
          expect(spawnedSides).toEqual(sides.slice(0, sides.indexOf(side) + (kind === 'copy-started' ? 1 : 0)));
          expect(await homes.files(TO)).toEqual([]);
          expect(await Bun.file(manifest().stopMarkerPathOf(SESSION)).exists()).toBe(false);
          expect((await carryKept([agent()])).sdkSessionIds.get('w1')).toBe(ID);
          expect(await homes.files(TO)).toEqual(conversationFiles());
        }, 10_000);
      }
    }

    it("stops a timed-out copy's group as the account it runs as", async () => {
      await seedConversation();
      const kills: Array<{ username: string | null | undefined; command: string }> = [];
      const leaders: number[] = [];
      const service = carryOver({
        timeouts,
        spawnAsUserImpl: (opts) => {
          const hang = opts.command.includes('-xpf -');
          const child = homes.spawnAsUserImpl(hang ? running(opts, 'sleep 30 & wait') : opts);
          if (hang) leaders.push(child.subprocess.pid);
          return child;
        },
        runAsUserImpl: (opts) => {
          if (opts.command.startsWith('kill -s KILL')) kills.push({ username: opts.username, command: opts.command });
          return homes.runAsUserImpl(opts);
        },
      });

      expect(await failure(carry([agent()], service))).toContain('timed out');

      expect(kills).toContainEqual({ username: TO, command: `kill -s KILL -- -${leaders[0]}` });
    }, 10_000);
  });
});
