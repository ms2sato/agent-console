/**
 * The shared settings parser carries a copy of the sandbox runtime's own
 * glob-character check (the shared package is bundled for the browser and the
 * function is not part of the runtime's public API). This compares the two, so
 * an upgrade that changes the definition is noticed.
 */
import { describe, it, expect } from 'bun:test';
import { containsGlobChars } from '@agent-console/shared';

async function loadAsrtContainsGlobChars(): Promise<(pathPattern: string) => boolean> {
  const REDERIVE =
    "Cannot load containsGlobChars from the sandbox runtime; re-derive the copy in packages/shared's " +
    'embedded-agent-sandbox-settings.ts from the installed version';
  let loaded: { containsGlobChars?: unknown };
  try {
    loaded = await import('@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js');
  } catch (error) {
    throw new Error(`${REDERIVE}: ${String(error)}`);
  }
  if (typeof loaded.containsGlobChars !== 'function') throw new Error(REDERIVE);
  return loaded.containsGlobChars as (pathPattern: string) => boolean;
}

const INPUTS = [
  '*', '?', '[', ']', '{', '}',
  '\\*', '\\?', '\\[', '\\]', '\\{', '\\}',
  '', '/plain/path', '~/plain',
  '/a[1]/b', '/a{x,y}', '/a}', '/a?', '/a/*', '/a/**',
];

describe('glob-character definition', () => {
  it.each(INPUTS)('agrees with the sandbox runtime for %j', async (input) => {
    const asrtContainsGlobChars = await loadAsrtContainsGlobChars();
    expect(containsGlobChars(input)).toBe(asrtContainsGlobChars(input));
  });
});
