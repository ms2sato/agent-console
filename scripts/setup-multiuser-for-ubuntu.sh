#!/usr/bin/env bash
#
# One-shot multi-user bootstrap for Agent Console on Ubuntu / Debian.
#
# Performs the steps from docs/multi-user-setup-guide.md as a single
# idempotent operation:
#
#   1. Install pamtester via apt (Linux credential validation hard dependency).
#   2. Create the service user (--system, --create-home, --shell /usr/sbin/nologin).
#      Add to the `shadow` group so pam_unix can verify users' passwords.
#   3. Create the shared system group; add the service user and any
#      operator-specified login users.
#   4. Install the sudoers fragment from the canonical template at
#      scripts/sudoers-agent-console.template. Print the rendered file,
#      validate with `visudo -cf`, then `install -m 0440 -o root -g root`.
#   5. Create the data root (default /var/lib/agent-console) with
#      <service-user>:<shared-group> mode 2775. Also create the shared
#      source-repos directory at <data-root>/source-repos (default) with
#      the same owner / group / mode so operators can clone shared source
#      repos into a known, group-writable location (Issue #833).
#   6. Clone (or rsync) the application into the service user's home;
#      `bun install --production`. Then copy the service user's bun binary to
#      /usr/local/bin/bun (mode 0755) so the embedded-agent worker's elevated
#      subprocess can resolve it without relying on PATH (Issue #1221) -- runs
#      on every invocation, so re-running this script after `bun upgrade`
#      refreshes the copy.
#   7. Fail closed if /usr/local/bin/bun is missing/not executable (Issue
#      #1222 -- a real install must not proceed if step 6 could not provision
#      the binary the unit is about to reference). Then render the systemd
#      unit from scripts/agent-console-multiuser.service.template with
#      UMask=0002, AUTH_MODE=multi-user, AGENT_CONSOLE_HOME=<data-root>. Both
#      ExecStart and Environment=EMBEDDED_AGENT_BUN_PATH= are derived from the
#      SAME /usr/local/bin/bun value (Issue #1222) so the server process and
#      the embedded-agent subprocess execute the identical file -- version
#      drift between them becomes structurally impossible, not merely
#      detected after the fact. The unit also gets
#      Environment=EMBEDDED_AGENT_ENTRY_PATH=/usr/local/lib/agent-console/
#      embedded-agent.js (Issue #1668) -- an independent knob from
#      EMBEDDED_AGENT_BUN_PATH (a different physical resource: an
#      application bundle file, not a binary), short-circuiting the
#      3-tier resolver that would otherwise resolve a path inside this
#      service user's own HOME, unreachable to other elevation-target users.
#      The file at that path is provisioned by
#      scripts/update-and-deploy-for-multiuser-ubuntu.sh's copy step, not by
#      this script -- it does not exist yet on a fresh host before the first
#      deploy.
#   8. `systemctl daemon-reload && systemctl enable [--now] agent-console`.
#      `--now` is passed only when <install>/dist/index.js already exists
#      (Issue #1707) -- on a fresh host, before
#      scripts/update-and-deploy-for-multiuser-ubuntu.sh has built it once,
#      starting the unit immediately would crash-loop under
#      Restart=on-failure. The script instead enables the unit (so it starts
#      on the next boot / after the first deploy) and prints the remedy.
#      Existing provisioned hosts are unaffected: the file already exists,
#      so `--now` runs exactly as before.
#
# Idempotency: a second invocation with the same parameters is a no-op
# (existing user / group / dir / unit / sudoers are detected and re-verified).
# If a parameter differs from existing state, abort unless --force.
#
# Usage:
#   sudo scripts/setup-multiuser-for-ubuntu.sh                      # defaults
#   sudo scripts/setup-multiuser-for-ubuntu.sh --port 9000
#   sudo scripts/setup-multiuser-for-ubuntu.sh --add-user alice --add-user bob
#   sudo scripts/setup-multiuser-for-ubuntu.sh --dry-run            # preview
#
# CLI flags > env vars > built-in defaults. Env vars:
#   AGENT_CONSOLE_SERVICE_USER, AGENT_CONSOLE_SERVICE_GROUP,
#   AGENT_CONSOLE_DATA_ROOT, AGENT_CONSOLE_SOURCE_REPOS_DIR,
#   AGENT_CONSOLE_PORT,
#   AGENT_CONSOLE_AUTH_COOKIE_SECURE, AGENT_CONSOLE_INITIAL_USERS
#   (whitespace-separated list of usernames; equivalent to repeated --add-user),
#   AGENT_CONSOLE_PTY_PROVIDER (opt-in PTY backend override; unset = server
#   default; valid values: 'bun-pty' | 'bun-terminal'; Issues #832 / #824).
#   AGENT_CONSOLE_PUBLIC_ORIGIN (opt-in viewer-facing origin, e.g.
#   'http://192.168.1.12:8080'; unset = tools that mint viewer URLs (e.g.
#   create_html_artifact) return relative paths only; Issue #1312 §4.1 --
#   this value is never inferred, so an operator who wants absolute artifact
#   URLs must supply it explicitly).
#
# Documentation: docs/multi-user-setup-guide.md

set -euo pipefail

# ---------------------------------------------------------------------------
# Defaults + parameter parsing
# ---------------------------------------------------------------------------

DEFAULT_SERVICE_USER="agentconsole"
DEFAULT_SERVICE_GROUP="agent-console-users"
DEFAULT_DATA_ROOT="/var/lib/agent-console"
DEFAULT_PORT="8080"
DEFAULT_AUTH_COOKIE_SECURE="false"

SERVICE_USER="${AGENT_CONSOLE_SERVICE_USER:-$DEFAULT_SERVICE_USER}"
SERVICE_GROUP="${AGENT_CONSOLE_SERVICE_GROUP:-$DEFAULT_SERVICE_GROUP}"
DATA_ROOT="${AGENT_CONSOLE_DATA_ROOT:-$DEFAULT_DATA_ROOT}"
# Shared source-repos directory (Issue #833). Default interpolation is deferred
# until after CLI parsing so it tracks the final resolved DATA_ROOT. Empty
# sentinel here means "not explicitly set; derive from DATA_ROOT later".
SOURCE_REPOS_DIR="${AGENT_CONSOLE_SOURCE_REPOS_DIR:-}"
PORT="${AGENT_CONSOLE_PORT:-$DEFAULT_PORT}"
AUTH_COOKIE_SECURE="${AGENT_CONSOLE_AUTH_COOKIE_SECURE:-$DEFAULT_AUTH_COOKIE_SECURE}"
# Opt-in PTY backend override. Unset (default) -> rendered unit omits the env
# entry entirely and the server falls back to its compiled default ('bun-pty').
# Set to 'bun-terminal' to dogfood the Bun.spawn-based provider before the
# stage-2 default flip (Issues #832 / #824 / #827). The macOS deploy script
# (update-and-deploy-for-mac.sh) provides the analogous slot.
PTY_PROVIDER="${AGENT_CONSOLE_PTY_PROVIDER:-}"
# Opt-in viewer-facing origin (Issue #1312 §4.1). Unset (default) -> rendered
# unit omits the env entry entirely; tools that mint viewer URLs (e.g.
# create_html_artifact) return relative paths only. There is deliberately no
# built-in default and no inference from the host -- an operator who wants
# absolute artifact URLs supplies the origin they know this host is reachable
# at (e.g. 'http://192.168.1.12:8080').
PUBLIC_ORIGIN="${AGENT_CONSOLE_PUBLIC_ORIGIN:-}"

# Initial users: env var holds a whitespace-separated list; CLI --add-user
# extends it (repeatable).
INITIAL_USERS=()
if [ -n "${AGENT_CONSOLE_INITIAL_USERS:-}" ]; then
  # shellcheck disable=SC2206
  INITIAL_USERS=(${AGENT_CONSOLE_INITIAL_USERS})
fi

DRY_RUN=0
FORCE=0
REPO_SOURCE=""  # optional path or URL; defaults to upstream clone

# POSIX-conventional login name regex.
USERNAME_REGEX='^[a-z_][a-z0-9_-]{0,30}$'

err() {
  echo "error: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: setup-multiuser-for-ubuntu.sh [options]

Options:
  --user <name>          Service user (default: agentconsole)
  --group <name>         Shared group (default: agent-console-users)
  --data-root <path>     Data root (default: /var/lib/agent-console)
  --source-repos-dir <path>
                         Shared source-repos directory for clone-once /
                         register-everywhere operator workflow (Issue #833).
                         Default: <data-root>/source-repos. Operators clone
                         source repos here so every interactive group member
                         and the service user share read/write access via
                         setgid + mode 2775.
  --port <num>           Server port (default: 8080)
  --cookie-secure <bool> AUTH_COOKIE_SECURE (true|false, default: false)
  --pty-provider <name>  Opt-in PTY backend override (bun-pty|bun-terminal).
                         Unset (default) leaves the rendered unit without a
                         PTY_PROVIDER entry; the server uses its compiled
                         default ('bun-pty'). Used for dogfooding the
                         alternative provider (Issues #832 / #824).
  --public-origin <url>  Opt-in viewer-facing origin (e.g.
                         http://192.168.1.12:8080), used to mint absolute
                         viewer URLs for tools like create_html_artifact.
                         Unset (default) leaves the rendered unit without an
                         AGENT_CONSOLE_PUBLIC_ORIGIN entry; those tools then
                         return relative paths only (Issue #1312 §4.1).
  --add-user <username>  OS user to add to the shared group (repeatable)
  --repo-source <ref>    Local path or git URL to install from
                         (default: https://github.com/ms2sato/agent-console.git)
  --force                Overwrite existing state that conflicts with the
                         requested parameters (use with caution)
  --dry-run              Print all actions; do not modify the system
  -h, --help             Show this help and exit

Environment overrides (env vars are used when the matching flag is omitted):
  AGENT_CONSOLE_SERVICE_USER, AGENT_CONSOLE_SERVICE_GROUP,
  AGENT_CONSOLE_DATA_ROOT, AGENT_CONSOLE_SOURCE_REPOS_DIR,
  AGENT_CONSOLE_PORT,
  AGENT_CONSOLE_AUTH_COOKIE_SECURE, AGENT_CONSOLE_INITIAL_USERS,
  AGENT_CONSOLE_PTY_PROVIDER, AGENT_CONSOLE_PUBLIC_ORIGIN
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --user)
      [ "$#" -ge 2 ] || err "--user requires an argument"
      SERVICE_USER="$2"; shift 2 ;;
    --group)
      [ "$#" -ge 2 ] || err "--group requires an argument"
      SERVICE_GROUP="$2"; shift 2 ;;
    --data-root)
      [ "$#" -ge 2 ] || err "--data-root requires an argument"
      DATA_ROOT="$2"; shift 2 ;;
    --source-repos-dir)
      [ "$#" -ge 2 ] || err "--source-repos-dir requires an argument"
      SOURCE_REPOS_DIR="$2"; shift 2 ;;
    --port)
      [ "$#" -ge 2 ] || err "--port requires an argument"
      PORT="$2"; shift 2 ;;
    --cookie-secure)
      [ "$#" -ge 2 ] || err "--cookie-secure requires an argument"
      AUTH_COOKIE_SECURE="$2"; shift 2 ;;
    --pty-provider)
      [ "$#" -ge 2 ] || err "--pty-provider requires an argument"
      PTY_PROVIDER="$2"; shift 2 ;;
    --public-origin)
      [ "$#" -ge 2 ] || err "--public-origin requires an argument"
      PUBLIC_ORIGIN="$2"; shift 2 ;;
    --add-user)
      [ "$#" -ge 2 ] || err "--add-user requires an argument"
      INITIAL_USERS+=("$2"); shift 2 ;;
    --repo-source)
      [ "$#" -ge 2 ] || err "--repo-source requires an argument"
      REPO_SOURCE="$2"; shift 2 ;;
    --force)
      FORCE=1; shift ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      err "unknown argument: $1" ;;
  esac
done

# ---------------------------------------------------------------------------
# Input validation
# ---------------------------------------------------------------------------

if ! echo "$SERVICE_USER" | grep -Eq "$USERNAME_REGEX"; then
  err "invalid --user '$SERVICE_USER' (must match $USERNAME_REGEX)"
fi
if ! echo "$SERVICE_GROUP" | grep -Eq "$USERNAME_REGEX"; then
  err "invalid --group '$SERVICE_GROUP' (must match $USERNAME_REGEX)"
fi
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  err "invalid --port '$PORT' (must be an integer in [1, 65535])"
fi
case "$AUTH_COOKIE_SECURE" in
  true|false) ;;
  *) err "invalid --cookie-secure '$AUTH_COOKIE_SECURE' (must be 'true' or 'false')" ;;
esac
# PTY_PROVIDER is opt-in: unset = no env entry in the rendered unit (server
# default). When set, must match one of the values accepted by
# packages/server/src/lib/server-config.ts:117-123.
if [ -n "$PTY_PROVIDER" ]; then
  case "$PTY_PROVIDER" in
    bun-pty|bun-terminal) ;;
    *) err "invalid --pty-provider '$PTY_PROVIDER' (must be 'bun-pty' or 'bun-terminal')" ;;
  esac
fi
# PUBLIC_ORIGIN is opt-in: unset = no env entry in the rendered unit (tools
# that mint viewer URLs return relative paths only). When set, must be an
# EXACT http(s) origin with no trailing slash (matches how the value is
# concatenated with a leading-slash relative path at the tool-call site --
# packages/server/src/lib/server-config.ts's AGENT_CONSOLE_PUBLIC_ORIGIN):
# scheme://host[:port] and nothing else. No path, query, fragment, userinfo
# (`user:pass@`), whitespace, or control characters -- the previous
# case-glob match (`http://*`) accepted all of those, which is exploitable
# once the value is substituted into the sed replacement in
# render_systemd_unit() below: an embedded '|' breaks the sed delimiter,
# and an embedded '&' expands to the whole matched placeholder text.
# IPv6 literal hosts (`http://[::1]:8080`) are deliberately NOT supported by
# this pattern; this codebase has no other host-accepting validation to
# match conventions with, and a plain hostname/IPv4 pattern is the simplest
# correct subset. Extend the character class if IPv6 support is needed.
PUBLIC_ORIGIN_REGEX='^https?://[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*(:[0-9]{1,5})?$'
if [ -n "$PUBLIC_ORIGIN" ]; then
  case "$PUBLIC_ORIGIN" in
    http://*/|https://*/)
      err "invalid --public-origin '$PUBLIC_ORIGIN' (must not have a trailing slash)" ;;
  esac
  # [[ =~ ]] matches the ENTIRE variable as one string against the anchored
  # pattern (unlike `grep`, which matches per-line and would let an
  # embedded newline followed by a valid origin slip through as a match).
  if [[ ! "$PUBLIC_ORIGIN" =~ $PUBLIC_ORIGIN_REGEX ]]; then
    err "invalid --public-origin '$PUBLIC_ORIGIN' (must be an exact http(s) origin: scheme://host[:port] only -- no path, query, fragment, userinfo, or whitespace)"
  fi
fi
case "$DATA_ROOT" in
  /*) ;;
  *) err "invalid --data-root '$DATA_ROOT' (must be an absolute path)" ;;
esac
if echo "$DATA_ROOT" | grep -q '\.\.'; then
  err "invalid --data-root '$DATA_ROOT' (path traversal pattern '..' not allowed)"
fi
DATA_ROOT_PARENT="$(dirname "$DATA_ROOT")"
if [ ! -d "$DATA_ROOT_PARENT" ]; then
  err "parent directory '$DATA_ROOT_PARENT' of --data-root does not exist"
fi
# Resolve the source-repos directory default now that DATA_ROOT is finalized.
# When the operator did not pass --source-repos-dir / AGENT_CONSOLE_SOURCE_REPOS_DIR,
# default to <data-root>/source-repos (Issue #833).
if [ -z "$SOURCE_REPOS_DIR" ]; then
  SOURCE_REPOS_DIR="$DATA_ROOT/source-repos"
fi
case "$SOURCE_REPOS_DIR" in
  /*) ;;
  *) err "invalid --source-repos-dir '$SOURCE_REPOS_DIR' (must be an absolute path)" ;;
esac
if echo "$SOURCE_REPOS_DIR" | grep -q '\.\.'; then
  err "invalid --source-repos-dir '$SOURCE_REPOS_DIR' (path traversal pattern '..' not allowed)"
fi
SOURCE_REPOS_DIR_PARENT="$(dirname "$SOURCE_REPOS_DIR")"
# Parent existence: when the parent is DATA_ROOT itself (the default case),
# DATA_ROOT will be created at Step 5 before the source-repos directory is
# touched, so a missing DATA_ROOT here is fine. Reject only when the parent
# is neither DATA_ROOT nor an existing directory.
if [ "$SOURCE_REPOS_DIR_PARENT" != "$DATA_ROOT" ] && [ ! -d "$SOURCE_REPOS_DIR_PARENT" ]; then
  err "parent directory '$SOURCE_REPOS_DIR_PARENT' of --source-repos-dir does not exist"
fi
for u in "${INITIAL_USERS[@]+"${INITIAL_USERS[@]}"}"; do
  if ! echo "$u" | grep -Eq "$USERNAME_REGEX"; then
    err "invalid --add-user '$u' (must match $USERNAME_REGEX)"
  fi
done

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
SUDOERS_TEMPLATE="$SCRIPT_DIR/sudoers-agent-console.template"
SYSTEMD_TEMPLATE="$SCRIPT_DIR/agent-console-multiuser.service.template"
SUDOERS_TARGET="/etc/sudoers.d/agent-console"
SYSTEMD_TARGET="/etc/systemd/system/agent-console.service"

# shellcheck source=lib/setup-multiuser-checks.sh
source "$SCRIPT_DIR/lib/setup-multiuser-checks.sh"

# Single source of truth (Issue #1222): the bun binary BOTH the server's own
# systemd ExecStart AND the embedded-agent worker's elevated subprocess
# execute. Feeding both the unit's ExecStart and its
# Environment=EMBEDDED_AGENT_BUN_PATH= from this one variable (see
# render_systemd_unit() below) makes the two structurally impossible to edit
# apart -- previously ExecStart used the service user's own
# `$service_home/.bun/bin/bun` while EMBEDDED_AGENT_BUN_PATH was hardcoded to
# `/usr/local/bin/bun` in the template, two independent values that could
# (and did) drift. This is also the destination Step 6b copies the service
# user's bun binary to.
UNIFIED_BUN_PATH="/usr/local/bin/bun"

# Unified, world-traversable location for the bundled embedded-agent
# subprocess entry (Issue #1668, the same class of bug UNIFIED_BUN_PATH
# above fixed for the bun binary): resolveEmbeddedAgentEntryPath()'s own
# "bundle sibling" branch resolves dist/embedded-agent.js inside the service
# user's HOME (mode 0750), unreachable to any OTHER elevation-target user
# even though the file itself is world-readable. Deliberately NOT derived
# from UNIFIED_BUN_PATH's directory -- a language-runtime binary and an
# application bundle file are different physical resources that happen to
# share a reachability requirement, and conventionally live in different FHS
# locations (/usr/local/bin vs. /usr/local/lib/<project>/). This script only
# CONSUMES the value (via the systemd template's Environment=
# EMBEDDED_AGENT_ENTRY_PATH= line, rendered below) -- the file at this path
# is provisioned by scripts/update-and-deploy-for-multiuser-ubuntu.sh's copy
# step, not by this script, since dist/embedded-agent.js does not exist yet
# on a fresh host before the first deploy. This same literal is duplicated
# in that script (no cross-script shared-constant mechanism exists in this
# codebase); scripts/__tests__/setup-multiuser-for-ubuntu.test.mjs pins the
# rendered unit's value so the two cannot silently drift apart.
UNIFIED_ENTRY_PATH="/usr/local/lib/agent-console/embedded-agent.js"

# Fixed, world-traversable "vendor directory" for @anthropic-ai/sandbox-runtime
# (ASRT)'s self-contained `node_modules` install (Issue #2353 Layer 2 PR C,
# docs/design/embedded-agent-os-sandbox.md). Same reachability class as
# UNIFIED_ENTRY_PATH above. This script only CONSUMES the value (via the
# systemd template's Environment=ASRT_CLI_PATH= line, rendered below) -- the
# vendor directory itself is provisioned by
# scripts/update-and-deploy-for-multiuser-ubuntu.sh's own install step, not
# by this script, since it does not exist yet on a fresh host before the
# first deploy. This same literal is duplicated in that script (no
# cross-script shared-constant mechanism exists in this codebase, same as
# UNIFIED_ENTRY_PATH's own duplication note above).
UNIFIED_ASRT_CLI_PATH="/usr/local/lib/agent-console/asrt-vendor/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js"

if [ ! -f "$SUDOERS_TEMPLATE" ]; then
  err "missing template: $SUDOERS_TEMPLATE"
fi
if [ ! -f "$SYSTEMD_TEMPLATE" ]; then
  err "missing template: $SYSTEMD_TEMPLATE"
fi

require_root() {
  if [ "$DRY_RUN" -eq 1 ]; then
    return 0
  fi
  if [ "$(id -u)" -ne 0 ]; then
    err "this script must be run as root (use the sudoers-allowed wrapper or run as root)"
  fi
}

run() {
  # Print + run, unless --dry-run.
  echo "+ $*"
  if [ "$DRY_RUN" -eq 0 ]; then
    "$@"
  fi
}

heading() {
  echo ""
  echo "==> $*"
}

# Escape a value for safe use as sed replacement text when the pattern
# delimiter is '|': backslash (sed escape introducer), '&' (whole-match
# backreference), and the delimiter itself all need a literal backslash
# prefix. Defense-in-depth alongside the PUBLIC_ORIGIN_REGEX validation
# above -- the regex already excludes these characters from a valid origin,
# but this keeps the sed substitution itself safe even if a future caller
# feeds an unvalidated value through render_systemd_unit().
sed_escape_replacement() {
  printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}

# Render the systemd unit to stdout from the template.
render_systemd_unit() {
  local service_home
  service_home="$(getent passwd "$SERVICE_USER" 2>/dev/null | cut -d: -f6 || true)"
  # During --dry-run before the user is created, fall back to a synthetic
  # /home path so the rendered output is still inspectable.
  if [ -z "$service_home" ]; then
    service_home="/home/$SERVICE_USER"
  fi
  # PTY_PROVIDER opt-in slot (Issue #832). When set, replace the placeholder
  # comment with a real Environment= entry. When unset, delete the placeholder
  # line so the rendered unit stays byte-equivalent with prior installs (which
  # had no PTY_PROVIDER handling at all) -- preserves the unit-comparison
  # idempotency check at the install step.
  local pty_provider_sed
  if [ -n "$PTY_PROVIDER" ]; then
    pty_provider_sed="s|^# PTY_PROVIDER_BLOCK_PLACEHOLDER\$|Environment=PTY_PROVIDER=$PTY_PROVIDER|"
  else
    pty_provider_sed="/^# PTY_PROVIDER_BLOCK_PLACEHOLDER\$/d"
  fi
  # PUBLIC_ORIGIN opt-in slot (Issue #1312 §4.1), same placeholder idiom as
  # PTY_PROVIDER above: set -> a real Environment= entry; unset -> delete the
  # placeholder line so the rendered unit stays byte-equivalent with installs
  # that never passed --public-origin.
  local public_origin_sed
  if [ -n "$PUBLIC_ORIGIN" ]; then
    public_origin_sed="s|^# PUBLIC_ORIGIN_BLOCK_PLACEHOLDER\$|Environment=AGENT_CONSOLE_PUBLIC_ORIGIN=$(sed_escape_replacement "$PUBLIC_ORIGIN")|"
  else
    public_origin_sed="/^# PUBLIC_ORIGIN_BLOCK_PLACEHOLDER\$/d"
  fi
  sed \
    -e "s|{{SERVICE_USER}}|$SERVICE_USER|g" \
    -e "s|{{SERVICE_GROUP}}|$SERVICE_GROUP|g" \
    -e "s|{{HOME}}|$service_home|g" \
    -e "s|{{BUN_PATH}}|$UNIFIED_BUN_PATH|g" \
    -e "s|{{ENTRY_PATH}}|$UNIFIED_ENTRY_PATH|g" \
    -e "s|{{ASRT_CLI_PATH}}|$UNIFIED_ASRT_CLI_PATH|g" \
    -e "s|{{DATA_ROOT}}|$DATA_ROOT|g" \
    -e "s|{{PORT}}|$PORT|g" \
    -e "s|{{AUTH_COOKIE_SECURE}}|$AUTH_COOKIE_SECURE|g" \
    -e "$pty_provider_sed" \
    -e "$public_origin_sed" \
    "$SYSTEMD_TEMPLATE"
}

# ---------------------------------------------------------------------------
# Banner
# ---------------------------------------------------------------------------

echo "Agent Console multi-user bootstrap"
echo "----------------------------------"
echo "  service user        : $SERVICE_USER"
echo "  shared group        : $SERVICE_GROUP"
echo "  data root           : $DATA_ROOT"
echo "  source-repos dir    : $SOURCE_REPOS_DIR"
echo "  port                : $PORT"
echo "  AUTH_COOKIE_SECURE  : $AUTH_COOKIE_SECURE"
if [ -n "$PTY_PROVIDER" ]; then
  echo "  PTY_PROVIDER        : $PTY_PROVIDER"
else
  echo "  PTY_PROVIDER        : (unset, server default)"
fi
if [ -n "$PUBLIC_ORIGIN" ]; then
  echo "  PUBLIC_ORIGIN       : $PUBLIC_ORIGIN"
else
  echo "  PUBLIC_ORIGIN       : (unset, viewer URL tools return relative paths only)"
fi
if [ "${#INITIAL_USERS[@]}" -gt 0 ]; then
  echo "  initial users       : ${INITIAL_USERS[*]}"
else
  echo "  initial users       : (none)"
fi
echo "  dry run             : $([ "$DRY_RUN" -eq 1 ] && echo yes || echo no)"
echo "  force               : $([ "$FORCE" -eq 1 ] && echo yes || echo no)"
echo ""

require_root

# ---------------------------------------------------------------------------
# Step 1 — pamtester
# ---------------------------------------------------------------------------

heading "Step 1/8 — apt + pamtester"
if command -v pamtester >/dev/null 2>&1; then
  echo "    pamtester is already installed; skipping."
else
  if ! command -v apt-get >/dev/null 2>&1; then
    err "apt-get not available; this script targets Debian / Ubuntu"
  fi
  run apt-get update
  run apt-get install -y --no-install-recommends pamtester
fi

# ---------------------------------------------------------------------------
# Step 2 — service user
# ---------------------------------------------------------------------------

heading "Step 2/8 — service user '$SERVICE_USER'"
if getent passwd "$SERVICE_USER" >/dev/null 2>&1; then
  echo "    user '$SERVICE_USER' already exists; verifying group membership"
else
  run useradd --system --create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
# Add to `shadow` group so pam_unix can validate users' passwords without root.
if id -nG "$SERVICE_USER" 2>/dev/null | tr ' ' '\n' | grep -Fxq "shadow"; then
  echo "    '$SERVICE_USER' is already in the 'shadow' group."
else
  run usermod -aG shadow "$SERVICE_USER"
fi

# ---------------------------------------------------------------------------
# Step 3 — shared group + initial users
# ---------------------------------------------------------------------------

heading "Step 3/8 — shared group '$SERVICE_GROUP'"
if getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
  echo "    group '$SERVICE_GROUP' already exists."
else
  run groupadd --system "$SERVICE_GROUP"
fi
# Ensure the service user is in the shared group.
if id -nG "$SERVICE_USER" 2>/dev/null | tr ' ' '\n' | grep -Fxq "$SERVICE_GROUP"; then
  echo "    '$SERVICE_USER' is already a member of '$SERVICE_GROUP'."
else
  run usermod -aG "$SERVICE_GROUP" "$SERVICE_USER"
fi
# Optional initial users.
for u in "${INITIAL_USERS[@]+"${INITIAL_USERS[@]}"}"; do
  if ! getent passwd "$u" >/dev/null 2>&1; then
    echo "    warning: --add-user '$u' does not exist on this host; skipping" >&2
    continue
  fi
  if id -nG "$u" | tr ' ' '\n' | grep -Fxq "$SERVICE_GROUP"; then
    echo "    '$u' is already a member of '$SERVICE_GROUP'."
  else
    run usermod -aG "$SERVICE_GROUP" "$u"
  fi
done

# ---------------------------------------------------------------------------
# Step 4 — sudoers
# ---------------------------------------------------------------------------

heading "Step 4/8 — sudoers fragment at $SUDOERS_TARGET"
RENDERED_SUDOERS="$(sed "s|{{SERVICE_USER}}|$SERVICE_USER|g" "$SUDOERS_TEMPLATE")"
echo "    Target path : $SUDOERS_TARGET"
echo "    Target owner: root:root  Mode: 0440"
echo "    --- Rendered content (start) ---"
echo "$RENDERED_SUDOERS"
echo "    --- Rendered content (end) ---"

# Always validate syntax via visudo -cf, regardless of dry-run.
TMP_SUDOERS="$(mktemp -t agent-console-sudoers.XXXXXX)"
trap 'rm -f "$TMP_SUDOERS"' EXIT
echo "$RENDERED_SUDOERS" > "$TMP_SUDOERS"
chmod 0440 "$TMP_SUDOERS" || true
if ! visudo -cf "$TMP_SUDOERS"; then
  err "sudoers syntax validation failed; refusing to install"
fi
echo "    visudo syntax check: OK"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "    --dry-run: skipping sudoers installation"
else
  # Idempotency: compare to existing file content, install only if different.
  if [ -f "$SUDOERS_TARGET" ] && diff -q "$TMP_SUDOERS" "$SUDOERS_TARGET" >/dev/null 2>&1; then
    echo "    $SUDOERS_TARGET is already up to date."
  else
    if [ -f "$SUDOERS_TARGET" ] && [ "$FORCE" -eq 0 ]; then
      err "$SUDOERS_TARGET exists and differs from the rendered template; re-run with --force to overwrite"
    fi
    run install -m 0440 -o root -g root "$TMP_SUDOERS" "$SUDOERS_TARGET"
    # Re-verify final state.
    FINAL_MODE="$(stat -c '%a' "$SUDOERS_TARGET")"
    FINAL_OWNER="$(stat -c '%U:%G' "$SUDOERS_TARGET")"
    echo "    installed: mode=$FINAL_MODE owner=$FINAL_OWNER"
    if [ "$FINAL_MODE" != "440" ] || [ "$FINAL_OWNER" != "root:root" ]; then
      err "post-install verification failed: expected mode=440 owner=root:root"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Step 5 — data root
# ---------------------------------------------------------------------------

heading "Step 5/8 — data root $DATA_ROOT"
if [ -d "$DATA_ROOT" ]; then
  CURRENT_OWNER="$(stat -c '%U:%G' "$DATA_ROOT" 2>/dev/null || echo unknown)"
  CURRENT_MODE="$(stat -c '%a' "$DATA_ROOT" 2>/dev/null || echo unknown)"
  EXPECTED_OWNER="$SERVICE_USER:$SERVICE_GROUP"
  echo "    $DATA_ROOT exists (owner=$CURRENT_OWNER mode=$CURRENT_MODE)"
  if [ "$CURRENT_OWNER" != "$EXPECTED_OWNER" ] || [ "$CURRENT_MODE" != "2775" ]; then
    if [ "$FORCE" -eq 0 ]; then
      if [ "$DRY_RUN" -eq 1 ]; then
        echo "    (would abort: $DATA_ROOT has owner/mode drift; re-run with --force to repair)"
      else
        err "$DATA_ROOT has owner/mode drift (expected owner=$EXPECTED_OWNER mode=2775); re-run with --force to repair"
      fi
    else
      run chown "$EXPECTED_OWNER" "$DATA_ROOT"
      run chmod 2775 "$DATA_ROOT"
    fi
  fi
else
  run install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 2775 "$DATA_ROOT"
fi

# Shared source-repos directory (Issue #833). Same owner / group / mode as
# the data root so any interactive user in the shared group can clone repos
# in, and the service user can read + fetch + update refs.
echo "    source-repos dir: $SOURCE_REPOS_DIR"
if [ -d "$SOURCE_REPOS_DIR" ]; then
  CURRENT_SRC_OWNER="$(stat -c '%U:%G' "$SOURCE_REPOS_DIR" 2>/dev/null || echo unknown)"
  CURRENT_SRC_MODE="$(stat -c '%a' "$SOURCE_REPOS_DIR" 2>/dev/null || echo unknown)"
  EXPECTED_SRC_OWNER="$SERVICE_USER:$SERVICE_GROUP"
  echo "    $SOURCE_REPOS_DIR exists (owner=$CURRENT_SRC_OWNER mode=$CURRENT_SRC_MODE)"
  if [ "$CURRENT_SRC_OWNER" != "$EXPECTED_SRC_OWNER" ] || [ "$CURRENT_SRC_MODE" != "2775" ]; then
    if [ "$FORCE" -eq 0 ]; then
      if [ "$DRY_RUN" -eq 1 ]; then
        echo "    (would abort: $SOURCE_REPOS_DIR has owner/mode drift; re-run with --force to repair)"
      else
        err "$SOURCE_REPOS_DIR has owner/mode drift (expected owner=$EXPECTED_SRC_OWNER mode=2775); re-run with --force to repair"
      fi
    else
      run chown "$EXPECTED_SRC_OWNER" "$SOURCE_REPOS_DIR"
      run chmod 2775 "$SOURCE_REPOS_DIR"
    fi
  fi
else
  run install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 2775 "$SOURCE_REPOS_DIR"
fi

# ---------------------------------------------------------------------------
# Step 6 — application install
# ---------------------------------------------------------------------------

heading "Step 6/8 — application install"
SERVICE_HOME="$(getent passwd "$SERVICE_USER" 2>/dev/null | cut -d: -f6 || true)"
if [ -z "$SERVICE_HOME" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    SERVICE_HOME="/home/$SERVICE_USER"
    echo "    (dry-run) assuming service user HOME is $SERVICE_HOME"
  else
    err "could not resolve HOME for '$SERVICE_USER'"
  fi
fi
APP_DIR="$SERVICE_HOME/agent-console"
if [ -d "$APP_DIR/.git" ] || [ -f "$APP_DIR/package.json" ]; then
  echo "    application already present at $APP_DIR; skipping clone"
  echo "    (run 'cd $APP_DIR && git pull && bun install --production' to update;"
  echo "     re-running this script afterward refreshes the embedded-agent bun copy)"
else
  if [ -n "$REPO_SOURCE" ]; then
    # Local checkout or explicit URL.
    if [ -d "$REPO_SOURCE" ]; then
      echo "    copying from local path: $REPO_SOURCE"
      run install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0755 "$APP_DIR"
      run rsync -a --delete --exclude=node_modules --exclude='.git' \
        "$REPO_SOURCE/" "$APP_DIR/"
      run chown -R "$SERVICE_USER:$SERVICE_GROUP" "$APP_DIR"
    else
      echo "    cloning from: $REPO_SOURCE"
      run sudo -u "$SERVICE_USER" git clone "$REPO_SOURCE" "$APP_DIR"
    fi
  else
    DEFAULT_REPO_URL="https://github.com/ms2sato/agent-console.git"
    echo "    cloning from default upstream: $DEFAULT_REPO_URL"
    run sudo -u "$SERVICE_USER" git clone "$DEFAULT_REPO_URL" "$APP_DIR"
  fi
  # Skip bun install during dry-run since the app may not exist yet.
  if [ "$DRY_RUN" -eq 0 ]; then
    if ! sudo -u "$SERVICE_USER" -- bash -lc 'command -v bun' >/dev/null 2>&1; then
      echo "    warning: 'bun' not on PATH for $SERVICE_USER; install bun then re-run" >&2
    else
      run sudo -u "$SERVICE_USER" -- bash -lc "cd '$APP_DIR' && bun install --production"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Step 6b — embedded-agent bun binary copy (Issue #1221)
# ---------------------------------------------------------------------------
#
# The embedded-agent worker spawns `bun <entry>` inside an elevated,
# non-interactive login shell (`sudo -u <target-user> -i sh -c '...'`). On
# Ubuntu that inner shell is dash, which does not source `.bashrc` -- a
# user-local `~/.bun/bin/bun` install is therefore NOT resolvable by bare
# command name inside that shell (see .claude/rules/os-environment-coupling.md).
# The server passes an absolute path via EMBEDDED_AGENT_BUN_PATH instead (see
# the Environment= line in the rendered systemd unit).
#
# Copy (not symlink) the SAME bun binary the service user's own systemd unit
# executes, to a location every elevation-target user can traverse.
# Symlinking into the service user's HOME does not work: that HOME is
# typically mode 0700, so a symlink target under it is unreachable by other
# users even though the link itself resolves. Copying from the service
# user's own bun (rather than e.g. the operator's) avoids version drift
# between the server process and the embedded-agent subprocess (Issue #1199
# lesson). Runs on EVERY invocation (not just first install) so re-running
# this script after `bun upgrade` on the service user's account refreshes the
# copy -- see docs/multi-user-setup-guide.md for the upgrade procedure.
heading "Step 6b — embedded-agent bun binary"
SERVICE_BUN_PATH="$SERVICE_HOME/.bun/bin/bun"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "    --dry-run: would copy $SERVICE_BUN_PATH -> $UNIFIED_BUN_PATH (mode 0755)"
elif [ -f "$SERVICE_BUN_PATH" ]; then
  run install -m 0755 "$SERVICE_BUN_PATH" "$UNIFIED_BUN_PATH"
else
  echo "    warning: $SERVICE_BUN_PATH not found; skipping copy to $UNIFIED_BUN_PATH" >&2
  echo "    (embedded-agent workers will fail with a PATH-resolution error under" >&2
  echo "     elevation until this is fixed manually -- see Issue #1221)" >&2
fi

# ---------------------------------------------------------------------------
# Step 7 — systemd unit
# ---------------------------------------------------------------------------

heading "Step 7/8 — systemd unit at $SYSTEMD_TARGET"
# Fail closed (Issue #1222 Ruling 2): a real (non-dry-run) install must not
# proceed if the unified binary Step 6b was supposed to provision is missing
# or not executable -- an installed unit whose ExecStart cannot start would
# otherwise surface only as a silent boot failure at `systemctl restart`,
# the worst possible discovery point. Skipped during --dry-run: a preview on
# a fresh host (before Step 6b has actually copied anything) must still be
# inspectable.
if [ "$DRY_RUN" -eq 0 ]; then
  assert_unified_bun_executable "$UNIFIED_BUN_PATH" || exit 1
else
  echo "    --dry-run: skipping unified-binary executability check ($UNIFIED_BUN_PATH)"
fi
RENDERED_UNIT="$(render_systemd_unit)"
echo "    --- Rendered unit (start) ---"
echo "$RENDERED_UNIT"
echo "    --- Rendered unit (end) ---"
TMP_UNIT="$(mktemp -t agent-console-unit.XXXXXX)"
trap 'rm -f "$TMP_SUDOERS" "$TMP_UNIT"' EXIT
echo "$RENDERED_UNIT" > "$TMP_UNIT"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "    --dry-run: skipping unit installation"
else
  if [ -f "$SYSTEMD_TARGET" ] && diff -q "$TMP_UNIT" "$SYSTEMD_TARGET" >/dev/null 2>&1; then
    echo "    $SYSTEMD_TARGET is already up to date."
  else
    if [ -f "$SYSTEMD_TARGET" ] && [ "$FORCE" -eq 0 ]; then
      err "$SYSTEMD_TARGET exists and differs from the rendered template; re-run with --force to overwrite"
    fi
    run install -m 0644 -o root -g root "$TMP_UNIT" "$SYSTEMD_TARGET"
  fi
fi

# ---------------------------------------------------------------------------
# Step 8 — daemon-reload + enable
# ---------------------------------------------------------------------------

heading "Step 8/8 — systemctl daemon-reload + enable"
# DIST_ARTIFACT_PRESENT tracks the Issue #1707 decision for the "Final
# summary" section below, which needs to know whether it should warn that
# the curl check will fail on a fresh host -- it defaults to 1 (present) so
# --dry-run (which never reaches the real branch below) does not print a
# spurious warning.
DIST_ARTIFACT_PRESENT=1
if [ "$DRY_RUN" -eq 1 ]; then
  echo "    --dry-run: skipping systemctl"
else
  run systemctl daemon-reload
  if dist_artifact_present "$APP_DIR/dist/index.js"; then
    run systemctl enable --now agent-console
  else
    DIST_ARTIFACT_PRESENT=0
    run systemctl enable agent-console
  fi
fi

# ---------------------------------------------------------------------------
# Final summary
# ---------------------------------------------------------------------------

echo ""
echo "Done. Verification commands:"
echo ""
if [ "$DRY_RUN" -eq 0 ]; then
  echo "  sudo systemctl status agent-console --no-pager"
  echo "  sudo journalctl -u agent-console -f"
fi
echo "  curl -fsS http://localhost:$PORT/api/config"
echo ""
if [ "$DRY_RUN" -eq 0 ] && [ "$DIST_ARTIFACT_PRESENT" -eq 0 ]; then
  echo "  (the unit is enabled but not started -- dist/index.js does not exist yet, so"
  echo "   the curl check above will fail until"
  echo "   scripts/update-and-deploy-for-multiuser-ubuntu.sh has run once to build and"
  echo "   start it)"
  echo ""
fi
echo "Add additional users with:"
echo "  sudo scripts/add-multiuser-user.sh <username>"
echo ""
if [ "$DRY_RUN" -eq 1 ]; then
  echo "(dry run; no system state was modified)"
fi
