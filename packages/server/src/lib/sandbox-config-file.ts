/**
 * Per-command ASRT config file lifetime. One JSON file per
 * `spawnCallerCommand` call whose `context.sandboxConfig` resolves to
 * `{status: 'resolved', config: {enabled: true, ...}}`, read once by `srt`
 * at its own startup, deleted when the wrapped process exits. See
 * `docs/design/embedded-agent-os-sandbox.md`'s "The per-command config
 * file's lifetime" section for the full rationale (location, write/delete
 * discipline, known residue).
 *
 * Judgment call (not specified by the design doc, which names `Bun.write`):
 * this module writes via `fs/promises.writeFile` rather than `Bun.write`,
 * matching `lib/trusted-file-write.ts`'s established pattern for this exact
 * shape of session-data-adjacent file ("write a server-owned file under a
 * trusted root"). `Bun.write` always hits the real filesystem, bypassing
 * this codebase's memfs test mock (`mock-fs-helper.ts`) entirely, which
 * would force this module's unit tests into the real-fs second `bun test`
 * invocation (`.claude/rules/testing.md`) for a file that asserts nothing
 * Bun-binding-specific -- a plain JSON write/delete. `fs/promises.writeFile`
 * still satisfies `backend.md`'s "Async Over Sync" rule (it is async, not
 * `writeFileSync`), and taking the same single-writer path
 * `ensureTrustedDirChain` already walks with is consistent with the
 * sibling module's own choice.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { getConfigDir } from './config.js';
import { ensureTrustedDirChain, resolveAncestorContract } from './trusted-dir.js';
import { createLogger } from './logger.js';

const logger = createLogger('sandbox-config-file');

/** World-readable: the config file's content is a filesystem/network policy description, not a credential -- see the design doc's "Not secret" note. */
const SANDBOX_CONFIG_FILE_MODE = 0o644;

/**
 * The FIXED, shared parent directory every per-command sandbox config file
 * is written under -- `<AGENT_CONSOLE_HOME>/sandbox-configs/`. Exported
 * (Finding 3 / Overlay 4) so `caller-command-execution.ts`
 * can pass this same fixed path into `buildAsrtSandboxConfig` as
 * `sandboxConfigScratchDir`, BEFORE the file itself is written -- every
 * sandboxed command of this OS user then deny-writes this exact path,
 * closing the race where a sibling worker's own `allowWrite` happening to
 * cover this directory (or a broader ancestor of it) could overwrite
 * another call's in-flight config file. See
 * `embedded-agent-sandbox-hardening.ts`'s header comment for the full
 * mechanism.
 */
export function resolveSandboxConfigScratchDir(): string {
  return path.join(getConfigDir(), 'sandbox-configs');
}

/**
 * Writes `config` to a fresh, uniquely-named JSON file under
 * `<AGENT_CONSOLE_HOME>/sandbox-configs/`, creating the directory (via the
 * trusted-dir walker, rooted at `getConfigDir()`) if it does not already
 * exist. Returns the file's absolute path.
 */
export async function writeSandboxConfigFile(config: SandboxRuntimeConfig): Promise<string> {
  const configDir = getConfigDir();
  const dir = resolveSandboxConfigScratchDir();
  await ensureTrustedDirChain(configDir, dir, resolveAncestorContract());
  const filePath = path.join(dir, `${randomUUID()}.json`);
  await fs.writeFile(filePath, JSON.stringify(config), { mode: SANDBOX_CONFIG_FILE_MODE });
  return filePath;
}

/**
 * Best-effort delete of a per-command config file. Never throws: a failed
 * delete leaves one small JSON file behind (see the design doc's "Known
 * residue" note), which is strictly better than crashing an otherwise-
 * successful command's cleanup path.
 */
export async function deleteSandboxConfigFileSafely(filePath: string): Promise<void> {
  try {
    await fs.rm(filePath, { force: true });
  } catch (err) {
    logger.warn({ err, filePath }, 'Failed to delete per-command sandbox config file');
  }
}
