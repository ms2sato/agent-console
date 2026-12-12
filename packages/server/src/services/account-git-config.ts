/**
 * Every write the server makes to an OS account's global git config goes
 * through here. git locks the file for a write and refuses a second writer
 * instead of waiting, so the writes of one account take turns.
 */

import type { RunAsUserResult } from './privilege-elevation.js';

const LOCK_RETRIES = 3;
const LOCK_RETRY_DELAY_MS = 100;

/** git's refusal when another writer holds the config file's lock. Its command must run under `LC_ALL=C`. */
const CONFIG_LOCKED = /could not lock config file .*: File exists/;

/** The last write queued per OS account, which never rejects. */
const accountTurns = new Map<string, Promise<void>>();

/** Runs `step` after every earlier one for the same account, whether or not they failed. */
function inTurnFor<T>(username: string, step: () => Promise<T>): Promise<T> {
  const result = (accountTurns.get(username) ?? Promise.resolve()).then(step);
  const turn: Promise<void> = result
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (accountTurns.get(username) === turn) accountTurns.delete(username);
    });
  accountTurns.set(username, turn);
  return result;
}

/**
 * Run `write` in `username`'s turn, and again while git finds the config file
 * locked: a process outside the server, such as the account's own git, can hold
 * that lock. What `write` returns or throws is passed on unchanged.
 */
export function writeAccountGitConfig(
  username: string,
  write: () => Promise<RunAsUserResult>,
): Promise<RunAsUserResult> {
  return inTurnFor(username, async () => {
    let result = await write();
    // A write that timed out is not tried again: its output is partial, and its caller must hear of it.
    for (let retry = 1; retry <= LOCK_RETRIES && !result.timedOut && CONFIG_LOCKED.test(result.stderr); retry++) {
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_DELAY_MS));
      result = await write();
    }
    return result;
  });
}
