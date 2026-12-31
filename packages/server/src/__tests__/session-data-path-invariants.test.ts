/**
 * Grep-based invariants for the session-data-path refactor.
 * See docs/design/session-data-path.md §"Call-site coverage (grep-based invariants)".
 *
 * These tests scan production source to detect regressions to the old
 * silent-fallback pattern:
 *   - `new SessionDataPathResolver()` without a baseDir (the constructor takes `(baseDir, trustedRoot)`, both required)
 *   - `repositoryName` field in job-payload literals (new payloads use `{scope, slug}`)
 */
import { describe, it, expect } from 'bun:test';
import { readServerSourceFiles } from './utils/server-source-files.js';

describe('session-data-path invariants (grep-based)', () => {
  it('no production file constructs SessionDataPathResolver without a baseDir argument', async () => {
    const files = await readServerSourceFiles(['services/session-manager.ts', 'jobs/handlers.ts']);
    const offenders: Array<{ file: string; line: number; text: string }> = [];
    // Non-global: `.test()` is stateless without the /g flag.
    const pattern = /new\s+SessionDataPathResolver\s*\(\s*\)/;

    for (const { path: file, text: content } of files) {
      if (!pattern.test(content)) {
        continue;
      }
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (pattern.test(lines[i])) {
          offenders.push({ file, line: i + 1, text: lines[i].trim() });
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it('no cleanup job payload (production) writes a repositoryName field for path purposes', async () => {
    const files = await readServerSourceFiles(['jobs/job-types.ts', 'jobs/handlers.ts']);
    // Scope the invariant to the directories where cleanup job payloads are
    // defined and consumed. A blanket grep for `repositoryName:` produces
    // false positives — `repositoryName` is a legitimate field on Session
    // and on inbound webhook events, neither of which has anything to do
    // with the session-data-path refactor.
    const jobFiles = files.filter(
      ({ path }) => path.startsWith('jobs/') || path.includes('/jobs/') || path === 'job-types.ts' || path.endsWith('/job-types.ts')
    );
    const offenders: Array<{ file: string; line: number; text: string }> = [];
    const pattern = /repositoryName\s*:/;

    for (const { path: file, text: content } of jobFiles) {
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (pattern.test(lines[i])) {
          offenders.push({ file, line: i + 1, text: lines[i].trim() });
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
