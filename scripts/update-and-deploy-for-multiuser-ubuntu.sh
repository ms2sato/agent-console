#!/usr/bin/env bash
#
# Update-and-deploy Agent Console in multi-user mode on Ubuntu / Debian.
#
# Counterpart to scripts/setup-multiuser-for-ubuntu.sh: setup performs the
# one-shot bootstrap, this script performs the iterative redeploy after
# source updates (the typical orchestrator-driven update cycle).
#
# Steps:
#   1. Pre-check: resolve the commit to deploy ONCE -- AGENT_CONSOLE_DEPLOY_SHA
#      when set, else origin/main of the source repo -- and fail with exit 1
#      before anything is built if it does not resolve to a commit in the
#      source repo. Print the SHA and its subject so the operator confirms
#      the build will use the intended commit. This script does NOT fetch:
#      the operator runs `git -C <source-repo> fetch origin` first. Every
#      later step builds that one SHA, so the deployed-commit marker (step 5)
#      records exactly what was built and copied.
#   2. `git archive` that SHA into a fresh per-deploy build directory under
#      the data root (removed on every exit path, and explicitly before the
#      V0 data-root-ownership check), then bun install --frozen-lockfile
#      there so build tooling is present.
#   3. NODE_ENV=production bun run build @ build dir.
#   4. rsync build dir -> deploy target (excludes node_modules + .git).
#   5. Write the deployed-commit marker (.deploy-sha) into the deploy target,
#      using the SHA resolved in step 1.
#   6. Bun version (Issue #2322): compare /usr/local/bin/bun --version
#      against the pinned version in the deploy target's own
#      docker/bun-sha256.txt (the tree rsync just produced from the pinned
#      SHA). Without --upgrade-bun: a non-blocking WARN naming both versions
#      (or the read failure) is printed; nothing is modified and the exit
#      code never changes. With --upgrade-bun: fetches that exact release
#      via docker/fetch-bun.sh (checksum-verified, no curl | sh) and
#      installs it to /usr/local/bin/bun (mode 0755) before continuing, so
#      the server and the embedded-agent subprocess keep running the
#      identical file; a post-install version mismatch exits 1 here, before
#      step 9's readability check and V0.
#   7. Copy dist/embedded-agent.js (+ .map) from the deploy target -- the
#      tree rsync just produced from the pinned SHA, not a second
#      independent read from the source repo -- to a unified,
#      world-traversable location every elevation-target OS user can reach
#      (see the "embedded-agent entry path" comment at UNIFIED_ENTRY_PATH
#      below). Unconditional on every deploy, no hash/mtime gate.
#   8. bun install --production @ deploy target (runtime deps only).
#   9. Fail-closed readability check on the unified entry path, immediately
#      before restarting the service -- refuses to restart into a unit whose
#      EMBEDDED_AGENT_ENTRY_PATH would point at a file step 7 did not
#      actually provision.
#  10. V0 data-root-ownership (Issue #1754) and V1 unit-env-drift (Issue
#      #1688), both still BEFORE the restart and fail-closed. V0 mechanizes
#      the setup guide's "Data-root ownership pre-deploy check" -- a walked
#      directory under the data root not owned by the service user fails the
#      deploy here, naming the offending path(s) and the chown remedy. V1:
#      every `Environment=KEY=` in
#      scripts/agent-console-multiuser.service.template must be present in
#      the live unit's effective environment, or the deploy stops here
#      naming the missing key(s) and both remedies. This script never
#      renders the unit -- scripts/setup-multiuser-for-ubuntu.sh is its
#      single writer; V1 only detects that a re-render is due.
#      Then systemctl restart <service> + status snapshot.
#  11. Post-deploy verification V2-V6 (Issue #1717; the spec is the
#      "Post-deploy verification -- checks enumerated" table in
#      docs/design/elevation-verification-tiers.md): entry-path readability,
#      MainPID binary identity, unit active, /api/config health (V5, on the
#      port read from the live unit at V1 -- resolve_health_port -- not a
#      script default; Issue #1761), journal digest. One line per check,
#      PASS / FAIL / SKIP, then a seven-line screen (V0 and V1 included) and
#      the worst code as this script's exit:
#        0  every check PASSed
#        1  at least one FAIL (a check ran and the system is wrong)
#        2  at least one SKIP (a check could not run) and no FAIL
#      Every check runs even after a failure, so the screen is complete.
#      The checks themselves live in lib/setup-multiuser-checks.sh (V0-V6
#      subcommands, fixture-tested); this script only sequences them.
#  12. ASRT vendor install (Issue #2353 Layer 2 PR C, owner gate): a
#      self-contained, version-pinned `node_modules` for
#      @anthropic-ai/sandbox-runtime at a fixed path every elevation-target
#      user can reach, never a PATH lookup. Runs after step 8, before the
#      restart. See docs/design/embedded-agent-os-sandbox.md.
#
# Contract: run this script as the operator's own login user -- do NOT
# invoke it with a top-level sudo. Every privileged step below elevates
# itself individually (`sudo -u "${SERVICE_USER}"` for service-user
# actions, plain `sudo` for root-level actions such as the entry-path copy
# and `systemctl restart`) -- see the per-step comments. (Issue #1690: an
# earlier revision of this header claimed both things at once -- "run as
# your login user" here, a `sudo`-prefixed invocation in Usage below -- and
# the fail-closed readability gate was built on the stale half, assuming
# the whole script already ran as root; the operator's first real run
# proved otherwise.)
#
# Usage:
#   scripts/update-and-deploy-for-multiuser-ubuntu.sh
#   scripts/update-and-deploy-for-multiuser-ubuntu.sh --upgrade-bun
#
# CLI flags:
#   --upgrade-bun   Before continuing (step 6, before the restart), fetch
#                   and install the exact Bun version pinned in the
#                   deployed tree's docker/bun-sha256.txt to
#                   /usr/local/bin/bun (checksum-verified via
#                   docker/fetch-bun.sh; no curl | sh), so the server and
#                   the embedded-agent subprocess keep running the
#                   identical binary. Without this flag, the deploy only
#                   reports drift (the "==> Bun version" section) and never
#                   modifies /usr/local/bin/bun.
#
# Env overrides (override via env vars; --upgrade-bun above is the one CLI
# flag):
#   AGENT_CONSOLE_SERVICE_USER       Service user owning source + target.
#                                    Default: agentconsole
#   AGENT_CONSOLE_DATA_ROOT          Shared data root.
#                                    Default: /var/lib/agent-console
#   AGENT_CONSOLE_APP_SOURCE_DIR     Source repository the commit is read from
#                                    (never built in place).
#                                    Default: ${AGENT_CONSOLE_DATA_ROOT}/source-repos/agent-console
#   AGENT_CONSOLE_DEPLOY_SHA         Commit to deploy (any rev that resolves in
#                                    the source repo; always recorded as the
#                                    full commit SHA).
#                                    Default: origin/main of the source repo
#                                    (the script does not fetch it)
#   AGENT_CONSOLE_DEPLOY_TARGET_DIR  rsync deploy target.
#                                    Default: /home/${AGENT_CONSOLE_SERVICE_USER}/agent-console
#   AGENT_CONSOLE_SERVICE_NAME       systemd unit to restart.
#                                    Default: agent-console.service
#   AGENT_CONSOLE_PORT               Fallback port for the V5 health check
#                                    (GET http://localhost:<port>/api/config)
#                                    when the live unit's own PORT= cannot be
#                                    read (Issue #1761) -- the live unit's
#                                    PORT= (read at V1) always wins when
#                                    present. Default: 8080
#   AGENT_CONSOLE_HEALTH_ATTEMPTS    Maximum number of one-second polls the V5
#                                    health check makes after the restart
#                                    before reporting a FAIL. A unit that
#                                    leaves active/activating stops the wait
#                                    at once. Default: 60
#
# Example with overrides:
#   AGENT_CONSOLE_PORT=9000 AGENT_CONSOLE_SERVICE_USER=ac-svc \
#     scripts/update-and-deploy-for-multiuser-ubuntu.sh
#   (AGENT_CONSOLE_PORT above only takes effect if the live unit's PORT=
#   cannot be read; otherwise the live unit's own port is used and a WARN
#   is printed naming the mismatch)
#
# Prerequisites (set up by scripts/setup-multiuser-for-ubuntu.sh):
#   - service user exists with the configured home directory
#   - sudoers fragment permits root -> service user without password
#   - source-repo cloned at ${AGENT_CONSOLE_APP_SOURCE_DIR}, owned by service user
#   - systemd unit installed and enabled
#
# Documentation: docs/multi-user-setup-guide.md

set -euo pipefail

# --- CLI flags (Issue #2322) ------------------------------------------------
#
# One flag, opt-in: --upgrade-bun. Same `while ... case` shape as
# setup-multiuser-for-ubuntu.sh's own flag loop. Any other argument is a
# usage error -- this script accepted no CLI flags before this.
UPGRADE_BUN=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --upgrade-bun)
      UPGRADE_BUN=1
      shift
      ;;
    *)
      echo "Error: unknown argument '$1' (supported: --upgrade-bun)" >&2
      exit 1
      ;;
  esac
done

SERVICE_USER="${AGENT_CONSOLE_SERVICE_USER:-agentconsole}"
DATA_ROOT="${AGENT_CONSOLE_DATA_ROOT:-/var/lib/agent-console}"
SRC="${AGENT_CONSOLE_APP_SOURCE_DIR:-${DATA_ROOT}/source-repos/agent-console}"
DST="${AGENT_CONSOLE_DEPLOY_TARGET_DIR:-/home/${SERVICE_USER}/agent-console}"
SERVICE_NAME="${AGENT_CONSOLE_SERVICE_NAME:-agent-console.service}"
# The operator's OPTIONAL override input to V5's port resolution (Issue
# #1761) -- empty when not exported, deliberately WITHOUT a `:-8080` default
# baked in here. resolve_health_port's own third argument ("8080", passed at
# the call site below) is the ONE place the compiled-in default lives; if
# this variable also defaulted to 8080, the override would never be empty,
# which would make resolve_health_port's "default" source unreachable from
# this script and -- worse -- would fire a spurious WARN on every host whose
# live unit's PORT differs from 8080, even when the operator never exported
# AGENT_CONSOLE_PORT at all. See resolve_health_port and the V1 section
# below, where the live unit's read (LIVE_PORT) is what actually wins in the
# ordinary case.
PORT_OVERRIDE="${AGENT_CONSOLE_PORT:-}"

# Elevation prefix for the probes that need root themselves (the
# unprivileged-readability gate below, via `runuser`; and the post-deploy
# verification's V2 / V3 `runuser` reads and V4 / V6 journal reads, which
# receive it as an explicit argument) but that this script does not
# otherwise require at the top level (see the Contract note above -- every
# OTHER privileged step elevates per-command already). Empty when
# already root (a supported, if unusual, invocation); the same bare,
# interactive-capable form every other elevated step in this script uses
# otherwise -- not a non-interactive flag, so an expired credential cache
# mid-deploy re-prompts instead of failing the gate outright.
ELEVATE=""
if [ "$(id -u)" -ne 0 ]; then
  ELEVATE="sudo"
fi

# Unified, world-traversable location for the bundled embedded-agent
# subprocess entry: resolveEmbeddedAgentEntryPath()'s own "bundle sibling"
# branch resolves dist/embedded-agent.js inside the deploy target
# (/home/<service-user>/agent-console/dist/), which is unreachable to any
# OTHER elevation-target OS user even though the file itself is
# world-readable -- the same class of bug the unified bun-binary path fixes
# for the `bun` binary itself (see scripts/setup-multiuser-for-ubuntu.sh's
# UNIFIED_BUN_PATH). Deliberately NOT derived from that unified bun path's
# directory -- a language-runtime binary and an application bundle file are
# different physical resources that happen to share a reachability
# requirement, and conventionally live in different FHS locations
# (/usr/local/bin vs. /usr/local/lib/<project>/).
#
# This same literal is duplicated in scripts/setup-multiuser-for-ubuntu.sh
# (its systemd unit template's Environment=EMBEDDED_AGENT_ENTRY_PATH= line;
# no cross-script shared-constant mechanism exists in this codebase --
# scripts/__tests__/setup-multiuser-for-ubuntu.test.mjs pins the rendered
# unit's value so the two cannot silently drift apart).
UNIFIED_ENTRY_PATH="/usr/local/lib/agent-console/embedded-agent.js"
UNIFIED_ENTRY_MAP_PATH="${UNIFIED_ENTRY_PATH}.map"

# Fixed, world-traversable "vendor directory" for @anthropic-ai/sandbox-runtime
# (ASRT) -- Issue #2353 Layer 2 PR C, docs/design/embedded-agent-os-sandbox.md
# "Host prerequisites" and "ASRT version and the CLI's config-passing
# mechanism". Measured there: a bare copy of the ASRT CLI's dist/cli.js (or
# even the whole installed package directory without a real `bun install`)
# is NOT reliably resolvable for its own runtime dependencies (commander,
# zod, node-forge, @pondwader/socks5-server) outside of a real `node_modules`
# install -- so, unlike UNIFIED_ENTRY_PATH above (a single file copy), this
# is a real `bun install` target: a dedicated directory containing its own
# minimal package.json + bun.lock (scripts/asrt-vendor/, pinned to the exact
# version in PINNED_ASRT_VERSION below) plus the `node_modules` that install
# produces, every elevation-target OS user can read and traverse. Same FHS
# rationale as UNIFIED_ENTRY_PATH for living under /usr/local/lib rather than
# alongside the unified bun binary.
#
# This same pair of literals is duplicated in
# scripts/setup-multiuser-for-ubuntu.sh (its systemd unit template's
# Environment=ASRT_CLI_PATH= line; no cross-script shared-constant mechanism
# exists in this codebase, same as UNIFIED_ENTRY_PATH's own duplication note
# above) -- scripts/__tests__/setup-multiuser-for-ubuntu.test.mjs should pin
# the rendered unit's value so the two cannot silently drift apart.
UNIFIED_ASRT_VENDOR_DIR="/usr/local/lib/agent-console/asrt-vendor"
UNIFIED_ASRT_CLI_PATH="${UNIFIED_ASRT_VENDOR_DIR}/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js"

# This script's own independent expectation of scripts/asrt-vendor/
# package.json's pin -- deliberately a SECOND, separately-maintained
# constant (not read from that file) so the "Pin verification" step below
# can catch the two drifting apart in a future PR, rather than the
# comparison being trivially true by construction.
PINNED_ASRT_VERSION="0.0.83"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/setup-multiuser-checks.sh
source "$SCRIPT_DIR/lib/setup-multiuser-checks.sh"

# The unit template V1 reads its key set from -- the same file the setup
# script renders the unit from, read here only ever for its `Environment=`
# key names and its ExecStart placeholder (this script never renders it).
UNIT_TEMPLATE="$SCRIPT_DIR/agent-console-multiuser.service.template"

# --- post-deploy verification runner (Issue #1717) --------------------------
#
# verify_check <label> <lib-function> <args...>
#
# Runs one V check from lib/setup-multiuser-checks.sh, prints its screen line
# (`  PASS  <label>` / `  FAIL  <label>: <reason>` / `  SKIP  <label>: cannot
# run: <reason>`) plus any annotation / diagnostic lines the check wrote to
# stderr, indented beneath it, and folds the verdict into the counters the
# final screen and exit code are built from. Returns the check's own code
# (0 / 1 / 2) so a caller that must stop on it (V1, before the restart) can;
# the post-restart callers deliberately ignore it (`|| true`) so every check
# runs and the screen is complete. The check's stdout (marker + detail
# lines) is kept in VERIFY_LAST_STDOUT for the one caller that parses it
# (V1's live EMBEDDED_AGENT_BUN_PATH value, handed to V3).
VERIFY_SCREEN=""
VERIFY_PASS=0
VERIFY_FAIL=0
VERIFY_SKIP=0
VERIFY_LAST_STDOUT=""
verify_check() {
  local label="$1"
  shift
  local out err rc=0
  out="$(mktemp)"
  err="$(mktemp)"
  "$@" >"$out" 2>"$err" || rc=$?
  VERIFY_LAST_STDOUT="$(cat "$out")"
  local line
  case "$rc" in
    0)
      line="  PASS  ${label}"
      VERIFY_PASS=$((VERIFY_PASS + 1))
      ;;
    1)
      line="  FAIL  ${label}: $(head -n 1 "$err")"
      VERIFY_FAIL=$((VERIFY_FAIL + 1))
      ;;
    *)
      line="  SKIP  ${label}: cannot run: $(head -n 1 "$err" | sed 's/^cannot run: //')"
      VERIFY_SKIP=$((VERIFY_SKIP + 1))
      ;;
  esac
  echo "$line"
  # On PASS every stderr line is an annotation (WARN: / INFO:); otherwise the
  # first line is already on the verdict line and the rest is diagnostics.
  if [ "$rc" -eq 0 ]; then
    sed 's/^/        /' "$err"
  else
    tail -n +2 "$err" | sed 's/^/        /'
  fi
  VERIFY_SCREEN="${VERIFY_SCREEN}${line}"$'\n'
  rm -f "$out" "$err"
  return "$rc"
}

# The worst code observed: 1 if any check FAILed; else 2 if any could not
# run; else 0 (docs/design/elevation-verification-tiers.md's convention,
# from os-environment-coupling.md Discipline 1). FAIL outranks SKIP because
# "the system is wrong" is the stronger statement.
verify_exit_code() {
  if [ "$VERIFY_FAIL" -gt 0 ]; then
    echo 1
  elif [ "$VERIFY_SKIP" -gt 0 ]; then
    echo 2
  else
    echo 0
  fi
}

verify_print_screen() {
  local code
  code="$(verify_exit_code)"
  echo ""
  echo "==> Post-deploy verification"
  printf '%s' "$VERIFY_SCREEN"
  echo "  RESULT: ${VERIFY_PASS} PASS, ${VERIFY_FAIL} FAIL, ${VERIFY_SKIP} SKIP -> exit ${code}"
  if [ "$VERIFY_FAIL" -gt 0 ]; then
    echo "  (a FAIL line means the check ran and the system is wrong; its reason and remedy are on that line and beneath it above)"
  elif [ "$VERIFY_SKIP" -gt 0 ]; then
    echo "  (a SKIP line means the check could not run -- a missing tool or a refused elevation, not a verdict about the unit; fix what it names and re-run this script)"
  fi
}

echo "==> Config"
echo "    SERVICE_USER : ${SERVICE_USER}"
echo "    APP_SOURCE   : ${SRC}"
echo "    DEPLOY_TARGET: ${DST}"
echo "    SERVICE_NAME : ${SERVICE_NAME}"
echo "    AGENT_CONSOLE_PORT (fallback; the live unit's PORT is read at V1): ${PORT_OVERRIDE:-(unset)}"
# A zero, negative or non-numeric AGENT_CONSOLE_HEALTH_ATTEMPTS would make the
# V5 loop do nothing and report a misleading HTTP 000; normalize_attempts
# falls back to 60 with a warning instead.
HEALTH_ATTEMPTS="$(normalize_attempts "${AGENT_CONSOLE_HEALTH_ATTEMPTS:-}" 60)"
echo "    AGENT_CONSOLE_HEALTH_ATTEMPTS (V5 polls, 1 s apart): ${HEALTH_ATTEMPTS}"
echo ""

echo "==> Pre-check: commit to deploy"
# Resolved ONCE; everything below builds this exact tree, so the marker can
# only record what was built and copied. `set -e` does not fire inside the
# `||` list, so a failing rev-parse in the default expansion ends in the same
# error message as an unresolvable override instead of a silent exit.
DEPLOY_SHA="${AGENT_CONSOLE_DEPLOY_SHA:-$(sudo -u "${SERVICE_USER}" -- git -C "${SRC}" rev-parse origin/main)}" || DEPLOY_SHA=""
# Early guard, before any build directory exists: an unknown SHA or an
# unresolvable origin/main stops here with nothing created or changed.
if [ -z "${DEPLOY_SHA}" ] || ! sudo -u "${SERVICE_USER}" -- git -C "${SRC}" cat-file -e "${DEPLOY_SHA}^{commit}"; then
  echo "Error: AGENT_CONSOLE_DEPLOY_SHA/origin/main does not resolve to a commit in ${SRC}" >&2
  exit 1
fi
# Normalize to the full commit SHA so a branch, tag or short override still
# yields a marker and /api/config deployedSha that are SHAs. Cannot fail after
# the guard above; the same `||` style keeps a failure on the guard's message.
DEPLOY_SHA="$(sudo -u "${SERVICE_USER}" -- git -C "${SRC}" rev-parse "${DEPLOY_SHA}^{commit}")" || {
  echo "Error: AGENT_CONSOLE_DEPLOY_SHA/origin/main does not resolve to a commit in ${SRC}" >&2
  exit 1
}
echo "    DEPLOY_SHA: ${DEPLOY_SHA}"
sudo -u "${SERVICE_USER}" -- git -C "${SRC}" log --oneline -1 "${DEPLOY_SHA}"

# --upgrade-bun needs curl and unzip (docker/fetch-bun.sh uses both) -- fail
# here, before any build/rsync time is spent, not at the point fetch-bun.sh
# itself would fail partway through. Not added to
# scripts/setup-multiuser-for-ubuntu.sh's apt list (Architect ruling,
# Issue #2322): this repo's existing convention is a manual prerequisite
# (rsync is the precedent), not an automatic apt install.
if [ "${UPGRADE_BUN}" -eq 1 ]; then
  if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then
    echo "Error: --upgrade-bun requires curl and unzip (docker/fetch-bun.sh needs both) -- run 'apt-get install -y curl unzip' and re-run this script" >&2
    exit 1
  fi
fi

# Per-deploy build directory under the data root, owned by the service user
# (mktemp -d makes it 0700). Removed on every exit path by the EXIT trap, and
# explicitly right after the rsync below so V0 (which scans the data root)
# never sees it. Setting BUILD_DIR empty after the explicit removal makes the
# trap a no-op, so it never runs twice.
BUILD_DIR="$(sudo -u "${SERVICE_USER}" mktemp -d "${DATA_ROOT}/build.XXXXXX")"
remove_build_dir() {
  if [ -n "${BUILD_DIR:-}" ]; then
    sudo -u "${SERVICE_USER}" rm -rf -- "${BUILD_DIR}" || echo "Warning: could not remove build directory ${BUILD_DIR}" >&2
    BUILD_DIR=""
  fi
}
trap remove_build_dir EXIT

echo ""
echo "==> git archive ${DEPLOY_SHA} -> build dir"
# bash, not sh: the inner pipefail is what makes a failing `git archive` fail
# the step (otherwise tar's exit 0 masks it); Ubuntu 22.04's dash (0.5.11)
# has no pipefail, so a dash-run equivalent of this step is not portable here.
sudo -u "${SERVICE_USER}" bash -c 'set -o pipefail; git -C "$1" archive "$2" | tar -x -C "$3"' _ "${SRC}" "${DEPLOY_SHA}" "${BUILD_DIR}"

echo ""
echo "==> 1/7 bun install --frozen-lockfile (all deps, build needs dev tooling) @ build dir"
sudo -u "${SERVICE_USER}" bash -lc '
  export PATH=$HOME/.bun/bin:$PATH
  cd -- "$1" && bun install --frozen-lockfile
' _ "${BUILD_DIR}"

echo ""
echo "==> 2/7 NODE_ENV=production bun run build @ build dir"
sudo -u "${SERVICE_USER}" bash -lc '
  export PATH=$HOME/.bun/bin:$PATH
  cd -- "$1" && NODE_ENV=production bun run build
' _ "${BUILD_DIR}"

echo ""
echo "==> 3/7 rsync build dir -> deploy target (excludes node_modules, .git)"
sudo -u "${SERVICE_USER}" rsync -a --delete \
  --exclude=node_modules \
  --exclude='.git' \
  "${BUILD_DIR}/" "${DST}/"

# Explicit removal BEFORE V0: the 0700 build directory must not be what
# V0's data-root scan sees. The EXIT trap stays as the failure-path net.
remove_build_dir

echo ""
echo "==> 4/7 write deployed-commit marker (.deploy-sha)"
# Written into the deploy target (not the source) so it survives the next
# rsync --delete; rewritten fresh every deploy. Uses the SHA resolved at the
# top of this script (DEPLOY_SHA): the tree that was archived, built and
# copied is that SHA by construction, so nothing needs re-checking.
DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
sudo -u "${SERVICE_USER}" bash -lc 'printf "%s\n%s\n" "$1" "$2" > "$3/.deploy-sha"' _ "${DEPLOY_SHA}" "${DEPLOYED_AT}" "${DST}"

echo ""
echo "==> Bun version"
# Issue #2322: a dedicated, non-numbered section -- neither a V-check (which
# only runs after this point, post-restart for V2-V6) nor a pre-restart
# fail-closed gate like V0/V1 (Architect decision; see
# docs/design/elevation-verification-tiers.md's "Post-deploy verification --
# checks enumerated" table, which this section deliberately stays out of so
# V2-V6 never need renumbering).
#
# The pinned-version read is from the DEPLOY TARGET's own docker/bun-sha256.txt
# -- the file rsync just copied from the exact DEPLOY_SHA tree, never a
# second independent read from ${SRC} -- but DST is owned by ${SERVICE_USER},
# not by the operator running this script, so the read elevates as
# ${SERVICE_USER} (Architect ruling: an earlier revision read it unelevated
# and failed closed with "Permission denied" on every real multi-user host).
# The awk extraction itself is copied verbatim from docker/fetch-bun.sh's own
# matching line rather than shared: that script is POSIX `sh` for a minimal
# Docker build stage, this one is bash.
#
# BOTH reads below (the live version, the pinned version) are the CONDITION
# of an `if`, never a bare assignment -- under `set -e` a bare assignment
# whose command substitution fails would abort the whole deploy (Architect
# ruling: this is exactly what the unelevated read's "Permission denied" did
# before this fix). `2>&1` folds stderr into the captured value so a failure
# is visibly distinct from a successful empty read; `[ -n ... ]` on the
# pinned side additionally guards against a successful-but-empty extraction
# (a syntactically valid but data-free registry file).
if LIVE_BUN="$(/usr/local/bin/bun --version 2>&1)"; then
  LIVE_BUN_OK=1
else
  LIVE_BUN_OK=0
fi
if PINNED_BUN="$(sudo -u "${SERVICE_USER}" awk '$1 !~ /^#/ && NF == 3 { print $1; exit }' "${DST}/docker/bun-sha256.txt" 2>&1)" && [ -n "${PINNED_BUN}" ]; then
  PINNED_BUN_OK=1
else
  PINNED_BUN_OK=0
fi

if [ "${UPGRADE_BUN}" -eq 0 ]; then
  # Every outcome here is non-blocking -- this section never changes the
  # script's exit code.
  if [ "${LIVE_BUN_OK}" -eq 0 ] || [ "${PINNED_BUN_OK}" -eq 0 ]; then
    echo "    WARN: could not determine the live or pinned bun version (live: ${LIVE_BUN:-<unavailable>}; pinned: ${PINNED_BUN:-<unavailable>}) -- see scripts/setup-multiuser-for-ubuntu.sh Step 6b and docker/bun-sha256.txt" >&2
  elif [ "${LIVE_BUN}" != "${PINNED_BUN}" ]; then
    echo "    WARN: live bun (${LIVE_BUN}) differs from the deployed .bun-version (${PINNED_BUN}) -- re-run with --upgrade-bun to update /usr/local/bin/bun, or see docs/multi-user-setup-guide.md" >&2
  fi
else
  if [ "${PINNED_BUN_OK}" -eq 1 ]; then
    echo "    --upgrade-bun: fetching bun ${PINNED_BUN} via docker/fetch-bun.sh"
  else
    echo "    --upgrade-bun: fetching the pinned bun via docker/fetch-bun.sh (could not read the pinned version up front: ${PINNED_BUN:-<unavailable>})"
  fi
  # Mirrors BUILD_DIR's own guarded-trap pattern above: create, define a
  # removal function guarded on non-empty, register the EXIT trap, use. This
  # REPLACES the earlier `trap remove_build_dir EXIT` -- harmless, since
  # BUILD_DIR was already removed explicitly (and BUILD_DIR="") right after
  # the rsync above, well before this point; the earlier trap's job is done.
  BUN_SCRATCH_DIR="$(sudo mktemp -d)"
  remove_bun_scratch_dir() {
    if [ -n "${BUN_SCRATCH_DIR:-}" ]; then
      sudo rm -rf -- "${BUN_SCRATCH_DIR}" || echo "Warning: could not remove bun scratch directory ${BUN_SCRATCH_DIR}" >&2
      BUN_SCRATCH_DIR=""
    fi
  }
  trap remove_bun_scratch_dir EXIT
  # BUN_DOWNLOAD_BASE_URL / BUN_FETCH_ARCH are forwarded explicitly (never via
  # a sudoers env_keep change, per the Issue's "Do not" list): fetch-bun.sh's
  # own `${VAR:-default}` already falls through to its real default when the
  # forwarded value is empty, so the ordinary (no override) path is
  # unaffected. fetch-bun.sh reads the registry FILE itself, as root (via
  # `sudo env ... sh fetch-bun.sh`), so it is unaffected by the permission
  # constraint the front-end read above exists to work around.
  sudo env BUN_DOWNLOAD_BASE_URL="${BUN_DOWNLOAD_BASE_URL:-}" BUN_FETCH_ARCH="${BUN_FETCH_ARCH:-}" \
    sh "${DST}/docker/fetch-bun.sh" "${DST}/docker/bun-sha256.txt" "${BUN_SCRATCH_DIR}"
  sudo install -m0755 "${BUN_SCRATCH_DIR}/bun" /usr/local/bin/bun
  assert_unified_bun_executable "/usr/local/bin/bun" || exit 1
  INSTALLED_BUN_VERSION="$(/usr/local/bin/bun --version)"
  # Fail closed on EITHER outcome (CodeRabbit finding): a mismatch against a
  # readable pin, or no readable pin to verify against at all -- the latter
  # must not silently let the restart through unverified. fetch-bun.sh's own
  # root-level read of the same registry almost always succeeds whenever
  # this elevated front-end read does too (the service user OWNS the file),
  # so PINNED_BUN_OK=0 here means something is wrong with the deploy target
  # itself, which is reason enough to stop before restarting into it.
  if [ "${PINNED_BUN_OK}" -ne 1 ]; then
    echo "Error: could not determine the pinned bun version to verify the install against (${PINNED_BUN:-<unavailable>}) -- refusing to restart" >&2
    exit 1
  fi
  if [ "${INSTALLED_BUN_VERSION}" != "${PINNED_BUN}" ]; then
    echo "Error: installed /usr/local/bin/bun reports ${INSTALLED_BUN_VERSION}, expected ${PINNED_BUN} -- refusing to restart" >&2
    exit 1
  fi
  echo "    /usr/local/bin/bun is now ${INSTALLED_BUN_VERSION}"
fi

echo ""
echo "==> 6/7 copy dist/embedded-agent.js (+ .map) to unified entry path"
# Source is the DEPLOY TARGET, post-rsync (the tree built from the pinned
# SHA) -- not a second independent read from the source repo, folded in
# immediately after the marker write above rather than opening a new
# independent race window.
# Copied unconditionally on every deploy (matches rsync -a's own semantics
# and the .deploy-sha marker's own "rewritten fresh every deploy"
# precedent) -- no hash/mtime gate. Run as root (plain sudo, no -u) so this
# can read from the deploy target regardless of its own directory
# permissions and write to the root-owned /usr/local/lib/agent-console/
# destination.
#
# The parent directory's mode is set EXPLICITLY, not left to `install -D`
# (CodeRabbit + Architect review on this PR): `install -D` derives a missing
# parent's mode from the caller's umask, and leaves an ALREADY-EXISTING
# parent's mode untouched entirely -- either way, a root umask other than
# the conventional 022 (or a directory that predates this step with a
# stricter mode) silently produces a non-traversable
# /usr/local/lib/agent-console/, and the file's own `-m0644` cannot
# compensate for that. `install -d -m0755 <dir>` sets the mode
# unconditionally on the final path component whether or not it already
# existed (GNU coreutils), which is what actually makes the destination
# reachable by every elevation-target OS user -- the fail-closed check
# below is the PROOF that traversal actually holds, not a restatement of
# this step's intent.
sudo install -d -m0755 "$(dirname "${UNIFIED_ENTRY_PATH}")"
sudo install -Dm0644 "${DST}/dist/embedded-agent.js" "${UNIFIED_ENTRY_PATH}"
sudo install -Dm0644 "${DST}/dist/embedded-agent.js.map" "${UNIFIED_ENTRY_MAP_PATH}"

echo ""
echo "==> 7/7 bun install --production @ deploy target (runtime deps only)"
sudo -u "${SERVICE_USER}" bash -lc '
  export PATH=$HOME/.bun/bin:$PATH
  cd -- "$1" && bun install --production
' _ "${DST}"

echo ""
echo "==> ASRT vendor install (Issue #2353 Layer 2 PR C): @anthropic-ai/sandbox-runtime @ fixed path"
# docs/design/embedded-agent-os-sandbox.md "ASRT version and the CLI's
# config-passing mechanism" (measured there): the ASRT CLI (dist/cli.js) is
# not resolvable on its own -- it needs its package's real `node_modules`
# (commander, zod, node-forge, @pondwader/socks5-server) installed alongside
# it. A bare copy of dist/cli.js, or even a full copy of the installed
# package directory without a real `bun install`, measurably fails to
# resolve those outside of a host that happens to carry a matching global
# cache. The robust construction is a dedicated "vendor directory" with its
# own minimal package.json + bun.lock, installed for real at deploy time --
# unconditional on every deploy, same as the embedded-agent entry path copy
# above.
#
# Source is the DEPLOY TARGET, post-rsync (same convention as step 6/7's
# dist/embedded-agent.js read, not a second independent read from ${SRC}).
# scripts/asrt-vendor/node_modules is never tracked by git (repo-wide
# .gitignore) and scripts/asrt-vendor is not a workspace member (root
# package.json's "workspaces" is ["packages/*"] only), so neither `git
# archive` (the build dir's population, above) nor the root-level `bun
# install` steps (1/7, 7/7) ever produce a node_modules there -- only this
# step's own `bun install`, below, does.
#
# Everything in this step runs as root (plain sudo, no -u), mirroring step
# 6/7's embedded-agent entry path copy: the parent directory is root-owned
# and world-traversable (0755), the two seed files are root-owned and
# world-readable (0644), and `bun install` itself -- via the already-pinned
# unified /usr/local/bin/bun, never a bare PATH lookup (os-environment-
# coupling.md Discipline 3) -- writes node_modules into that same
# root-owned-but-0755 directory, as root too. This sidesteps the write-
# permission trap a service-user-owned install would hit: `install -d
# -m0755` grants world TRAVERSAL, not a non-owner's WRITE, so SERVICE_USER
# could not have populated node_modules there without an explicit -o/-g
# ownership grant this step does not need.
sudo install -d -m0755 "${UNIFIED_ASRT_VENDOR_DIR}"
sudo install -Dm0644 "${DST}/scripts/asrt-vendor/package.json" "${UNIFIED_ASRT_VENDOR_DIR}/package.json"
sudo install -Dm0644 "${DST}/scripts/asrt-vendor/bun.lock" "${UNIFIED_ASRT_VENDOR_DIR}/bun.lock"
# --ignore-scripts: this install runs as root (the elevated execution
# context for the whole step, per the comment above). ASRT's own dependency
# tree (commander, zod, node-forge, @pondwader/socks5-server) is pinned by
# the frozen lockfile, but a lockfile pin on package VERSIONS does not stop
# any one of those packages' own `postinstall`/`preinstall`/`install`
# lifecycle scripts from running arbitrary code in that same root context at
# deploy time. Skipping lifecycle scripts is safe here: Task 0's own
# measurement (docs/design/embedded-agent-os-sandbox.md's "ASRT version and
# the CLI's config-passing mechanism" section) found no native build step --
# the package ships prebuilt platform binaries -- and the Orchestrator
# separately confirmed @anthropic-ai/sandbox-runtime@0.0.83 and its four
# runtime dependencies install and the CLI still enforces filesystem.denyRead
# / an allow case / the default AF_UNIX seccomp denial correctly with
# --ignore-scripts passed.
sudo bash -c 'cd -- "$1" && /usr/local/bin/bun install --frozen-lockfile --production --ignore-scripts' _ "${UNIFIED_ASRT_VENDOR_DIR}"

echo "    pin verification: installed @anthropic-ai/sandbox-runtime version vs PINNED_ASRT_VERSION"
# Same "CONDITION of an if, never a bare assignment" discipline as the
# PINNED_BUN read above: under `set -e`, a bare assignment whose command
# substitution fails would abort the whole deploy with no diagnostic naming
# WHICH read failed. Guards against scripts/asrt-vendor/package.json's own
# pin and this script's PINNED_ASRT_VERSION expectation silently drifting
# apart in a future PR.
if INSTALLED_ASRT_VERSION="$(sudo awk -F'"' '/"version"/ { print $4; exit }' "${UNIFIED_ASRT_VENDOR_DIR}/node_modules/@anthropic-ai/sandbox-runtime/package.json" 2>&1)" && [ -n "${INSTALLED_ASRT_VERSION}" ]; then
  INSTALLED_ASRT_VERSION_OK=1
else
  INSTALLED_ASRT_VERSION_OK=0
fi
if [ "${INSTALLED_ASRT_VERSION_OK}" -ne 1 ]; then
  echo "Error: could not read the installed @anthropic-ai/sandbox-runtime version (${INSTALLED_ASRT_VERSION:-<unavailable>}) -- refusing to restart" >&2
  exit 1
fi
if [ "${INSTALLED_ASRT_VERSION}" != "${PINNED_ASRT_VERSION}" ]; then
  echo "Error: installed @anthropic-ai/sandbox-runtime reports ${INSTALLED_ASRT_VERSION}, expected ${PINNED_ASRT_VERSION} (scripts/asrt-vendor/package.json and this script's PINNED_ASRT_VERSION have drifted apart) -- refusing to restart" >&2
  exit 1
fi
echo "    @anthropic-ai/sandbox-runtime vendor install is now ${INSTALLED_ASRT_VERSION}"

echo ""
echo "==> fail-closed check: unified entry path is readable by an elevation-target user before restart"
# Mirrors assert_unified_bun_executable's fail-closed discipline (Issue
# #1222) for the entry path (Issue #1668): refuses to restart into a unit
# whose EMBEDDED_AGENT_ENTRY_PATH would point at a file no OTHER
# elevation-target user can actually read.
#
# Deliberately NOT assert_readable_file (Architect + CodeRabbit review on
# this PR): a ROOT-side check bypasses DAC read checks (CAP_DAC_READ_SEARCH)
# including parent-directory traversal -- a plain `[ -r <path> ]` as root is
# true for ANY existing file regardless of its actual permission bits, so it
# could never fail for the exact defect Issue #1668 is about.
# assert_readable_by_unprivileged_user probes via `runuser -u nobody`, an
# unprivileged user outside this project's shared group, so it actually
# exercises the same traversal path a real elevation-target user hits --
# but this script itself runs as the operator's own login user (see the
# Contract note at the top), not as root, so the probe elevates itself for
# this one call via ${ELEVATE} (Issue #1690).
#
# Always runs after the unconditional copy + explicit directory-mode step
# above (unlike the bun-binary check, this script has no --dry-run preview
# mode to skip for), so on a normal successful deploy this can never
# legitimately fail -- it exists to catch a partial/interrupted copy or an
# unexpected parent-directory mode, not a first-run bootstrap ordering gap.
#
# Gates BOTH files copied in step 5/6, not just the entry point (Architect
# ruling): the .map file is the second half of that same copy, and a
# partial copy that dropped it is exactly the kind of interruption this
# check exists to catch.
assert_readable_by_unprivileged_user "${UNIFIED_ENTRY_PATH}" \
  "step 5/6 (copy dist/embedded-agent.js to the unified entry path) did not complete, or /usr/local/lib/agent-console/ is not world-traversable -- re-run this script" \
  "${ELEVATE}" || exit 1
assert_readable_by_unprivileged_user "${UNIFIED_ENTRY_MAP_PATH}" \
  "step 5/6 (copy dist/embedded-agent.js.map to the unified entry path) did not complete, or /usr/local/lib/agent-console/ is not world-traversable -- re-run this script" \
  "${ELEVATE}" || exit 1
# Same gate for the ASRT vendor install (Issue #2353 Layer 2 PR C): refuses
# to restart into a unit whose ASRT_CLI_PATH would point at a CLI no OTHER
# elevation-target user can actually read.
assert_readable_by_unprivileged_user "${UNIFIED_ASRT_CLI_PATH}" \
  "the ASRT vendor install (bun install @ ${UNIFIED_ASRT_VENDOR_DIR}) did not complete, or /usr/local/lib/agent-console/asrt-vendor/ is not world-traversable -- re-run this script" \
  "${ELEVATE}" || exit 1

echo ""
echo "==> V0 (fail-closed, before restart): data-root ownership at walked positions"
# Issue #1754: mechanizes the setup guide's "Data-root ownership pre-deploy
# check". The trusted-root walker (packages/server/src/lib/trusted-dir.ts)
# fails closed on any walked directory not owned by the service user; V0
# surfaces that as a deploy-time signal instead of a runtime error on the
# first session-data write or worktree creation after the restart. `find` is
# passed as the bare command name (like `systemctl` above) -- the operator
# traverses the 2775 trees unprivileged, no elevation needed.
V0_RC=0
verify_check "V0 data-root-ownership" data_root_ownership "${DATA_ROOT}" "${SERVICE_USER}" find || V0_RC=$?
if [ "${V0_RC}" -ne 0 ]; then
  verify_print_screen
  echo "" >&2
  echo "Error: refusing to restart ${SERVICE_NAME} -- V0 did not pass (see the line above). No restart was performed: the unit keeps running the previous deploy. Apply the named remedy, then re-run this script." >&2
  exit "${V0_RC}"
fi

echo ""
echo "==> V1 (fail-closed, before restart): live unit environment vs the template"
# Issue #1688: the ONLY verification check that runs BEFORE the restart, and
# the only one this script stops on. A template `Environment=KEY=` missing
# from the live unit's effective environment means the unit predates a
# template change and was never re-rendered (on the dogfood host: no
# EMBEDDED_AGENT_BUN_PATH / EMBEDDED_AGENT_ENTRY_PATH line at all, so the
# bundle copied in step 5/6 would never have been used). Restarting into
# such a unit deploys code the unit cannot run correctly, so the deploy
# refuses here -- the build and rsync above have already run, but the
# running server keeps executing the previous deploy until a restart
# happens. This script does NOT re-render the unit (single writer =
# scripts/setup-multiuser-for-ubuntu.sh, run with --dry-run then --force);
# V1 only names the drift and the remedies. `systemctl show` needs no
# elevation, so no prefix is passed. ExecStart drifting from the unified bun
# is a WARN here (exit 0); V3 below is where that becomes a hard FAIL.
V1_RC=0
verify_check "V1 unit-env-drift" unit_env_drift "${UNIT_TEMPLATE}" "${SERVICE_NAME}" systemctl || V1_RC=$?
if [ "${V1_RC}" -ne 0 ]; then
  verify_print_screen
  echo "" >&2
  echo "Error: refusing to restart ${SERVICE_NAME} -- V1 did not pass (see the line above). No restart was performed: the unit keeps running the previous deploy. Apply the named remedy, then re-run this script." >&2
  exit "${V1_RC}"
fi
# V1's single read of the live environment is passed down to V3 and V5: the
# value the embedded agent will actually spawn (V3, EMBEDDED_AGENT_BUN_PATH)
# and the port the live unit actually binds (V5, PORT) -- not the template's
# placeholder, and not a guessed script default (Issue #1761).
CONFIGURED_BUN="$(printf '%s\n' "${VERIFY_LAST_STDOUT}" | sed -n 's/^EMBEDDED_AGENT_BUN_PATH=//p' | head -n 1)"
LIVE_PORT="$(printf '%s\n' "${VERIFY_LAST_STDOUT}" | sed -n 's/^PORT=//p' | head -n 1)"

# Resolve V5's port input: the live unit's PORT= (LIVE_PORT, just read above)
# wins over AGENT_CONSOLE_PORT (PORT_OVERRIDE, a fallback for a unit whose
# template does not declare PORT=), which wins over the compiled-in default
# ("8080", the literal third argument -- the ONE place it lives; Issue #1761,
# see resolve_health_port's own header for the precedence and why).
# PORT_OVERRIDE is passed RAW (empty when AGENT_CONSOLE_PORT was not
# exported) -- if it defaulted to 8080 here too, the override would never be
# empty, and this script would print a spurious WARN on every host whose
# live unit's PORT differs from 8080, even with no operator override at all.
# Its stderr (a WARN when the override disagrees with the live unit) is
# shown indented beneath V1's screen line, matching verify_check's own
# annotation style.
RESOLVE_PORT_ERR="$(mktemp)"
RESOLVE_PORT_OUT="$(resolve_health_port "${LIVE_PORT}" "${PORT_OVERRIDE}" "8080" 2>"${RESOLVE_PORT_ERR}")"
HEALTH_PORT_SOURCE="$(printf '%s\n' "${RESOLVE_PORT_OUT}" | sed -n '1s/^PORT_SOURCE://p')"
HEALTH_PORT="$(printf '%s\n' "${RESOLVE_PORT_OUT}" | sed -n '2p')"
sed 's/^/        /' "${RESOLVE_PORT_ERR}"
rm -f "${RESOLVE_PORT_ERR}"
echo "        PORT (V5): ${HEALTH_PORT} (source: ${HEALTH_PORT_SOURCE})"

echo ""
echo "==> systemctl restart ${SERVICE_NAME}"
# Captured IMMEDIATELY before the restart -- never after -- in the journal's
# own local-time, second-precision form, so V6's `journalctl --since` reads
# this incarnation's boot and nothing older.
RESTART_SINCE="$(date '+%Y-%m-%d %H:%M:%S')"
sudo systemctl restart "${SERVICE_NAME}"
sleep 2
# `status` exits non-zero for a unit that is not active; the verification
# below is what reports that (V4), so the snapshot must not abort the script.
sudo systemctl status "${SERVICE_NAME}" --no-pager | head -10 || true

echo ""
echo "==> Post-deploy verification V2-V6 (after restart)"
# Every check runs regardless of the previous one's verdict (`|| true`), so
# the screen is complete; the exit code is computed from the counters after
# all seven. Each elevating check receives ${ELEVATE} explicitly (the #1690
# shape): V2's `runuser -u nobody` probe, V3's `runuser -u <User> -g
# <Group>` identity read, and the journal reads in V4's diagnostics and V6
# (the system journal is root / adm / systemd-journal readable only, and the
# operator account is not assumed to be in either group). `systemctl show` /
# `is-active` and the health probe need no elevation.
verify_check "V2 entry-path-readable" entry_path_readable "${UNIFIED_ENTRY_PATH}" "${UNIFIED_ENTRY_MAP_PATH}" "${ELEVATE}" || true
verify_check "V3 mainpid-identity" mainpid_identity "${SERVICE_NAME}" "${CONFIGURED_BUN}" "${ELEVATE}" systemctl || true
verify_check "V4 unit-active" unit_active "${SERVICE_NAME}" systemctl journalctl "${ELEVATE}" || true
# V5 is the wait point after the restart: it polls /api/config once a second,
# up to AGENT_CONSOLE_HEALTH_ATTEMPTS times (default 60), so V6 after it reads
# a settled boot rather than racing it. A boot can legitimately take well over
# 10 s (a one-time startup sweep or migration: ~16 s measured on 2026-10-13,
# 6.5 s of it one sweep), so "not answering yet" must not read as a failed
# deploy. The unit and systemctl are passed so a unit that is NOT
# active/activating stops the wait at once instead of burning the window.
# V6 re-reads the journal up to 10 times while a required boot line is still
# missing (journald flush latency).
verify_check "V5 health" health "${HEALTH_PORT}" "${HEALTH_ATTEMPTS}" curl "${SERVICE_NAME}" systemctl || true
verify_check "V6 journal-digest" journal_digest "${SERVICE_NAME}" "${RESTART_SINCE}" journalctl "${ELEVATE}" 10 || true

verify_print_screen
VERIFY_EXIT="$(verify_exit_code)"

echo ""
echo "==> Done."
exit "${VERIFY_EXIT}"
