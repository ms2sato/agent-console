import { describe, it, expect, beforeEach, afterAll, afterEach } from 'bun:test';
import { readElevatedShellText } from '../../__tests__/utils/elevated-preamble.js';
import * as os from 'node:os';
import type { AgentDefinition } from '@agent-console/shared';
import { extractPromptFromSpawnCommand } from '../../__tests__/utils/extract-prompt-from-command.js';
import { mockGit, resetGitMocks } from '../../__tests__/utils/mock-git-helper.js';

// Mock Bun.spawn for agent command execution
let mockSpawnResult = {
  exited: Promise.resolve(0),
  stdout: new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('A test repository description.'));
      controller.close();
    },
  }),
  stderr: new ReadableStream({
    start(controller) {
      controller.close();
    },
  }),
  kill: () => {},
};

const originalBunSpawn = Bun.spawn;
let spawnCalls: Array<{ args: string[]; options: Record<string, unknown> }> = [];

// Mock Bun.file for README reading
// We must preserve the original Bun.file for internal usage (e.g., Pino/sonic-boom)
// and only intercept calls for paths under our mock repository.
const originalBunFile = Bun.file.bind(Bun);
let mockFileContents: Map<string, string> = new Map();

const mockAgent: AgentDefinition = {
  id: 'test-agent',
  name: 'Test Agent',
  commandTemplate: 'test-cli {{prompt}}',
  headlessTemplate: 'test-cli -p --format text {{prompt}}',
  isBuiltIn: false,
  createdAt: new Date().toISOString(),
  capabilities: {
    supportsContinue: false,
    supportsHeadlessMode: true,
    supportsActivityDetection: false,
  },
};

const mockAgentWithoutHeadless: AgentDefinition = {
  id: 'no-headless-agent',
  name: 'No Headless Agent',
  commandTemplate: 'no-headless-cli {{prompt}}',
  isBuiltIn: false,
  createdAt: new Date().toISOString(),
  capabilities: {
    supportsContinue: false,
    supportsHeadlessMode: false,
    supportsActivityDetection: false,
  },
};

let importCounter = 0;

const originalAuthMode = process.env.AUTH_MODE;

describe('repository-description-generator', () => {
  beforeEach(() => {
    spawnCalls = [];
    mockFileContents = new Map();
    // Default to single-user mode for the existing test set; the
    // multi-user tests below set AUTH_MODE explicitly and rely on
    // afterEach to restore the original value.
    delete process.env.AUTH_MODE;

    // Reset mock spawn result
    mockSpawnResult = {
      exited: Promise.resolve(0),
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('A test repository description.'));
          controller.close();
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      kill: () => {},
    };

    // Mock Bun.spawn
    (Bun as { spawn: typeof Bun.spawn }).spawn = ((args: string[], options?: Record<string, unknown>) => {
      // The runAsUser timeout path snapshots the process tree through `ps`
      // (lib/process-tree.ts). Answer it with an empty, already-exited table
      // so it never waits on the agent command's mocked process.
      if (args[0] === 'ps') {
        return {
          exited: Promise.resolve(0),
          stdout: new Response('  PID  PPID\n').body,
          stderr: null,
          kill: () => {},
        };
      }
      spawnCalls.push({ args, options: options || {} });
      return mockSpawnResult;
    }) as typeof Bun.spawn;

    // Mock Bun.file - only intercept calls for mock repository paths,
    // delegate all other calls to the original to avoid breaking Pino/sonic-boom
    (Bun as { file: typeof Bun.file }).file = ((...args: unknown[]) => {
      const filePath = args[0] as string;
      if (typeof filePath === 'string' && mockFileContents.has(filePath)) {
        return {
          text: () => Promise.resolve(mockFileContents.get(filePath)!),
        } as ReturnType<typeof Bun.file>;
      }
      if (typeof filePath === 'string' && filePath.startsWith('/repo/')) {
        return {
          text: () => Promise.reject(new Error(`File not found: ${filePath}`)),
        } as ReturnType<typeof Bun.file>;
      }
      return originalBunFile(...(args as Parameters<typeof Bun.file>));
    }) as typeof Bun.file;
  });

  afterEach(() => {
    if (originalAuthMode === undefined) {
      delete process.env.AUTH_MODE;
    } else {
      process.env.AUTH_MODE = originalAuthMode;
    }
  });

  // Restore originals after all tests
  afterAll(() => {
    (Bun as { spawn: typeof Bun.spawn }).spawn = originalBunSpawn;
    (Bun as { file: typeof Bun.file }).file = originalBunFile;
  });

  // Helper to get fresh module instance
  async function getModule() {
    return import(`../repository-description-generator.js?v=${++importCounter}`);
  }

  // Helper to set mock spawn result
  function setMockSpawnResult(stdout: string, exitCode = 0, stderr = '') {
    mockSpawnResult = {
      exited: Promise.resolve(exitCode),
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(stdout));
          controller.close();
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(stderr));
          controller.close();
        },
      }),
      kill: () => {},
    };
  }

  describe('generateRepositoryDescription', () => {
    it('should return description from plain text response', async () => {
      mockFileContents.set('/repo/README.md', '# My Project\n\nA great project.');
      setMockSpawnResult('A web application for managing AI agents.');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      expect(result.description).toBe('A web application for managing AI agents.');
      expect(result.error).toBeUndefined();

      // Verify spawn was called with shell command
      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0].args[0]).toBe('sh');
      expect(spawnCalls[0].args[1]).toBe('-c');
      expect(spawnCalls[0].args[2]).toContain('test-cli -p --format text');
    });

    it('passes a placeholder form in the README to the command unchanged', async () => {
      const text = 'Usage: {{other:x}} and {{cwd}}';
      mockFileContents.set('/repo/README.md', text);
      const { generateRepositoryDescription } = await getModule();

      await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      expect(extractPromptFromSpawnCommand(spawnCalls[0].args[2])).toContain(text);
    });

    it('returns an error without spawning when the cwd has a control character', async () => {
      mockFileContents.set('/repo/x\ny/README.md', '# Title');
      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo/x\ny',
        agent: { ...mockAgent, headlessTemplate: 'test-cli --dir {{cwd}} {{prompt}}' },
        requestUser: null,
      });

      expect(result.error).toContain('The value of cwd contains a control character');
      expect(spawnCalls).toHaveLength(0);
    });

    it('should return error if agent does not support headless mode', async () => {
      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgentWithoutHeadless,
        requestUser: null,
      });

      expect(result.description).toBeUndefined();
      expect(result.error).toContain('does not support headless mode');
    });

    it('should return error when no README is found', async () => {
      // No files mocked - all README candidates will fail
      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      expect(result.description).toBeUndefined();
      expect(result.error).toBe('No README file found in repository');
    });

    it('should try README candidates in order', async () => {
      // Only README.txt exists (not README.md or README)
      mockFileContents.set('/repo/README.txt', 'Plain text readme.');
      setMockSpawnResult('A plain text project.');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      expect(result.description).toBe('A plain text project.');
      expect(result.error).toBeUndefined();
    });

    it('should prefer README.md over other candidates', async () => {
      mockFileContents.set('/repo/README.md', '# Markdown README');
      mockFileContents.set('/repo/README', 'Plain README');
      setMockSpawnResult('A markdown project.');

      const { generateRepositoryDescription } = await getModule();

      await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      // Verify the prompt uses the README.md content. After Issue #851, the
      // prompt is embedded directly in the spawn command via shellEscape
      // (no longer indirected through env.__AGENT_PROMPT__).
      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).toContain('# Markdown README');
      expect(prompt).not.toContain('Plain README');
    });

    it('should truncate long README content', async () => {
      const longContent = 'x'.repeat(10000);
      mockFileContents.set('/repo/README.md', longContent);
      setMockSpawnResult('A large project.');

      const { generateRepositoryDescription } = await getModule();

      await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).toContain('...(truncated)');
      // The truncated content should be ~8000 chars, not 10000
      expect(prompt.length).toBeLessThan(10000);
    });

    it('should not truncate short README content', async () => {
      const shortContent = '# Short\n\nA short README.';
      mockFileContents.set('/repo/README.md', shortContent);
      setMockSpawnResult('A short project.');

      const { generateRepositoryDescription } = await getModule();

      await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).not.toContain('...(truncated)');
      expect(prompt).toContain(shortContent);
    });

    it('should return error when agent command fails', async () => {
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('', 1, 'command not found');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      expect(result.description).toBeUndefined();
      expect(result.error).toContain('Agent command failed');
    });

    it('should return error when agent returns empty response', async () => {
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('   ');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      expect(result.description).toBeUndefined();
      expect(result.error).toBe('Agent returned empty response');
    });

    it('should trim whitespace from response', async () => {
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('  A project description.  \n');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      expect(result.description).toBe('A project description.');
    });

    it('should pass prompt embedded in the spawn command (Issue #851)', async () => {
      mockFileContents.set('/repo/README.md', '# My Project');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();

      await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      // Verify the prompt is embedded in the spawn command (no longer via env).
      expect(spawnCalls.length).toBe(1);
      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).toContain('repository description generator');
      expect(prompt).toContain('# My Project');
      // env must NOT carry the prompt anymore.
      const options = spawnCalls[0].options as { env?: Record<string, string> };
      expect(options.env?.__AGENT_PROMPT__).toBeUndefined();
    });

    it('should include language instruction in prompt', async () => {
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();

      await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).toContain('same language as the README');
    });

    it('should include output format instruction in prompt', async () => {
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();

      await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).toContain('ONLY the description text');
    });

    it('should return error when agent has supportsHeadlessMode but no headlessTemplate', async () => {
      mockFileContents.set('/repo/README.md', '# Project');
      const agentMissingTemplate: AgentDefinition = {
        ...mockAgent,
        id: 'missing-template-agent',
        name: 'Missing Template Agent',
        headlessTemplate: undefined,
        capabilities: {
          ...mockAgent.capabilities,
          supportsHeadlessMode: true,
        },
      };

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: agentMissingTemplate,
        requestUser: null,
      });

      expect(result.description).toBeUndefined();
      expect(result.error).toContain('has no headless template configured');
    });

    it('should return timeout error when agent command times out', async () => {
      mockFileContents.set('/repo/README.md', '# Project');

      // Simulate a process that is killed by timeout (exit code != 0)
      // We capture the kill call and set up exited to resolve after kill
      let killCalled = false;
      let resolveExited: (value: number) => void;
      const exitedPromise = new Promise<number>((resolve) => {
        resolveExited = resolve;
      });

      mockSpawnResult = {
        exited: exitedPromise,
        stdout: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        stderr: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        kill: () => {
          killCalled = true;
          // Simulate the process exiting with non-zero after being killed
          resolveExited!(137);
        },
      };

      // Override setTimeout to fire the timeout callback immediately (with 0ms delay)
      // This avoids waiting 30 seconds in test while still exercising the timeout code path
      const originalSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((callback: () => void, _delay?: number) => {
        return originalSetTimeout(callback, 0);
      }) as typeof globalThis.setTimeout;

      try {
        const { generateRepositoryDescription } = await getModule();

        const result = await generateRepositoryDescription({
          repositoryPath: '/repo',
          agent: mockAgent,
          requestUser: null,
        });

        expect(killCalled).toBe(true);
        expect(result.description).toBeUndefined();
        expect(result.error).toContain('timed out');
        expect(result.error).toContain('30 seconds');
      } finally {
        globalThis.setTimeout = originalSetTimeout;
      }
    });

    it('should read README.rst as fallback', async () => {
      mockFileContents.set('/repo/README.rst', 'reStructuredText README');
      setMockSpawnResult('An rst project.');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: null,
      });

      expect(result.description).toBe('An rst project.');
    });

    // -- Privilege-elevation branch (Issue #835) --
    //
    // The runAsUser helper inspects AUTH_MODE + requestUser to decide whether
    // to elevate via sudo. These assertions exercise the resulting spawn argv
    // shape so a regression in routing back to the elevated branch fails the
    // test rather than only manifesting at runtime in multi-user deployments.

    it('AUTH_MODE=none: bypasses elevation even when requestUser is set', async () => {
      process.env.AUTH_MODE = 'none';
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: 'alice',
      });

      expect(result.error).toBeUndefined();
      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0].args[0]).toBe('sh');
      expect(spawnCalls[0].args[1]).toBe('-c');
      expect(spawnCalls[0].args[2]).toContain('test-cli -p --format text');
    });

    it('AUTH_MODE=multi-user with non-server requestUser: elevates via sudo as that user', async () => {
      process.env.AUTH_MODE = 'multi-user';
      const targetUser = `${os.userInfo().username}-someone-else`;
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: targetUser,
      });

      expect(result.error).toBeUndefined();
      expect(spawnCalls.length).toBe(1);
      // Elevated argv ends in `-i sh -c <boot>`; the shell text arrives on stdin.
      const args = spawnCalls[0].args;
      expect(args[0]).toBe('sudo');
      expect(args[1]).toBe('-u');
      expect(args[2]).toBe(targetUser);
      expect(args[3]).toBe('--preserve-env=FORCE_COLOR');
      expect(args[4]).toBe('-i');
      expect(args.slice(5, 7)).toEqual(['sh', '-c']);
      expect(args).toHaveLength(8);
      // `sudo -i` resets env + chdirs to target HOME, so cwd / env MUST be
      // written into the shell text. The inner shell should contain
      // the cd to the repo path, the env exports (`export K=v; <command>`
      // carrying TERM=dumb), and the agent command. After Issue #851, the
      // prompt is embedded directly into the agent command via shellEscape
      // (single-quoted literal), not exported as __AGENT_PROMPT__. The
      // env-var indirection is incompatible with `sudo -u <user> -i`'s
      // double-quote wrapping of the inner command, which would expand
      // "$__AGENT_PROMPT__" against the empty login-shell environment
      // before the inner shell sees it.
      const inner = readElevatedShellText(spawnCalls[0].options.stdin as Uint8Array);
      expect(inner).toContain("cd '/repo'");
      expect(inner).toMatch(/export\b[^;]*\bTERM='dumb'/);
      expect(inner).not.toContain('__AGENT_PROMPT__');
      expect(inner).toContain('test-cli -p --format text');
      // The prompt is now embedded as the last single-quoted segment of
      // the inner command (after the headless template's trailing
      // {{prompt}} placeholder).
      const prompt = extractPromptFromSpawnCommand(inner);
      expect(prompt).toContain('repository description generator');
      expect(prompt).toContain('# Project');
    });

    it('AUTH_MODE=multi-user with requestUser == server user: bypasses elevation', async () => {
      process.env.AUTH_MODE = 'multi-user';
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: os.userInfo().username,
      });

      expect(result.error).toBeUndefined();
      expect(spawnCalls.length).toBe(1);
      // Direct spawn, no sudo prefix.
      expect(spawnCalls[0].args[0]).toBe('sh');
      expect(spawnCalls[0].args[1]).toBe('-c');
      expect(spawnCalls[0].args[2]).toContain('test-cli -p --format text');
    });

    it('AUTH_MODE=multi-user with non-server requestUser: surfaces stderr when sudo exits non-zero', async () => {
      // Real-world failure shape: `claude` not on the elevated user's PATH.
      // The helper returns a non-zero exitCode and captured stderr; the
      // description generator surfaces it via the error path.
      process.env.AUTH_MODE = 'multi-user';
      mockFileContents.set('/repo/README.md', '# Project');
      setMockSpawnResult('', 127, 'sh: 1: claude: not found');

      const { generateRepositoryDescription } = await getModule();

      const result = await generateRepositoryDescription({
        repositoryPath: '/repo',
        agent: mockAgent,
        requestUser: `${os.userInfo().username}-someone-else`,
      });

      expect(result.description).toBeUndefined();
      expect(result.error).toContain('Agent command failed');
      expect(result.error).toContain('claude: not found');
    });
  });

  describe('README on a bare repository (read through git, not the file system)', () => {
    /** Scripted object store: `${ref}:${relPath}` -> content. */
    let objectStore: Map<string, string>;

    beforeEach(() => {
      resetGitMocks();
      objectStore = new Map();
      mockGit.resolveSourceReadRef.mockImplementation(async () => 'origin/main');
      mockGit.readRepoFileAtRef.mockImplementation(async (_repo: string, ref: string, rel: string) =>
        objectStore.get(`${ref}:${rel}`) ?? null,
      );
    });

    afterEach(() => {
      resetGitMocks();
    });

    function makeBare() {
      mockGit.resolveGitDir.mockImplementation(async (repoPath: string) => ({ gitDir: repoPath, bare: true }));
    }

    it('bare: reads the README through readRepoFileAtRef at the resolved ref', async () => {
      makeBare();
      objectStore.set('origin/main:README.md', '# Bare Project');
      setMockSpawnResult('A bare project.');

      const { generateRepositoryDescription } = await getModule();
      const result = await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      expect(result.description).toBe('A bare project.');
      expect(mockGit.readRepoFileAtRef).toHaveBeenCalledWith('/repo', 'origin/main', 'README.md');
      expect(extractPromptFromSpawnCommand(spawnCalls[0].args[2])).toContain('# Bare Project');
    });

    it('bare: candidate order is preserved and the first hit wins', async () => {
      makeBare();
      objectStore.set('origin/main:README', 'Plain README');
      objectStore.set('origin/main:README.txt', 'Text README');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();
      await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      const asked = mockGit.readRepoFileAtRef.mock.calls.map((c: unknown[]) => c[2]);
      expect(asked).toEqual(['README.md', 'README']);
      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).toContain('Plain README');
      expect(prompt).not.toContain('Text README');
    });

    it('bare: no candidate present -> the same no-README error, after trying all four', async () => {
      makeBare();

      const { generateRepositoryDescription } = await getModule();
      const result = await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      expect(result.description).toBeUndefined();
      expect(result.error).toBe('No README file found in repository');
      expect(mockGit.readRepoFileAtRef.mock.calls.map((c: unknown[]) => c[2])).toEqual([
        'README.md',
        'README',
        'README.txt',
        'README.rst',
      ]);
    });

    it('bare: an empty README is treated as no README (same as the working-tree path)', async () => {
      makeBare();
      objectStore.set('origin/main:README.md', '');

      const { generateRepositoryDescription } = await getModule();
      const result = await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      expect(result.error).toBe('No README file found in repository');
    });

    it('bare: a README file on the file system path is NOT consulted', async () => {
      makeBare();
      mockFileContents.set('/repo/README.md', '# From the file system');

      const { generateRepositoryDescription } = await getModule();
      const result = await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      expect(result.error).toBe('No README file found in repository');
    });

    it('non-bare control: reads the working tree and never asks the object store', async () => {
      // resolveGitDir default (no .git on disk) -> null -> working-tree arm.
      mockFileContents.set('/repo/README.md', '# From the file system');
      objectStore.set('origin/main:README.md', '# From the object store');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();
      await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      expect(mockGit.readRepoFileAtRef).not.toHaveBeenCalled();
      const prompt = extractPromptFromSpawnCommand(spawnCalls[0].args[2]);
      expect(prompt).toContain('# From the file system');
      expect(prompt).not.toContain('object store');
    });

    it('non-bare control: a non-bare resolveGitDir result also uses the working tree', async () => {
      mockGit.resolveGitDir.mockImplementation(async (repoPath: string) => ({ gitDir: `${repoPath}/.git`, bare: false }));
      mockFileContents.set('/repo/README.md', '# From the file system');
      setMockSpawnResult('A project.');

      const { generateRepositoryDescription } = await getModule();
      const result = await generateRepositoryDescription({ repositoryPath: '/repo', agent: mockAgent, requestUser: null });

      expect(result.description).toBe('A project.');
      expect(mockGit.readRepoFileAtRef).not.toHaveBeenCalled();
    });
  });
});
