import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The verification image installs one Claude Code CLI, pinned by version and
// SHA256 in docker/claude-sha256.txt and fetched by docker/fetch-claude.sh.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const registryLines = read('docker/claude-sha256.txt')
  .split('\n')
  .filter((l) => l.trim() !== '' && !l.startsWith('#'))
  .map((l) => l.trim().split(/\s+/));

describe('the Claude Code CLI pin', () => {
  it('lists one version, for x64 and aarch64, with a sha256 each', () => {
    // fetch-claude.sh takes the version from the first row of exactly three fields.
    for (const row of registryLines) expect(row).toHaveLength(3);
    const versions = new Set(registryLines.map(([v]) => v));
    expect(versions.size).toBe(1);
    expect([...versions][0]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(registryLines.map(([, a]) => a).sort()).toEqual(['aarch64', 'x64']);
    for (const [, , sha] of registryLines) expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });

  it('docker/Dockerfile installs the CLI only through fetch-claude.sh, checks its version and keeps it off PATH', () => {
    const text = read('docker/Dockerfile')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#'))
      .join('\n');
    expect(text).toMatch(/RUN sh \/tmp\/fetch-claude\.sh \/tmp\/claude-sha256\.txt \/out$/m);
    // What the image runs is what that stage verified, not a binary from elsewhere.
    expect(text).toMatch(/^COPY --from=claude-fetch \/out\/claude \/out\/claude-version \/opt\/claude-cli\/$/m);
    expect(text.match(/^COPY [^\n]*\/opt\/claude-cli[^\n]*$/gm)).toHaveLength(1);
    expect(text).toContain('test "$(/opt/claude-cli/claude --version | cut -d\' \' -f1)" = "$(cat /opt/claude-cli/claude-version)"');
    expect(text).not.toMatch(/claude\.ai\/install|npm install.*claude/);
    expect(text).not.toMatch(/PATH=[^\n]*claude-cli/);
  });
});

describe('docker/fetch-claude.sh', () => {
  const BINARY = 'fake claude binary\n';
  const SHA = new Bun.CryptoHasher('sha256').update(BINARY).digest('hex');
  let work;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'fetch-claude-test-'));
    for (const platform of ['linux-x64', 'linux-arm64']) {
      mkdirSync(join(work, 'releases', '9.9.9', platform), { recursive: true });
      writeFileSync(join(work, 'releases', '9.9.9', platform, 'claude'), BINARY);
    }
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  function fetch(registry, arch = 'x86_64') {
    writeFileSync(join(work, 'registry.txt'), registry);
    const result = Bun.spawnSync(['sh', join(ROOT, 'docker', 'fetch-claude.sh'), join(work, 'registry.txt'), join(work, 'out')], {
      env: { ...process.env, CLAUDE_DOWNLOAD_BASE_URL: pathToFileURL(join(work, 'releases')).href, CLAUDE_FETCH_ARCH: arch },
    });
    return { code: result.exitCode, stderr: result.stderr.toString(), installed: existsSync(join(work, 'out', 'claude')) };
  }

  it.each([
    ['x86_64', 'x64'],
    ['aarch64', 'aarch64'],
    ['arm64', 'aarch64'],
  ])('installs the verified binary on %s', (machine, arch) => {
    const result = fetch(`# comment\n9.9.9 ${arch} ${SHA}\n`, machine);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(readFileSync(join(work, 'out', 'claude'), 'utf8')).toBe(BINARY);
    expect(statSync(join(work, 'out', 'claude')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(work, 'out', 'claude-version'), 'utf8')).toBe('9.9.9\n');
  });

  it('refuses a binary whose hash does not match, installing nothing', () => {
    const result = fetch(`9.9.9 x64 ${'0'.repeat(64)}\n`);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('SHA256 mismatch');
    expect(result.installed).toBe(false);
  });

  it('refuses a registry with two entries for one architecture, even when one of them matches', () => {
    const result = fetch(`9.9.9 x64 ${'0'.repeat(64)}\n9.9.9 x64 ${SHA}\n`);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('duplicate entry');
    expect(result.installed).toBe(false);
  });

  it('refuses an architecture the registry does not list, and one it does not know', () => {
    expect(fetch(`9.9.9 x64 ${SHA}\n`, 'aarch64').stderr).toContain('no entry');
    expect(fetch(`9.9.9 x64 ${SHA}\n`, 'riscv64').stderr).toContain('unsupported architecture');
    expect(existsSync(join(work, 'out', 'claude'))).toBe(false);
  });
});
