/**
 * Runtime flags for the Bun we start for a session. Such a process also starts
 * with `/` as its working directory.
 * - `--config=/dev/null`: no bunfig file is read.
 * - `--no-env-file`: no env file is loaded.
 * - `--no-install`: Bun does not fetch a missing package while running.
 */
export const SESSION_BUN_FLAGS = ['--config=/dev/null', '--no-env-file', '--no-install'] as const;
