/**
 * Environment variables that relocate which repository / worktree / index a
 * `git` invocation operates on, independent of its `cwd` argument. A git
 * spawn that merely inherits the parent process's full environment (the
 * common Bun/Node default when no `env` option is passed at all) silently
 * honors any of these if they happen to be set for an unrelated reason,
 * resolving against whatever they point at instead of the caller's intended
 * `cwd`-rooted repository.
 *
 * Single writer of this key set (#2364): any non-elevated `git` spawn that
 * resolves a repository's identity from `cwd` (git-common-dir / git-dir /
 * worktree top level, in particular) should strip these keys from whatever
 * base environment it passes through, keeping everything else (`PATH`,
 * locale overrides, etc.) untouched. Two consumers land in the same PR that
 * introduces this constant: `packages/server/src/lib/git.ts`'s `gitExec`
 * (the shared non-elevated git helper, used server-wide) and
 * `packages/embedded-agent/src/sandbox-options-builder.ts`'s
 * `defaultGitRevParse` (the claude-sdk subprocess's own git-dir resolution,
 * which cannot import server code across the package boundary and reaches
 * this constant via `packages/shared` instead). A future THIRD consumer
 * should import from here rather than hand-rolling its own list.
 */
export const GIT_LOCATION_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_CEILING_DIRECTORIES',
] as const;

export type GitLocationEnvVar = (typeof GIT_LOCATION_ENV_VARS)[number];
