import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { buildEmbeddedAgentLoopCommand } from '../embedded-agent-loop-command.js';

const FLAGS = "'--config=/dev/null' '--no-env-file' '--no-install'";

describe('buildEmbeddedAgentLoopCommand', () => {
  it('places the session bun flags before the entry', () => {
    expect(buildEmbeddedAgentLoopCommand('/usr/local/bin/bun', '/opt/app/embedded-agent.js')).toBe(
      `'/usr/local/bin/bun' ${FLAGS} '/opt/app/embedded-agent.js'`,
    );
  });

  it('escapes each argument and keeps them after the entry', () => {
    expect(buildEmbeddedAgentLoopCommand('bun', "/a b/entry's.js", ['--probe-session', 'id', '/w t'])).toBe(
      `'bun' ${FLAGS} '/a b/entry'\\''s.js' '--probe-session' 'id' '/w t'`,
    );
  });
});

// Real processes and real files, made through `sh` so that the suite's
// in-memory filesystem has no part in it.
describe('a relative bun or entry path, run from `/` as the loop is', () => {
  let sessionDir: string;

  const sh = (command: string, cwd: string) => Bun.spawnSync(['sh', '-c', command], { cwd });
  const entryRan = () => sh('test -e ran', sessionDir).exitCode === 0;

  beforeEach(() => {
    sessionDir = Bun.spawnSync(['mktemp', '-d']).stdout.toString().trim();
    const setup = sh(
      `mkdir bin app && ln -s "${process.execPath}" bin/bun && ` +
        `printf '%s' 'require("node:fs").writeFileSync("${sessionDir}/ran", "")' > app/entry.js`,
      sessionDir,
    );
    expect(setup.exitCode).toBe(0);
  });

  afterEach(() => {
    Bun.spawnSync(['rm', '-rf', sessionDir]);
  });

  it.each([
    ['entry', () => buildEmbeddedAgentLoopCommand(process.execPath, 'app/entry.js'), 'Module not found'],
    ['bun', () => buildEmbeddedAgentLoopCommand('bin/bun', `${sessionDir}/app/entry.js`), 'not found'],
  ])('fails with an error and runs nothing for a relative %s path', (_which, build, error) => {
    const fromRoot = sh(build(), '/');

    expect(fromRoot.exitCode).not.toBe(0);
    expect(fromRoot.stderr.toString()).toContain(error);
    expect(entryRan()).toBe(false);

    // Control: the same command does run from the directory holding the files.
    expect(sh(build(), sessionDir).exitCode).toBe(0);
    expect(entryRan()).toBe(true);
  });
});
