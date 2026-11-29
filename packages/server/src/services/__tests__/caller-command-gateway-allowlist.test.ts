/**
 * Mechanical structural test (Issue #2333 A4): fails CI when a file outside
 * the caller-command gateway (`caller-command-execution.ts`) and this
 * allowlist calls one of the shell-spawn helpers directly. A new caller of
 * these helpers must either (a) route through the gateway, or (b) if it is
 * genuinely FIXED (per the "structural line" in Issue #2333: built entirely
 * from literals the server chose, or a caller-supplied value substituted as
 * a single `shellEscape`-quoted argument inside an admin-authored fixed
 * template), add itself to `ALLOWLIST` below with a one-line reason in the
 * SAME PR.
 *
 * Re-run the sweep yourself before trusting this list -- do not copy it from
 * a PR description, which may already be stale. The test below runs this
 * same sweep programmatically; the equivalent shell form is:
 *
 *   grep -rln "spawnAsUserFn(" --include="*.ts" packages/server/src | grep -v __tests__
 *   grep -rln "spawnAsUser(" --include="*.ts" packages/server/src | grep -v __tests__
 *   grep -rln "runAsUser(" --include="*.ts" packages/server/src | grep -v __tests__
 *   grep -rlF "Bun.spawn(['sh', '-c'" --include="*.ts" packages/server/src | grep -v __tests__
 *   grep -rlF 'Bun.spawn(["sh", "-c"' --include="*.ts" packages/server/src | grep -v __tests__
 */
import { describe, it, expect } from 'bun:test';
import * as path from 'node:path';

const SRC_ROOT = path.resolve(import.meta.dir, '..', '..');

/** Files expected to call one of the shell-spawn helpers directly, with why. */
const ALLOWLIST: Record<string, string> = {
  // The primitive itself; `spawnAsUser`/`runAsUser` are defined here.
  'privilege-elevation.ts': 'the primitive itself',
  // Fixed `bun <entry path>` launch of the embedded-agent loop; never caller-derived.
  'embedded-agent-worker-service.ts': 'fixed bun <entry> launch of the embedded-agent loop subprocess',
  // git clone/remote argv, fixed subcommands + validated path.
  'repository-manager.ts': 'git clone/remote argv, fixed subcommands + validated path',
  // git clone argv, fixed subcommand + validated path.
  'repository-clone-service.ts': 'git clone argv, fixed subcommand + validated path',
  // OTHER _runAsUser calls for git-as-user operations (worktree add/remove,
  // safe.directory bootstrap, template materialization) -- unrelated to
  // the hook-command path migrated to the gateway in this PR.
  'worktree-service.ts':
    'git-as-user operations (worktree add/remove, safe.directory bootstrap, template materialization), fixed argv',
  // headless agent template (`claude -p ...`) expanded via expandTemplate,
  // which shellEscapes every substitution as a single quoted argument --
  // the same "fixed template + escaped argument" shape as delegate_to_worktree.
  'session-metadata-suggester.ts':
    'headless agent template expanded via expandTemplate (shellEscape-quoted argument, not a caller-controlled structure)',
  // same expandTemplate shape as session-metadata-suggester.ts.
  'repository-description-generator.ts':
    'headless agent template expanded via expandTemplate (shellEscape-quoted argument, not a caller-controlled structure)',
  // fixed `test -d <shellEscape(cwd)>` cwd-availability probe.
  'user-mode.ts': 'fixed `test -d` cwd probe, shellEscape-quoted path argument',
  // fixed listing/read commands (find/cat) with shellEscape-quoted path arguments.
  'file-viewer-service.ts': 'fixed find/cat commands, shellEscape-quoted path arguments',
  // git subcommands, fixed argv + validated/escaped path arguments.
  'git.ts': 'git subcommand argv, fixed shape + validated/escaped arguments',
};

const EXEMPT_BASENAMES = new Set(['caller-command-execution.ts']);

// Plain substring checks, not word-boundary-restricted regexes: a call site
// may reach the primitive via `this.runAsUser(`, `deps.runAsUser(`,
// `this._runAsUser(`, or the bare module-level `runAsUser(` -- all of these
// contain the substring `runAsUser(`, which is exactly what should be
// caught. A type-only reference (`typeof runAsUser`, a parameter default
// `= spawnAsUser`) has no trailing `(` and never matches.
const PATTERNS = ['spawnAsUserFn(', 'spawnAsUser(', 'runAsUser(', "Bun.spawn(['sh', '-c'", 'Bun.spawn(["sh", "-c"'];

// `Bun.Glob` + `Bun.file()` (never `node:fs`) are used deliberately: this
// package's test suite runs its first `bun test` invocation under a
// process-global memfs mock of `node:fs`/`fs/promises` (see
// `.claude/rules/testing.md`'s real-fs-invocation discipline and
// `memfs-detection.ts`'s header), which is active for the rest of the
// process once any file in it loads `mock-fs-helper.ts`. `node:fs`'s
// `readdirSync`/`statSync`/`readFileSync` would silently scan the fake
// in-memory volume instead of this package's real, on-disk source tree.
// `Bun.Glob` and `Bun.file()` are native Bun bindings that read real disk
// regardless of that mock -- this test must see the real production tree.
async function sweep(): Promise<string[]> {
  const glob = new Bun.Glob('**/*.ts');
  const matched: string[] = [];
  for await (const relPath of glob.scan({ cwd: SRC_ROOT })) {
    if (relPath.includes('__tests__/') || relPath.endsWith('.test.ts')) continue;
    const basename = path.basename(relPath);
    if (EXEMPT_BASENAMES.has(basename)) continue;
    const content = await Bun.file(path.join(SRC_ROOT, relPath)).text();
    if (PATTERNS.some((pattern) => content.includes(pattern))) {
      matched.push(basename);
    }
  }
  return matched;
}

describe('caller-command gateway allowlist (Issue #2333)', () => {
  it('matches exactly the reviewed allowlist -- no file outside it calls a shell-spawn helper directly', async () => {
    const matched = await sweep();
    const allowlistedNames = new Set(Object.keys(ALLOWLIST));

    const unlisted = matched.filter((name) => !allowlistedNames.has(name));
    expect(
      unlisted,
      unlisted.length > 0
        ? `File(s) ${unlisted.join(', ')} call a shell-spawn helper (spawnAsUserFn/spawnAsUser/runAsUser/_runAsUser/Bun.spawn(['sh','-c'...)) ` +
          `directly, outside the caller-command gateway (packages/server/src/services/caller-command-execution.ts) and the ` +
          `reviewed allowlist in this test (Issue #2333). Route the new caller-derived command through ` +
          "spawnCallerCommand()/runCallerHookCommand(), OR, if the command is genuinely FIXED per Issue #2333's " +
          '"structural line" (built entirely from server-chosen literals, or a shellEscape-quoted argument inside a fixed ' +
          'admin-authored template), add it to this test\'s ALLOWLIST with a one-line reason.'
        : undefined,
    ).toEqual([]);
  });

  it('every allowlist entry still exists and actually matches the sweep (no stale entries silently hiding a real gap)', async () => {
    // This does NOT require pruning a removed match -- per the file's own
    // header, that is fine (the test only needs to catch NEW unlisted
    // matches). It does assert every entry is a real, current basename, so
    // a typo in ALLOWLIST cannot silently widen the allowlist to nothing.
    const matched = new Set(await sweep());
    for (const name of Object.keys(ALLOWLIST)) {
      expect(matched.has(name)).toBe(true);
    }
  });
});

// worktree-service.ts is allowlisted above for its OTHER, legitimately direct
// `this._runAsUser(` calls (git worktree add/remove, safe.directory
// bootstrap, template materialization). That file-level allowlisting means
// the sweep above cannot see a *new* direct shell-spawn call reintroduced
// specifically inside `executeHookCommand` -- the hook-command method that
// was migrated to route through the gateway's `runCallerHookCommand()`. The
// whole file already matches the allowlist regardless of what this one
// method does, so a regression inside it would pass the test above silently.
//
// This describe block pins that one method's own body, independent of the
// rest of the file.
describe('WorktreeService.executeHookCommand method body stays on the gateway', () => {
  const WORKTREE_SERVICE_PATH = path.join(SRC_ROOT, 'services', 'worktree-service.ts');

  /**
   * Extract the exact substring of a class method's body (the `{ ... }`
   * block), so assertions can examine only that method rather than the
   * whole file. The method's parameter list may itself contain object-type
   * literals with braces (e.g. `vars: { worktreeNum: number; ... }`), so the
   * body's opening brace is located AFTER the parameter list's own matching
   * close paren, not by naively finding the first `{` after the method name.
   */
  function extractMethodBody(content: string, methodNeedle: string): string {
    const nameIdx = content.indexOf(methodNeedle);
    if (nameIdx === -1) {
      throw new Error(`Method not found: ${methodNeedle}`);
    }
    const paramsOpenIdx = content.indexOf('(', nameIdx);
    if (paramsOpenIdx === -1) {
      throw new Error(`No parameter list found for: ${methodNeedle}`);
    }

    // Depth-count parens to find the parameter list's matching close paren.
    let parenDepth = 0;
    let paramsCloseIdx = -1;
    for (let i = paramsOpenIdx; i < content.length; i++) {
      if (content[i] === '(') parenDepth++;
      else if (content[i] === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          paramsCloseIdx = i;
          break;
        }
      }
    }
    if (paramsCloseIdx === -1) {
      throw new Error(`Unbalanced parameter list for: ${methodNeedle}`);
    }

    // The method body's opening brace is the first `{` after the parameter
    // list's close paren (skipping over the return-type annotation).
    const bodyOpenIdx = content.indexOf('{', paramsCloseIdx);
    if (bodyOpenIdx === -1) {
      throw new Error(`No method body found for: ${methodNeedle}`);
    }

    // Depth-count braces from the body's opening brace to its match.
    let braceDepth = 0;
    for (let i = bodyOpenIdx; i < content.length; i++) {
      if (content[i] === '{') braceDepth++;
      else if (content[i] === '}') {
        braceDepth--;
        if (braceDepth === 0) {
          return content.slice(bodyOpenIdx, i + 1);
        }
      }
    }
    throw new Error(`Unbalanced method body for: ${methodNeedle}`);
  }

  it('WorktreeService.executeHookCommand itself never calls a shell-spawn primitive directly -- it must delegate to runCallerHookCommand', async () => {
    const content = await Bun.file(WORKTREE_SERVICE_PATH).text();
    const body = extractMethodBody(content, 'async executeHookCommand(');

    for (const pattern of PATTERNS) {
      expect(
        body.includes(pattern),
        `executeHookCommand's own body contains "${pattern}" -- it must call runCallerHookCommand() instead of ` +
          'spawning a shell directly. The surrounding file-level allowlist above does not protect this one method, ' +
          "because the file is already allowlisted for its OTHER direct shell-spawn calls.",
      ).toBe(false);
    }

    expect(body.includes('runCallerHookCommand(')).toBe(true);
  });
});
