# Multi-User Shared Setup Guide

This guide walks through setting up Agent Console in multi-user mode, where multiple OS users on the same machine share a single server instance. Each user works with their own HOME directory, file permissions, SSH keys, and environment — as if they were logged in directly.

> **Note**: Multi-user mode requires `AUTH_MODE=multi-user`. The default mode (`AUTH_MODE=none`) is single-user and requires no additional setup.

## How It Works

In multi-user mode, Agent Console runs as a dedicated **service user** (`agentconsole`). When a user logs in via the browser, the server spawns PTY processes (terminals, AI agents) as that user via `sudo -u <user>`. This means:

- Each user's processes run under their own OS identity
- File permissions, SSH keys, and API keys work naturally
- No user needs root access
- The service user itself cannot be logged into directly

```
Browser (User: alice) ──> Agent Console Server (agentconsole)
                              │
                              ├── sudo -u alice sh -c '...'   (Alice's terminal)
                              ├── sudo -u alice sh -c '...'   (Alice's agent)
                              └── sudo -u bob sh -c '...'     (Bob's terminal)
```

## Prerequisites

- Agent Console installed and working in single-user mode first (verify with `AUTH_MODE=none`)
- [Bun](https://bun.com) **≥ 1.4.4** (required by `Bun.Terminal`, by the fix for a PTY output-delivery bug in earlier 1.3.x releases, and as a TLS security floor: earlier versions accept chains through a compromised intermediate CA; enforced by the repo's preinstall check)
- Root or sudo access on the server machine (for initial setup only)
- Linux (Ubuntu/Debian, RHEL/Fedora, etc.) or macOS
- **Linux only:** the `pamtester` package must be installed (see [Step 0](#step-0-install-pamtester-linux-only)). Without it, **every login returns 401.**

> **Want to try multi-user mode without a Linux machine?** A ready-made Docker
> verification environment lives in [`docker/`](../docker/README.md). It builds a
> Debian image (`oven/bun`) with `pamtester`, the service user, sudoers, and two test users,
> then verifies authentication and per-user PTY isolation with a single command
> (`scripts/verify-multiuser-docker.sh`). Use it to see the whole setup working
> before reproducing it on a real host.
>
> This Docker verification is **tier 2** of `.claude/rules/os-environment-coupling.md`
> Discipline 4 (`docker` group only, no privilege flag). The systemd stack
> (`scripts/verify-multiuser-systemd.sh`) is **tier 3** and must never run on
> the host that carries the production unit; the deploy command's own
> post-deploy screen below is **tier 4**. See Discipline 4 for the full tier
> table.

## Quick Setup with the Bootstrap Script (Linux)

For Ubuntu / Debian hosts, the canonical happy path is the one-shot bootstrap
script `scripts/setup-multiuser-for-ubuntu.sh` (Issue
[#830](https://github.com/ms2sato/agent-console/issues/830)). It performs all
the prerequisite steps below — pamtester install, service user, shared group,
sudoers, data root, application install, systemd unit — as a single idempotent
operation.

```bash
# 1. Clone the repo wherever the operator wants it (the script installs the
#    application under the service user's HOME).
git clone https://github.com/ms2sato/agent-console.git
cd agent-console

# 2. Run the bootstrap script. Defaults: service user 'agentconsole',
#    shared group 'agent-console-users', data root '/var/lib/agent-console',
#    source-repos dir '<data-root>/source-repos', port 8080. Override with
#    --port, --user, --group, --data-root, --source-repos-dir, etc.
sudo scripts/setup-multiuser-for-ubuntu.sh --port 8080 \
  --add-user alice --add-user bob

# 3. On a FRESH host the application has not been built yet (Issue #1707),
#    so the bootstrap script enables the unit without starting it. Run the
#    deploy script once to build and start it:
sudo scripts/update-and-deploy-for-multiuser-ubuntu.sh

# 4. Open the URL printed at the end. Default: http://<host>:8080/
```

The script is **idempotent**: a second invocation with the same parameters is
a no-op. To preview what it would do without modifying the system, pass
`--dry-run`:

```bash
sudo scripts/setup-multiuser-for-ubuntu.sh --dry-run
```

To add more users to the shared group after the initial setup, use the
companion helper:

```bash
sudo scripts/add-multiuser-user.sh <username>
```

The sections that follow describe the underlying steps the bootstrap script
performs. Read them when troubleshooting or when adapting the setup to a
non-Ubuntu host.

## Manual Setup (what the bootstrap script does, step by step)

The remaining Step 0 through Step 4 sections explain what
`setup-multiuser-for-ubuntu.sh` does internally. On a supported Ubuntu /
Debian host they are not normally followed by hand; they are provided so the
behaviour of the script is fully transparent and so the setup can be
reproduced on other distributions.

### Step 0: Install pamtester (Linux only)

On Linux, Agent Console validates OS credentials by shelling out to
`pamtester login <user> authenticate`. This binary is **not** part of the OS
authentication implementation but a hard runtime dependency of it — if it is
missing, `MultiUserMode` cannot validate any password and **all logins fail with
401**.

```bash
# Debian / Ubuntu
sudo apt-get install -y pamtester

# RHEL / Fedora (EPEL)
sudo dnf install -y pamtester
```

`pamtester` authenticates against the `login` PAM service, so `/etc/pam.d/login`
must exist (it does on any standard desktop/server install; minimal container
images may need the `login` / `libpam-modules` packages).

> **macOS** uses `dscl -authonly` instead and does **not** require `pamtester`.

### Step 1: Create the Service User

The service user (`agentconsole`) runs the server process. It is a system account with a HOME directory but no login shell.

### Linux

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin agentconsole
# Required on Linux: let the service user verify other users' passwords (see below)
sudo usermod -aG shadow agentconsole
```

What each flag does:
- `--system` — Creates a system account (low UID range, hidden from login screen)
- `--create-home` — Creates `/home/agentconsole` for config and database storage
- `--shell /usr/sbin/nologin` — Prevents direct SSH or console login

#### Why the `shadow` group is required (Linux)

This is the single most common reason multi-user login fails with **every login
returning 401 despite correct passwords**, so it is worth understanding.

When the server validates a password it runs `pamtester` as the **non-root**
service user. `pam_unix` (the module that checks Unix passwords) verifies a
password one of two ways:

1. **In-process** — if it can read `/etc/shadow` directly. Only `root` and
   members of the `shadow` group can read `/etc/shadow`.
2. **Via the `unix_chkpwd` helper** — used when the caller cannot read
   `/etc/shadow`. For security, `unix_chkpwd` lets a non-root caller verify
   **only its own** password, and refuses to check any other user's.

So a non-root service user that is **not** in the `shadow` group can never
validate another user's password — every login fails. Adding `agentconsole` to
the `shadow` group lets `pam_unix` take path (1) and validate any user's
password in-process.

> **Security trade-off**: `shadow`-group membership lets the service user read
> all password hashes. This is inherent to non-root OS authentication on Linux.
> The alternative is running the server as `root`, which is worse. Keep the
> service account locked down (`nologin` shell, no other privileges) accordingly.

> **macOS** does not need this — it authenticates via `dscl -authonly`, which
> does not require reading `/etc/shadow`.

Verify:

```bash
# User exists
id agentconsole
# Output: uid=999(agentconsole) gid=999(agentconsole) groups=999(agentconsole)

# HOME directory exists
ls -la /home/agentconsole
# Output: drwxr-xr-x 2 agentconsole agentconsole 4096 ... .

# Cannot login directly
sudo -u agentconsole bash
# Output: "This account is currently not available." (expected)
```

### macOS

macOS does not have `useradd`. Use `dscl` (Directory Service command line) and `dseditgroup`:

```bash
# Find an available UID in the system range (below 500)
# Check existing system UIDs first:
dscl . -list /Users UniqueID | sort -nk2 | tail -5

# Pick an unused UID (e.g., 400). Then:
sudo dscl . -create /Users/agentconsole
sudo dscl . -create /Users/agentconsole UniqueID 400
sudo dscl . -create /Users/agentconsole PrimaryGroupID 400
sudo dscl . -create /Users/agentconsole UserShell /usr/bin/false
sudo dscl . -create /Users/agentconsole NFSHomeDirectory /var/agentconsole
sudo dscl . -create /Users/agentconsole RealName "Agent Console Service"

# Create the home directory
sudo mkdir -p /var/agentconsole
sudo chown agentconsole:staff /var/agentconsole

# Create the group
sudo dseditgroup -o create -i 400 agentconsole

# Hide from login screen
sudo dscl . -create /Users/agentconsole IsHidden 1
```

Verify:

```bash
id agentconsole
# Output: uid=400(agentconsole) gid=400(agentconsole) ...

ls -la /var/agentconsole
# Output: drwxr-xr-x  2 agentconsole  staff  64 ... .
```

### Step 2: Configure sudoers

The service user needs permission to run shells as other users. This is the **only privilege** it gets — no root access.

### Create the sudoers file

Always use `visudo` to edit sudoers files. Direct editing can lock you out of sudo if there is a syntax error.

```bash
sudo visudo -f /etc/sudoers.d/agentconsole
```

Add the following line:

```
agentconsole ALL=(ALL,!root) NOPASSWD: /bin/sh, /bin/bash, /bin/zsh
```

What this means:
- `agentconsole` — This rule applies to the `agentconsole` user
- `ALL=` — On any host (standard for single-machine setups)
- `(ALL,!root)` — Can run commands as any user **except root**
- `NOPASSWD:` — Without entering a password (the service user has no password)
- `/bin/sh, /bin/bash, /bin/zsh` — Only these specific commands are allowed

> **Security note**: The `!root` exclusion prevents the service user from escalating to root. If your users use other shells (e.g., fish, tcsh), add them to the list.

Verify:

```bash
# Test: can run shell as a regular user
sudo -u agentconsole sudo -u $(whoami) /bin/sh -c 'whoami'
# Output: your username

# Test: cannot run shell as root
sudo -u agentconsole sudo -u root /bin/sh -c 'whoami'
# Output: "Sorry, user agentconsole is not allowed to execute ..."
```

### Step 3: Install Agent Console for the Service User

Install Agent Console in the service user's home directory. The exact steps depend on your installation method, but the key is that the `agentconsole` user must be able to run the server binary.

```bash
# Example: clone the repository
sudo -u agentconsole git clone https://github.com/ms2sato/agent-console.git /home/agentconsole/agent-console

# Install dependencies
cd /home/agentconsole/agent-console
sudo -u agentconsole bun install

# Build
sudo -u agentconsole bun run build
```

> **Note**: `sudo -u agentconsole` runs the command as the service user. Since the service user has `/usr/sbin/nologin` as its shell, you may need to use `sudo -u agentconsole -s /bin/sh -c '...'` or `sudo -u agentconsole bash -c '...'` for multi-command sequences.

**Copy the bun binary to a globally-reachable path (Issue #1221), and unify it
with the server's own `ExecStart` (Issue #1222).** The embedded-agent worker
spawns `bun <entry>` inside an elevated, non-interactive login shell
(`sudo -u <target-user> -i sh -c '...'`). On Ubuntu that inner shell is dash,
which does not source `.bashrc` — a user-local `~/.bun/bin/bun` install is
therefore NOT resolvable by bare command name inside that shell (see
[`.claude/rules/os-environment-coupling.md`](../.claude/rules/os-environment-coupling.md)).
Copy — not symlink — the service user's own bun binary to `/usr/local/bin/bun`
so every elevation-target user can reach it:

```bash
sudo install -m 0755 /home/agentconsole/.bun/bin/bun /usr/local/bin/bun
```

**The server's own systemd unit is provisioned to run from this SAME
`/usr/local/bin/bun` copy** — `ExecStart` and
`Environment=EMBEDDED_AGENT_BUN_PATH=` both point at it (see Step 4 below).
The server process and the embedded-agent subprocess therefore always execute
the identical file: version drift *between them* is structurally impossible,
not merely detected after the fact. This does **not** mean drift is
eliminated everywhere — the service user's own `~/.bun/bin/bun` can still
advance past `/usr/local/bin/bun` after a `bun upgrade`. That is expected
freshness (the deployed server deterministically stays on its provisioned
version until re-provisioned), not a bug. **Re-run this copy step (or the
whole bootstrap script) whenever you `bun upgrade` the service user's bun
install**, so the provisioned copy — and therefore the running server —
picks up the newer version. `scripts/setup-multiuser-for-ubuntu.sh` performs
this copy automatically on every invocation, before it renders/installs the
unit.

**Copy the bundled embedded-agent entry to the same globally-reachable
convention, for the same reason.** `resolveEmbeddedAgentEntryPath()`'s own
"bundle sibling" branch resolves `dist/embedded-agent.js` next to the
running server bundle — under this manual layout, that is
`/home/agentconsole/agent-console/dist/embedded-agent.js`, which is
unreachable to any OTHER elevation-target user (the same `/home/agentconsole`
traversal problem the bun-binary copy above solves, applied to the
application bundle file instead of the language-runtime binary). Copy it to
a unified location under `/usr/local/lib/`, world-traversable and
world-readable, deliberately in a *different* FHS directory than
`/usr/local/bin/bun` (an application bundle and a binary are different
physical resources that happen to share this reachability requirement):

```bash
sudo install -Dm0644 /home/agentconsole/agent-console/dist/embedded-agent.js \
  /usr/local/lib/agent-console/embedded-agent.js
sudo install -Dm0644 /home/agentconsole/agent-console/dist/embedded-agent.js.map \
  /usr/local/lib/agent-console/embedded-agent.js.map
```

The `.map` file is copied too: the elevated subprocess reads its own
sourcemap for a symbolicated stack trace on an uncaught exception in its own
stderr. **Re-run this copy after every `bun run build`** (every deploy, in
practice) — `scripts/update-and-deploy-for-multiuser-ubuntu.sh` performs it
automatically, unconditionally, on every invocation (see [Iterative
Updates](#iterative-updates-after-the-initial-setup) below).

### Step 4: Configure the Service (Linux)

Create a systemd unit file so the server starts automatically and restarts on failure.

Render the unit from the bundled template at `scripts/agent-console-multiuser.service.template`:

```bash
sudo bash -c '
sed -e "s|{{HOME}}|/home/agentconsole|g" \
    -e "s|{{BUN_PATH}}|/usr/local/bin/bun|g" \
    -e "s|{{ENTRY_PATH}}|/usr/local/lib/agent-console/embedded-agent.js|g" \
    -e "s|{{PORT}}|8080|g" \
    -e "s|{{AUTH_COOKIE_SECURE}}|false|g" \
    /home/agentconsole/agent-console/scripts/agent-console-multiuser.service.template \
    > /etc/systemd/system/agent-console.service
'
```

Adjust the five placeholder values for your environment:

- `{{HOME}}` — the service user's home directory (typically `/home/agentconsole`). If you installed Agent Console under a different path, update `{{HOME}}` so both `WorkingDirectory` and the `PATH` environment entry resolve correctly.
- `{{BUN_PATH}}` — the absolute path to the **unified** bun binary both `ExecStart` and `EMBEDDED_AGENT_BUN_PATH` execute (Issue #1222). This is the `/usr/local/bin/bun` copy from the step above, **not** the service user's own `~/.bun/bin/bun` — the template substitutes the same value into both lines, so passing the service user's own path here would defeat the unification. Must exist and be executable before installing the unit (`scripts/setup-multiuser-for-ubuntu.sh` fails closed on this; a manual render does not, so verify it yourself with `sudo test -x /usr/local/bin/bun`).
- `{{ENTRY_PATH}}` — the absolute path to the **unified** embedded-agent bundle `EMBEDDED_AGENT_ENTRY_PATH` short-circuits to (Issue #1668). This is the `/usr/local/lib/agent-console/embedded-agent.js` copy from the step above. An independent knob from `{{BUN_PATH}}` (different physical resource, different FHS location) — not derived from it. Unlike `{{BUN_PATH}}`, there is no fail-closed existence check inside the server itself; verify it yourself before restarting -- but **not** with a root-side `test -r`: root bypasses DAC read checks (including parent-directory traversal) so a root-side check passes even when no OTHER elevation-target user could read the file, which is the exact defect Issue #1668 is about. Probe from an unprivileged user's view instead — `runuser -u nobody -- test -r /usr/local/lib/agent-console/embedded-agent.js && echo readable` (root-only, no sudoers policy needed; any real elevation-target user hits the same wall as `nobody` would). This is the same gate `scripts/update-and-deploy-for-multiuser-ubuntu.sh` runs automatically before every restart.
- `{{PORT}}` — the TCP port the server listens on (e.g. `8080`).
- `{{AUTH_COOKIE_SECURE}}` — `true` or `false`. Set to `true` if all access is over HTTPS or via `http://localhost`; set to `false` for plain-HTTP access on a trusted network. See [TLS, `NODE_ENV`, and secure contexts](#tls-node_env-and-secure-contexts).

> `NODE_ENV=production` is set unconditionally by the template and enables the
> web UI. The auth cookie's `Secure` attribute is controlled separately by
> `AUTH_COOKIE_SECURE` above. `EMBEDDED_AGENT_BUN_PATH={{BUN_PATH}}` (Issue
> #1222) — the same substitution as `ExecStart`, not an independent value —
> so it always matches whatever binary the server itself just started from.
> `EMBEDDED_AGENT_ENTRY_PATH={{ENTRY_PATH}}` (Issue #1668) is a sibling
> substitution for the embedded-agent bundle file, independent of `{{BUN_PATH}}`.

> **Note**: A separate per-user systemd template
> (`scripts/agent-console.service.template`) exists for single-user
> deployments that run under `systemctl --user`. The multi-user template
> here is for system-wide deployments that run as the `agentconsole` service
> user and spawn per-user PTYs via `sudo -u <user>`.

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable agent-console
sudo systemctl start agent-console
```

Check status:

```bash
sudo systemctl status agent-console
# Should show "active (running)"

# View logs
sudo journalctl -u agent-console -f
```

### macOS (launchd)

Create a launchd plist:

```bash
sudo tee /Library/LaunchDaemons/com.agentconsole.server.plist > /dev/null << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.agentconsole.server</string>
    <key>UserName</key>
    <string>agentconsole</string>
    <key>WorkingDirectory</key>
    <string>/var/agentconsole/agent-console</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/bun</string>
        <string>run</string>
        <string>start</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>AUTH_MODE</key>
        <string>multi-user</string>
        <key>PORT</key>
        <string>8080</string>
        <key>HOST</key>
        <string>0.0.0.0</string>
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/var/agentconsole/agent-console.log</string>
    <key>StandardErrorPath</key>
    <string>/var/agentconsole/agent-console.err</string>
</dict>
</plist>
EOF

sudo launchctl load /Library/LaunchDaemons/com.agentconsole.server.plist
```

## Reverse proxy: forward the original `Host`

State-changing `/api` requests go through a [same-origin guard](design/multi-user-shared-setup.md#same-origin-guard). Browsers that do not send `Sec-Fetch-Site` are checked by comparing the host of the `Origin` header with the request's `Host` header. If you put a reverse proxy in front of Agent Console, it must forward the original `Host` header; otherwise such a browser's same-origin requests are refused with `403`. `X-Forwarded-Host` is not consulted. The WebSocket upgrade paths (`/ws/app` and `/ws/session/...`) are checked by the same rule, so the proxy must forward the original `Host` on them as well.

For nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
}
```

If the public URL uses a non-default port, use `$http_host` instead of `$host` so the port is preserved. Requests from non-browser callers (no `Origin`, no `Sec-Fetch-Site`) are not affected.

## Step 5: User Account Requirements

Each user who accesses Agent Console needs:

1. **An OS user account** — Standard user account on the machine. No special groups or permissions needed.
2. **A home directory** — For storing SSH keys, API keys, shell configuration, etc.
3. **A shell** — One of the shells listed in the sudoers rule (`/bin/sh`, `/bin/bash`, `/bin/zsh`).

Users do **not** need:
- sudo access
- Knowledge of the `agentconsole` service user
- Any Agent Console-specific setup in their account

Their existing environment (`.bashrc`, `.zshrc`, SSH keys, git config, API keys) works automatically because PTY processes run as their user via `sudo -u <user> -i`, which loads their login shell profile.

The same rule applies to a `claude-sdk` embedded worker's project MCP servers: under multi-user mode, `.mcp.json` `${VAR}` placeholders resolve from the EXECUTING user's login-shell profile, never from the server process's environment (exporting a variable on the service unit does nothing); a server whose placeholder does not resolve still appears in the worker panel with its status rather than vanishing.

### Default `0700` home directories work as-is

User home directories at the OS default mode `0700` (Debian/Ubuntu
`HOME_MODE 0700`, private to the owner) work with **no permission change**.

When the server starts a PTY it spawns `sudo -u <user> -i` for the session's
working directory. The privileged spawn performs its pre-exec `chdir` into a
neutral, always-traversable directory (`/`) while still the service user, and
the real `cd` into the session's working directory happens in the inner login
shell that already runs **as the target user**. The service user therefore never
needs to enter another user's private directory — the target user can always
enter their own home — so you do not need to loosen home permissions for
multi-user mode. Worktree directories created by the server are owned by the
service user and likewise need no change.

## Step 6: Verify the Setup

After starting the server, check the following:

```bash
# 1. Server is running
curl http://localhost:8080/api/config
# Should return JSON with "authMode": "multi-user"

# 2. Login works (replace with a real OS user/password)
curl -X POST http://localhost:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username": "alice", "password": "alice-password"}'
# Should return user info and set auth cookie

# 3. PTY processes run as the correct user
# (Log in via browser, open a terminal worker, run `whoami`)
# Output should be the logged-in user's username, not "agentconsole"
```

> For an automated, end-to-end version of these three checks (plus per-user PTY
> isolation), run the Docker verification: `scripts/verify-multiuser-docker.sh`
> (see [`docker/README.md`](../docker/README.md)). This is tier 2 of
> `.claude/rules/os-environment-coupling.md` Discipline 4; the systemd stack
> is tier 3 and must never run on the host that carries the production unit;
> the deploy command's screen (below) is tier 4.

## Re-running the bootstrap script against an existing deployment

**Read the live systemd unit before re-running `setup-multiuser-for-ubuntu.sh`
on a host that is already serving.** The script renders a unit from its own
defaults and refuses to overwrite a differing one:

```
error: /etc/systemd/system/agent-console.service exists and differs from the
rendered template; re-run with --force to overwrite
```

That refusal is the safety mechanism working. `--force` overwrites the unit
**with the script's defaults for every parameter you did not pass explicitly** —
so a value that was set once at install time and never recorded anywhere else
is silently replaced.

The port is the sharp edge: the script's default is `8080`, and a deployment
running on any other port will be moved to `8080` by a bare `--force`, breaking
the URL its users have. Before re-running:

```bash
# 1. Read what is actually deployed.
cat /etc/systemd/system/agent-console.service

# 2. Preview what the script would write, without touching anything.
sudo bash scripts/setup-multiuser-for-ubuntu.sh --port <live-port> --force --dry-run

# 3. Diff the rendered unit (printed between the "Rendered unit" markers)
#    against the live one, and carry over every parameter that differs —
#    not just the port.
```

Environment lines such as `AUTH_COOKIE_SECURE` and `HOST` are part of the unit
and are subject to the same replacement.

**Prefer the narrowest operation that achieves the goal.** Re-running the whole
bootstrap to pick up one new provisioning step is rarely the right tool — it
also re-syncs the application tree and re-renders sudoers. If the change you
need is a single file, apply that file. For example, the `/usr/local/bin/bun`
copy the script performs for `EMBEDDED_AGENT_BUN_PATH` (Issue
[#1221](https://github.com/ms2sato/agent-console/issues/1221)) is, on its own:

```bash
sudo install -m 0755 ~agentconsole/.bun/bin/bun /usr/local/bin/bun
```

Since Issue #1222, this same file is also what the server's own `ExecStart`
runs from — replacing it refreshes the binary the server picks up on its
**next** restart, not the already-running process (systemd does not hot-swap
a running executable). Follow the copy with `sudo systemctl restart
agent-console` if you want the server itself, not just the next
embedded-agent worker, to pick up the newer bun version.

**Prefer `--upgrade-bun` for an ordinary version bump (Issue #2322).** The
one-liner above is still the documented fallback (e.g. to install a bun build
other than the one currently pinned), but for the common case —
`.bun-version` / `docker/bun-sha256.txt` moved and production should follow —
the deploy script fetches and installs that exact release itself,
checksum-verified via `docker/fetch-bun.sh`, immediately before the restart
that picks it up:

```bash
scripts/update-and-deploy-for-multiuser-ubuntu.sh --upgrade-bun
```

`--upgrade-bun` additionally needs `curl` and `unzip` on the host (same as
`rsync`, this repo does not install them automatically -- `sudo apt-get
install -y curl unzip` if missing); the script checks for both up front and
exits before touching the build directory if either is absent.

Without `--upgrade-bun`, every ordinary deploy still reports the drift: a
`WARN` line naming both the live and the pinned version, printed in the
script's `==> Bun version` section, never blocking the deploy.

(Lesson: Sprint 2026-07-18b — a smoke-test procedure said to re-run the
bootstrap script to provision `/usr/local/bin/bun`. Two things were wrong.
The provisioning step existed only on the un-merged PR branch, so running the
script from `main` could never produce the file; and the live unit used a
non-default port, so the `--force` needed to get past the unit conflict would
have moved the running service. The one-line `install` above was the whole
requirement.)

## Iterative Updates (after the initial setup)

After the bootstrap script has completed once, ongoing source-code updates,
the restart, and the post-deploy verification are all performed by **one
command**, run as your own login user (not under a top-level `sudo` -- the
script elevates each privileged step itself, and its readability probes
depend on that; Issue #1690):

```bash
# Default invocation (matches bootstrap defaults: agentconsole / port 8080).
scripts/update-and-deploy-for-multiuser-ubuntu.sh

# Overrides (env vars; the one CLI flag is --upgrade-bun, see above).
# AGENT_CONSOLE_PORT here is only a FALLBACK for V5's health check, used when
# the live unit's own PORT= cannot be read (Issue #1761) -- when it can, the
# live unit's port always wins, and a mismatched override is reported as a
# WARN, not silently used.
AGENT_CONSOLE_PORT=9000 \
AGENT_CONSOLE_SERVICE_USER=ac-svc \
  scripts/update-and-deploy-for-multiuser-ubuntu.sh
```

The full list of override env vars is documented in the script's top comment.
The script builds from a pinned commit, not from the source-repo's working
tree: it `git archive`s the commit into a per-deploy build directory and
installs, builds and copies from there. It does not fetch itself, so update
the source-repo's remote-tracking refs first, then run the script:

```bash
git -C ${AGENT_CONSOLE_DATA_ROOT}/source-repos/agent-console fetch origin
scripts/update-and-deploy-for-multiuser-ubuntu.sh
# or pin an exact commit instead of origin/main:
AGENT_CONSOLE_DEPLOY_SHA=<sha> scripts/update-and-deploy-for-multiuser-ubuntu.sh
```

Confirm the commit via the printed `DEPLOY_SHA` line (and its subject) in the
script's `==> Pre-check` step before the build proceeds. An unknown SHA, or an
`origin/main` that does not resolve, stops the script with exit 1 before
anything is built or changed.

### The post-deploy screen and its exit code

The script ends with a seven-line screen, one line per check, and exits with
the worst code it observed. Read the screen; the exit code is the same
information for automation:

```
==> Post-deploy verification
  PASS  V0 data-root-ownership
  PASS  V1 unit-env-drift
  PASS  V2 entry-path-readable
  PASS  V3 mainpid-identity
  PASS  V4 unit-active
  PASS  V5 health
  PASS  V6 journal-digest
  RESULT: 7 PASS, 0 FAIL, 0 SKIP -> exit 0
```

| Line | Meaning | Exit code contribution |
|---|---|---|
| `  PASS  <check>` | the check ran and the system is right | -- |
| `  FAIL  <check>: <reason>` | the check ran and the system is wrong; the reason and the remedy are on that line and indented beneath it where it ran | `1` |
| `  SKIP  <check>: cannot run: <reason>` | the check could not run (a missing tool, a refused elevation) -- not a verdict about the unit; fix what it names and re-run | `2` (only when nothing FAILed) |
| `        WARN: ...` / `        INFO: ...` | an annotation under a PASS line (V1's ExecStart warning, V6's `AUTH_COOKIE_SECURE=false` note); never changes the exit code | -- |

Exit `0` = every check passed. Exit `1` = at least one FAIL. Exit `2` = at
least one SKIP and no FAIL. Every check runs even after a failure, so the
screen is always complete.

The seven checks (spec: the "Post-deploy verification -- checks enumerated"
table in `docs/design/elevation-verification-tiers.md`; each is a
fixture-tested subcommand of `scripts/lib/setup-multiuser-checks.sh`):

| Check | What it reads | Runs |
|---|---|---|
| V0 `data-root-ownership` | mechanizes the "Data-root ownership pre-deploy check" below: every directory at a walked position under the data root is owned by the service user (an unprivileged `find`, pruned below `worktrees/`) | **before the restart, fail-closed** -- a FAIL here aborts the deploy with no restart |
| V1 `unit-env-drift` | every `Environment=KEY=` in `scripts/agent-console-multiuser.service.template` is present in the live unit's effective environment (`systemctl show -p Environment`, drop-ins included); `ExecStart` on a binary other than `EMBEDDED_AGENT_BUN_PATH` is a WARN | **before the restart, fail-closed** -- a FAIL here aborts the deploy with no restart |
| V2 `entry-path-readable` | `/usr/local/lib/agent-console/embedded-agent.js` and its `.map` are readable by an unprivileged user (`runuser -u nobody`) | after the restart |
| V3 `mainpid-identity` | the unit's main process runs the same binary as `EMBEDDED_AGENT_BUN_PATH` (the production `compareBinaryIdentity`, run as the unit's `User=` and `Group=`) (the unit's MAIN process is the `bun run start` wrapper; the child that spawns embedded agents is covered by V6) | after the restart |
| V4 `unit-active` | `systemctl is-active` is `active`; otherwise `systemctl status` and the last 20 journal lines are attached | after the restart |
| V5 `health` | `GET http://localhost:<port>/api/config` is HTTP 200 with `"authMode":"multi-user"` (polls up to 10 s); `<port>` is read from the live unit's own `PORT=` at V1 (`resolve_health_port`), not a script default -- `AGENT_CONSOLE_PORT` is only a fallback for a unit that does not declare `PORT=` (Issue #1761) | after the restart |
| V6 `journal-digest` | since the restart, the journal has `Server starting` (production), `User mode initialized` (multi-user) and `Server listening`, and no `EMBEDDED_AGENT_BUN_PATH` warning | after the restart |

`bun run start` (root `package.json`) resolves `bun` by the binary that
actually invoked it (`$npm_execpath`), not by a bare-name `PATH` lookup --
so a service-user `~/.bun/bin/bun` ahead of `/usr/local/bin` on the unit's
`Environment=PATH=` no longer changes which binary serves `dist/index.js`
(Issue #1776).

### Who re-renders the unit, and when

**The deploy script never renders the systemd unit.** The unit's single
writer is `scripts/setup-multiuser-for-ubuntu.sh` (its Step 7 renders the
unit from the template, diffs it against the live file, and overwrites only
with `--force`). A template change -- a new `Environment=` line, a changed
`ExecStart` -- therefore reaches an existing host **only through a setup
script re-run**, and V1 is the trigger that tells you it is due. When V1
prints

```
  FAIL  V1 unit-env-drift: template key(s) missing from the live unit's effective Environment: EMBEDDED_AGENT_ENTRY_PATH -- ...
```

the deploy has stopped before the restart (the previous deploy keeps
running). Apply the canonical remedy, then run the deploy command again:

```bash
# 1. Preview the re-render with the SAME parameters the host was set up with
#    (the port is the sharp edge -- see "Re-running the bootstrap script"
#    above); only the unit should differ.
sudo bash scripts/setup-multiuser-for-ubuntu.sh --dry-run --force --port <live-port>

# 2. Apply it.
sudo bash scripts/setup-multiuser-for-ubuntu.sh --force --port <live-port>

# 3. Deploy again: V0 and V1 pass, the restart happens, V2-V6 run.
scripts/update-and-deploy-for-multiuser-ubuntu.sh
```

Operator-specific `Environment=` lines that are not in the template (a
shared-account username, an SSH agent socket, a Slack token) do **not**
belong in the generated unit file, where a re-render replaces them: put
them in a `.service.d/` drop-in (`sudo systemctl edit agent-console`, as
the shared-account section below does). A drop-in survives every re-render
by construction, and V1 counts a key supplied by a drop-in as present,
because it reads the unit's *effective* environment. The same drop-in
mechanism is V1's bridge remedy when a re-render must wait: add the
missing `Environment=` line(s) there, `systemctl daemon-reload`, and deploy
again.

**The script also copies `dist/embedded-agent.js` (+ `.map`) to the unified
entry path on every invocation** (step 6/7, right after the deployed-commit
marker write and the Bun version drift report, from the deploy target -- not
a second independent read from the source repo), and fails closed on that
path's readability right before V1 (Issue #1668) -- the same shape as the
bun-binary copy above, applied to
the application bundle instead of the language-runtime binary. No separate
operator action is needed for this; it happens automatically as part of the
ordinary update cycle.

Every deploy script (`update-and-deploy-for-multiuser-ubuntu.sh`,
`update-and-deploy-for-ubuntu.sh`, `update-and-deploy-for-mac.sh`) writes the
deployed commit's SHA and an ISO-8601 UTC timestamp to `<deploy-target>/.deploy-sha`
(line 1: SHA, line 2: timestamp), written after `rsync --delete` so it
survives the next deploy's rebuild of the target tree. The running server
reads this marker once at startup and exposes it read-only as `deployedSha` on
`GET /api/config` (`null` when no marker is present, e.g. `bun run dev`),
letting an operator confirm which commit a given instance is actually running
without shelling in to read the file directly.

## Multiple Repositories on the Same Instance

A single multi-user (production or dev) instance can host more than one
registered repository at the same time. Each repository keeps its own
`source-repos/<repo-name>` directory under `AGENT_CONSOLE_DATA_ROOT` and its
own `repositories/<owner>/<repo>/worktrees/<...>` tree, and sessions for each
repository run side by side from the shared `agentconsole` server process.

Operator implications:

- When inspecting the running process tree (`ps -ef | grep AGENT_CONSOLE_SESSION_ID`)
  before stopping or restarting an instance, expect to see active delegated
  sessions for any of the registered repositories — not just the one whose
  worktree the operator was using most recently. Stopping the instance
  terminates all of them.
- The dev instance's repository registry is independent of the production
  instance's registry. A repository registered against
  `/var/lib/agent-console-dev/` is not visible from the production server on
  port 8080, and vice versa.
- The Orchestrator's `list_repositories` MCP call returns only the registry of
  the instance the calling session is hosted on. To inventory the other
  instance, query that instance's UI or its `source-repos/` directory
  directly on disk.

The Sprint 2026-06-30 retrospective surfaced this as implicit knowledge: a
running `dev-multiuser.sh` was found to host sessions from a sibling
repository the agent had no prior visibility into, which complicated a
restart proposal. Documenting the multi-repo property up front avoids
that surprise.

## GitHub Webhook Setup (multi-user)

For inbound GitHub webhook configuration on the systemd instance — including the
`EnvironmentFile=-` pattern that survives the deploy script's `rsync --delete` —
see the README's
[GitHub Webhook Integration → Multi-user mode (Ubuntu / systemd) recipe](../README.md#multi-user-mode-ubuntu--systemd-recipe).

The short version: place the secret under
`/home/<service-user>/.config/agent-console/secrets.env` (outside the deploy
target), reference it from the systemd unit with `EnvironmentFile=-`, then
`systemctl daemon-reload && systemctl restart agent-console.service`.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTH_MODE` | `none` | `none` for single-user, `multi-user` for multi-user mode |
| `PORT` | `3457` | Server port. `3457` is the dev fallback; pick any port for production (this guide uses `8080`). |
| `HOST` | `0.0.0.0` | Bind address. Defaults to all interfaces; set to `127.0.0.1` to restrict to localhost. |
| `AGENT_CONSOLE_HOME` | `~/.agent-console` (single-user); `/var/lib/agent-console` (multi-user, Issue [#830](https://github.com/ms2sato/agent-console/issues/830)) | Config and database directory. The SQLite database is `<AGENT_CONSOLE_HOME>/data.db`; the JWT signing secret is `<AGENT_CONSOLE_HOME>/jwt-secret` (auto-generated, mode 0600, on first start). Under multi-user, the bootstrap script sets this explicitly on the systemd unit. |
| `NODE_ENV` | _(unset)_ | Set to `production` for browser-based deployments: it enables the web UI **and**, by default, marks the auth cookie `Secure`. The `Secure` cookie then needs a secure context — HTTPS, or `http://localhost` — see [TLS, `NODE_ENV`, and secure contexts](#tls-node_env-and-secure-contexts). |
| `AUTH_COOKIE_SECURE` | _(unset)_ | Tri-state override for the auth cookie's `Secure` attribute, decoupling it from `NODE_ENV`. Unset → follows `NODE_ENV` (default); `false` → never `Secure` (for trusted-network plain-HTTP deployments); `true` → always `Secure`. Invalid values fail fast at startup. See [Plain HTTP on a trusted network](#plain-http-on-a-trusted-network-auth_cookie_secure). |
| `PTY_PROVIDER` | _(unset; server default `bun-terminal`)_ | Override for the PTY backend. Valid values: `bun-terminal` (default; the `Bun.spawn({ terminal: ... })` provider, Bun ≥ 1.3.5) or `bun-pty` (the bun-pty native shared library). Stage 2 (Issue [#827](https://github.com/ms2sato/agent-console/issues/827)) flipped the compiled default to `bun-terminal`; `bun-pty` remains selectable for one release as a rollback escape hatch, with Stage 3 (Issue [#828](https://github.com/ms2sato/agent-console/issues/828)) removing it. The backend migration was evaluated under Issue [#824](https://github.com/ms2sato/agent-console/issues/824). The bootstrap script exposes this as `--pty-provider <name>` (or env `AGENT_CONSOLE_PTY_PROVIDER`); when unset, the rendered systemd unit omits the entry entirely so the server falls back to its compiled default. Invalid values are rejected at bootstrap time before any system state is touched. |
| `AGENT_CONSOLE_MCP_AUTH` | _(unset)_ | Mode for missing-MCP-token handling on EVERY `/mcp` request (transport-level gate, Issue #1269): `off`, `warn`, or `enforce`. Unset resolves to `warn` for every `AUTH_MODE`, including multi-user (Sprint 2026-07-16, PR #1109; restoring `enforce`-by-default is not planned — see the closed Issue #1107 for the prerequisites). Setting `enforce` explicitly while `AUTH_MODE` is not `multi-user` fails server startup with a configuration error: `resolveMcpAuthMode` rejects the combination because MCP bearer tokens for terminal-agent workers are only minted when `AUTH_MODE=multi-user` (`worker-manager.ts`'s mint gate — see [Ruling 2](design/embedded-agent-worker.md#transport-level-authn-gate-issue-1269)), so enforcing without it would reject every terminal-agent MCP call outright; this is a deliberate fail-fast, not a bug. See [MCP authentication mode](#mcp-authentication-mode-agent_console_mcp_auth) below — most deployments should leave this unset. |
| `EMBEDDED_AGENT_BUN_PATH` | `process.execPath` (the running server's own bun binary) | Absolute path (or bare command name) used to invoke `bun` when spawning the embedded-agent worker's loop subprocess. Defaulting to `process.execPath` (Issue #1291) is exact by construction in single-user/dev: it is literally the same binary file the server itself is running, with no PATH lookup involved. Multi-user mode MUST set this to an absolute path (e.g. `/usr/local/bin/bun`) because the subprocess runs inside an elevated, non-interactive login shell that does not source `.bashrc` and cannot resolve a user-local `~/.bun/bin/bun` by bare name (Issue #1221; see [`.claude/rules/os-environment-coupling.md`](../.claude/rules/os-environment-coupling.md)). `scripts/setup-multiuser-for-ubuntu.sh` sets this to the SAME value as `ExecStart` (Issue #1222) — the server process and the embedded-agent subprocess always execute the identical file, so drift between them is structurally impossible; re-run the setup script after a `bun upgrade` to refresh which version that shared file is. |
| `OUTBOUND_TLS_CA_FILE` | _(unset)_ | CA bundle the server's own outbound HTTPS (Slack webhooks) and the embedded-agent loop's provider calls verify against. Unset uses `/etc/ssl/certs/ca-certificates.crt` when it exists, else Bun's bundled list, silently. A path uses that file and **refuses to start** if it is missing or unreadable; a relative path is resolved against the server's working directory. The literal `bundled` forces Bun's bundled list. See [Outbound TLS trust](#outbound-tls-trust-os-ca-bundle). |

| `AGENT_CONSOLE_SHARED_USERNAME` | _(unset)_ | **Ignored since Release 2.** Shared accounts are registered and bound to repositories through the Settings UI / `/api/shared-accounts` (DB-backed), not this variable — `sharedAccountsAvailable` now reflects whether the DB-backed set is non-empty, and which account a repository's shared sessions run as is decided by that repository's binding, never by this variable. If this variable is still set on the unit, the server logs a startup warning asking the operator to remove it (and a second warning if the DB-backed set is empty, since then shared sessions are disabled even though the variable is set). Provision the OS account with `scripts/setup-shared-account.sh`, then register and bind it per [Shared Account Setup](#shared-account-setup-shared-sessions). Removing this variable from the unit file is a separate, owner-gated deploy step — it is not required for the feature to work, only for the warning to stop. |

The full list of server variables is defined in
[`packages/server/src/lib/server-config.ts`](../packages/server/src/lib/server-config.ts).

## Outbound TLS trust (OS CA bundle)

Bun ships its own CA list inside the runtime and cannot replace it process-wide, so a CA incident (for example the eMudhra intermediate-key compromise of October 2026, fixed only by upgrading to Bun 1.4.4) is otherwise cured only by a Bun release. To let OS package updates govern trust instead, the server's own outbound HTTPS passes the OS bundle explicitly (`fetch` with `tls: { ca }`).

- **Default.** Nothing to configure on Ubuntu/Debian: `/etc/ssl/certs/ca-certificates.crt` is used when it exists. If it does not exist, Bun's bundled list applies, silently. An OS bundle that exists but cannot be read is a configuration error and refuses boot (the path is in the message); set `OUTBOUND_TLS_CA_FILE=bundled` to override.
- **Override.** Add `Environment=OUTBOUND_TLS_CA_FILE=/path/to/bundle.crt` to the systemd unit (owner step; the unit template is not changed by default). A configured file that is missing or unreadable makes the server refuse to start, with the path in the message. `OUTBOUND_TLS_CA_FILE=bundled` forces Bun's bundled list. The file must be readable by every spawn user (the OS bundle is world-readable).
- **Embedded-agent loop.** The server hands the resolved path to the loop as `AGENT_CONSOLE_TLS_CA_FILE` in the loop's spawn environment (not in the `init` line). The loop's `Bash` tool strips it.
- **`bun install` / `bunx` (owner step).** Set `cafile` under `[install]` in the service user's `~/.bunfig.toml` (for example `cafile = "/etc/ssl/certs/ca-certificates.crt"`). The repository's own `bunfig.toml` deliberately does not, because it is read on every host, including macOS developer machines where that path does not exist.
- **Already OS-governed.** `gh` (Go TLS) and `git` (libcurl) subprocesses use the OS roots natively.
- **Cannot be passed a CA; tracks upstream releases.** The `claude` CLI (used by `claude-sdk` workers through the Agent SDK and by terminal agents) carries its own trust handling and stays on the CLI's release cadence. Any library-internal connection that does not accept a `ca` from outside falls in this class. The `packages/server/src/__tests__/outbound-tls-sweep.test.ts` pin fails when a new unrouted outbound call site appears in the server or the loop.
- **`bun build --compile`.** No executable is built this way in the repository, so there is nothing to rebuild; an executable built this way would embed the runtime and its CA list.

## TLS, `NODE_ENV`, and secure contexts

For browser access there are **two independent concerns**. Conflating them leads
to the wrong conclusion that "a trusted private network means plain HTTP is
fine" — it is not.

**Concern 1 — confidentiality (don't send passwords in the clear).** OS
passwords are POSTed to `/api/auth/login`. The transport carrying them must be
private. This is satisfied by **either** TLS (HTTPS) **or** an already-trusted
network path: a VPN / zero-trust overlay (e.g. Cloudflare WARP), an SSH tunnel,
or pure loopback. On such a network, TLS is not required *for confidentiality*.

**Concern 2 — the `Secure` cookie / browser secure context.** A single flag,
`NODE_ENV=production`, controls two coupled behaviors:

- The auth cookie is issued with the `Secure` attribute. By default this follows
  `NODE_ENV === 'production'`, but it can be decoupled with the
  `AUTH_COOKIE_SECURE` override (see [Plain HTTP on a trusted
  network](#plain-http-on-a-trusted-network-auth_cookie_secure) below).
- The bundled web UI is served only in production (`index.ts` gates static file
  serving on `isProduction`). With `NODE_ENV` unset the server exposes the
  API/WebSocket but **not** the login UI.

Because any browser deployment needs `NODE_ENV=production` (for the UI), the
cookie is `Secure` by default, and a browser sends a `Secure` cookie **only to a
secure context**: an `https://` origin, or `http://localhost` / `http://127.0.0.1`.
This is decided purely by the URL's scheme and host — **it does not matter how
safe the network is**. A WARP-protected `http://<internal-host>:<port>` still
drops the cookie and login fails — unless you explicitly relax the requirement
with `AUTH_COOKIE_SECURE=false` (see below).

### Decision table

| How the browser reaches the server | Confidentiality | `Secure` cookie sent? | Works? |
|---|---|---|---|
| `https://<host>` (TLS terminated anywhere — internal CA, Cloudflare, reverse proxy) | ✅ TLS | ✅ (https origin) | ✅ |
| `http://localhost:<port>` (directly, or a forward/tunnel that makes the origin appear as localhost) | ✅ loopback/tunnel | ✅ (localhost = secure context) | ✅ |
| `http://<non-localhost host>:<port>` plain HTTP — **even on WARP/VPN/internal LAN** | ✅ if on a trusted net | ❌ dropped | ❌ login fails |
| `http://<non-localhost host>:<port>` plain HTTP **with `AUTH_COOKIE_SECURE=false`** — only on a trusted net | ✅ if on a trusted net | ➖ sent without `Secure` | ✅ |

So on a trusted private network you have three valid options: terminate TLS to
get an `https://` origin; have each member reach the server as
`http://localhost:<port>` (e.g. a per-machine port-forward from the host/VM, or
`ssh -L <port>:localhost:<port> <host>`); **or**, when the network itself is
already trusted, set `AUTH_COOKIE_SECURE=false` so the cookie is issued without
`Secure` and plain-HTTP non-localhost logins work (see below). Without that
override, pointing browsers at a plain-HTTP non-localhost URL does **not** work,
regardless of how private the network is.

### Plain HTTP on a trusted network (`AUTH_COOKIE_SECURE`)

When members access the server directly at `http://<internal-host>:<port>` over a
network that is already private (e.g. Cloudflare WARP, a VPN, or a zero-trust
overlay), confidentiality is covered by the network layer, but the browser still
drops the `Secure` auth cookie, so login never persists. To support this topology,
set `AUTH_COOKIE_SECURE=false`: the auth cookie is then issued **without** the
`Secure` attribute, and plain-HTTP logins work.

```bash
# Trusted private network, plain HTTP, no app-level TLS:
NODE_ENV=production AUTH_MODE=multi-user AUTH_COOKIE_SECURE=false <start command>
```

`AUTH_COOKIE_SECURE` is tri-state:

| Value | Effect |
|---|---|
| _(unset, default)_ | `Secure` follows `NODE_ENV` — `Secure` in production, not otherwise. No change from historical behavior. |
| `false` | Cookie issued **without** `Secure`, regardless of `NODE_ENV`. |
| `true` | Cookie **always** `Secure`, regardless of `NODE_ENV`. |

Any other value fails fast at startup. When `AUTH_COOKIE_SECURE=false` is combined
with `NODE_ENV=production`, the server emits a loud startup warning naming the risk.

> **⚠️ Only on a genuinely trusted network.** Disabling `Secure` means the session
> cookie is transmitted over plain HTTP, so any untrusted segment on the path
> enables session hijacking. Use it only where the network layer (WARP/VPN/overlay)
> already guarantees confidentiality — never on the public internet or an untrusted
> LAN.

When you do terminate TLS, do it in front of Agent Console (reverse proxy such as
nginx/Caddy, or a load balancer), forward both the HTTP routes and the WebSocket
upgrade (`/ws/*`), and set `APP_URL`/`HOST` accordingly.

> **Not empirically verified here.** The Docker verification in this repo uses a
> non-browser client with `NODE_ENV` unset, so the `NODE_ENV=production` +
> `Secure` cookie + browser path (whether `https` or `http://localhost`) was not
> exercised. The above reflects the documented browser secure-context behavior
> (W3C Secure Contexts treats loopback as potentially trustworthy) — confirm it
> in your own browser before relying on it for a deployment.

## Troubleshooting

### Every login returns 401, even with correct passwords (Linux)

Two causes, both on the server side:

1. **`pamtester` is not installed.** The Linux credential check shells out to
   `pamtester`; if it is missing, `MultiUserMode` cannot validate any password.
   Install it (see [Step 0](#step-0-install-pamtester-linux-only)) and confirm
   `/etc/pam.d/login` exists.
2. **The service user is not in the `shadow` group.** A non-root service user
   cannot verify other users' passwords without `shadow`-group membership (see
   [Why the `shadow` group is required](#why-the-shadow-group-is-required-linux)).
   Fix and restart the service:

   ```bash
   sudo usermod -aG shadow agentconsole
   sudo systemctl restart agent-console   # group change applies to a fresh process
   ```

The server log shows `pamtester: Authentication failure` followed by
`Login failed: invalid credentials` in both cases.

### "PTY spawn failed" after a successful login

This usually points to a PTY spawn-path regression or a sudoers / config
mismatch — **not** to home-directory permissions. A user's default `0700` home
is supported and needs no change; see
[Default `0700` home directories work as-is](#default-0700-home-directories-work-as-is).
Check that the service user's sudoers entry grants `NOPASSWD` login-shell access
to the target user and that the server log shows the `sudo -u <user> -i` command
it attempted.

### "This account is currently not available" when testing sudo

This is expected. The `agentconsole` user has `nologin` as its shell. Use `sudo -u agentconsole -s /bin/sh -c '...'` to run commands as the service user.

### "Sorry, user agentconsole is not allowed to execute..."

The sudoers configuration is missing or incorrect. Check:

```bash
sudo visudo -c -f /etc/sudoers.d/agentconsole
# Should say "parsed OK"

cat /etc/sudoers.d/agentconsole
# Should contain the agentconsole rule
```

### PTY processes run as `agentconsole` instead of the logged-in user

Verify that `AUTH_MODE=multi-user` is set in the server's environment. In `none` mode, all PTY processes run as the server process user.

### User's shell profile is not loaded

Make sure `sudo -u <user> -i` works for the target user. The `-i` flag creates a login shell, which loads the user's profile. This is also what a `claude-sdk` embedded worker's `.mcp.json` `${VAR}` placeholders resolve from — see [the note in Step 5](#step-5-user-account-requirements). Test:

```bash
sudo -u agentconsole sudo -u alice -i sh -c 'echo $HOME && echo $SHELL'
# Should show Alice's home directory and shell
```

### Permission denied on user's files

Verify the PTY process is running as the correct user:

```bash
# In a terminal worker, run:
whoami     # Should show the logged-in user
id         # Should show the user's UID and groups
ls -la ~   # Should be accessible
```

### Commands are refused because the permission policy could not be resolved

A refusal from the server (`run_process`, a conditional wakeup, a repository hook command) names the settings file, the problem and the fix, and a Todo item `Settings file needs a fix: <path>` is kept for the file. An embedded agent's own `Bash` tool answers with the same text, fixed at the worker's activation, so a corrected file takes effect at the next activation. Agents list every problem with the `check_sandbox_settings` MCP tool. An operator checks before or after a deploy, as the service user:

```bash
bun scripts/check-sandbox-settings.ts [--user <name>] [--project <path>]
```

It prints every finding, for one account or every account with a login shell and a uid of 1000 or more, and exits 0 when nothing refuses commands, 1 otherwise. A file that cannot be read names only the kind of error; the raw error is in the server log (`Failed to read sandbox settings`). The refusals are also logged; grep the server log for one of these messages and read the `err` field of the entry:

- `Failed to resolve Bash permission rules for run_process; refusing the call`
- `Failed to resolve Bash permission rules for an embedded run_process target with no live incarnation; refusing the call`
- `Failed to resolve Bash permission rules for a conditional wakeup; refusing the check`
- `Failed to resolve Bash permission rules / sandbox policy for a hook command; refusing the call`
- `Failed to resolve embedded agent sandbox config` (logged when an embedded agent is activated; its later refusals use this result, so reactivate the agent after fixing the file)

For the settings that cause this, see "User-visible behaviour changes" in [the sandbox design document](design/embedded-agent-os-sandbox.md#user-visible-behaviour-changes).

### A worktree's branch shows as `(unknown)`

In multi-user mode, a failed branch read is swallowed into `(unknown)` rather than failing loudly. If you see this, check the server log for a `warn`-level line from the `git` logger naming the `cwd` and inspect the logged error's actual content: the warn names the error; a dubious-ownership message is the identity gap, anything else is a different fault (the path not being a git repo, a timeout, etc.). See [Issue #1623](https://github.com/ms2sato/agent-console/issues/1623).

## Source Repo Group-Writability (Linux multi-user)

When `git worktree add` runs as the requesting user (Issue #838 / PR #843),
two things must be true for it to succeed against a source repo owned by
the service user (`agentconsole`):

1. The user's gitconfig must trust the source repo path. The server
   bootstraps this automatically (`git config --global --add safe.directory
   <repoPath>`, mitigation A from Issue #838); operators do not need to
   configure it.
2. The user must be able to **write** to `.git/refs/`, `.git/packed-refs`,
   etc. (Issue #838's mitigation C — group writability).
   **As of Issue #845, `registerRepository` automatically applies this
   configuration in multi-user mode** at repository-registration time. The
   server runs the equivalent of the four commands below as the service
   user, idempotently (re-registering a configured repo is a no-op):

```bash
# Applied automatically by the server in multi-user mode (Issue #845).
git -C <repo-path> config core.sharedRepository group
find <repo-path>/.git -type d -exec chmod g+rwxs {} +
chmod -R g+rw <repo-path>/.git
chgrp -R agent-console-users <repo-path>/.git
```

### Bare source repositories

A source repo can also be a **bare** repository (`git clone --bare`): it has
no working tree, and its git directory is the repository root itself, so
there is no `<repo-path>/.git`. Create one by hand and register it through
`POST /api/repositories`:

```bash
# Run all four as the user who owns the repository (the server never writes into it).
git clone --bare --config core.sharedRepository=group <url> ${AGENT_CONSOLE_DATA_ROOT}/source-repos/<name>
git -C ${AGENT_CONSOLE_DATA_ROOT}/source-repos/<name> config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git -C ${AGENT_CONSOLE_DATA_ROOT}/source-repos/<name> fetch origin
git -C ${AGENT_CONSOLE_DATA_ROOT}/source-repos/<name> remote set-head origin -a
```

`git clone --bare` writes no `remote.origin.fetch` (and no tracking refs), and
branch listing, the default branch and ahead/behind need them, so the last
three commands are part of the recipe (line 4 fails on an empty upstream and
may be skipped until it has a branch). Registration **refuses** a bare
repository that has an `origin` URL but no `remote.origin.fetch`, and its error
message quotes those commands; registration itself never writes into the
repository (the only server-side write is the server's own global
`safe.directory` list, as before). A bare repository with no `origin` registers
as is. Registration then accepts the bare path and applies the same
group-writability configuration to the repository root. The bare variant of the
four group-writability commands (the git directory is the repo root):

```bash
git -C <repo-path> config core.sharedRepository group
find <repo-path> -type d -exec chmod g+rwxs {} +
chmod -R g+rw <repo-path>
chgrp -R agent-console-users <repo-path>
```

A bare repository has no main worktree (decided, option (ii) in
`docs/design/source-repo-storage-model.md` section 5): the dashboard shows no
"main" row for it, sessions are created on linked worktrees only, and the server
refuses the bare directory itself as a session location. Source files the server
needs (the README for description generation and the repository's
`.agent-console/` templates) are read through git from the object store at
`origin/<default branch>`, so they reflect the repository as of its last
`fetch origin`; a bare repository whose fetch refspec is missing is read at
`HEAD`. Non-bare repositories are unchanged.

The clone form has a **Bare repository** checkbox (default off; the request
field is `bare` on `POST /api/repositories/clone`) that runs, as the requesting
user and as one command line, a clone with the refspec plus `remote set-head`:
`git clone --bare` with `--config core.sharedRepository=group` and
`--config remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*` (the refspec
is set at clone time, which makes the clone itself write the `origin/*`
tracking refs), then `remote set-head origin -a`. The manual recipe above keeps
its four lines. A non-zero exit from any step
fails the clone job and the partially created directory is removed. The `set-head` step is skipped when the clone has no remote-tracking refs (an empty upstream), so an empty repository registers exactly as a non-bare clone does and becomes usable after its first push and fetch; worktree creation refuses it with the existing empty-repository error until then. The
directory name carries no `.git` suffix, and with the box unchecked the clone
command is unchanged.

A cloned source repository is owned by the user who cloned it, top directory
included: the clone job first reserves the target directory with a plain
`mkdir` run as the requesting user, so `source-repos/` must be group-writable
(`2775`, group `agent-console-users`, as the setup script creates it); on a host
where it is not, the clone request fails at that step with a message naming this
requirement, before anything is cloned. The server's auto-apply step runs as the
service user, so its `chmod`/`chgrp` on a user-owned tree fail with a `WARN` only;
group-writability of such a repository comes from `core.sharedRepository=group`
at clone time and its group from the `2775` parent's setgid bit.

**Keeping a bare source repository current.** The server fetches
`origin/<base>` itself when it creates a worktree, so delegation does not depend
on a manual sync. To keep the local default branch current as well (it is used
by the fetch-failure fallback and the ahead/behind count, and a bare clone's
`refs/heads/<default>` otherwise stays at clone time), run, in the bare
directory:

```bash
git fetch origin
if git worktree list --porcelain | grep -qx 'branch refs/heads/main'; then
  echo "main is checked out in a linked worktree; local main left as is (update it through that worktree when safe)"
else
  git fetch origin main:main
fi
```

Nothing can drift on a bare repository itself (no index, no working tree), but
a linked worktree that has `main` checked out can: git 2.35 and later (production and this host run 2.43) refuse the second fetch while a linked worktree has `main` checked out (`refusing to fetch into branch`); git 2.34 does not check a bare repository at all and would move the branch under that worktree, which is why the procedure checks `git worktree list --porcelain` first instead of depending on a git version floor nobody pins. The skipped
step costs nothing for delegation, the first command has already updated the
remote-tracking refs and the server bases new worktrees on `origin/<base>` after
its own fetch. It does leave local `main` behind, and the server falls back to
the local branch as the base when that fetch fails, so bring `main` up to date
through the linked worktree that holds it (for example
`git -C <that worktree> merge --ff-only origin/main`) when that is safe; until
then that fallback is stale.

### Manual fallback (operator step)

The auto-apply step requires the server process (`agentconsole`) to either
own the repo or be in its group. When neither holds — e.g., the repo was
cloned by a different operator account whose primary group differs — the
auto-apply logs a `WARN` (with the exact remediation commands embedded)
and proceeds with registration. Apply the same commands manually as a
privileged user:

```bash
sudo -u agentconsole git -C <repo-path> config core.sharedRepository group
sudo find <repo-path>/.git -type d -exec chmod g+rwxs {} +
sudo chmod -R g+rw <repo-path>/.git
sudo chgrp -R agent-console-users <repo-path>/.git
```

For a bare repository replace `<repo-path>/.git` with `<repo-path>` in the
last three commands (the git directory is the repository root).

### Pre-#845 source repos

Source repos registered before Issue #845 landed retain the registration
record but were not touched by the auto-apply step. Two options:

- **Re-register**: unregister and re-register through the UI (or
  `DELETE /api/repositories/:id` + `POST /api/repositories`) to trigger the
  new auto-apply.
- **Run the manual fallback commands** above once per affected repo.

When [Issue #834](https://github.com/ms2sato/agent-console/issues/834)
(clone-as-user) lands, repos cloned via the in-app flow are owned by the
requesting user directly and neither the auto-apply nor the manual fallback
is required.

## Data-root ownership pre-deploy check (Linux multi-user)

Every session-data directory below `${DATA_ROOT}` (`_quick/`,
`repositories/<repo>/` when the repository has no parseable remote (a
one-segment slug), `repositories/<org>/<repo>/` otherwise (a two-segment
slug) — and the `outputs/`, `memos/`, `messages/`, `memory/` trees under
either shape) is created by the server through a trusted-root walker
(`ensureTrustedDirChain`, `packages/server/src/lib/trusted-dir.ts`;
[design](design/session-data-path.md) section 2), and so is the worktree
base directory below either slug shape (`repositories/<repo>/worktrees/` or
`repositories/<org>/<repo>/worktrees/`) — the `wt-NNN-XXXX` directories below
it are created by `git worktree add` as the requesting user and are NOT
walked. The walker creates each segment non-recursively
and `lstat`-verifies it on every write: a symlink or a non-directory at any
segment is rejected, and so is any directory **not owned by the service
user** — a group member can pre-plant a real directory at
`${DATA_ROOT}/_quick` as easily as a symlink, and the owner uid is what
distinguishes the server's own directory from a planted one. The walker
**fails closed**: the write is refused and the operation that needed it (an
agent activation, a memo save, an inter-session message, a worktree
creation) errors out.

That check also fails on a legitimately mis-owned tree left behind by an
earlier deploy (for example a `repositories/` created while the unit ran as
a different account, or a directory an operator created by hand as
themselves). Before deploying a build that carries the walker onto an
existing data root, list every directory under the two walked trees that is
owned by anyone but the service user:

```bash
sudo find /var/lib/agent-console/_quick /var/lib/agent-console/repositories \
  -maxdepth 5 -type d ! -user agentconsole ! -path '*/worktrees/*'
```

Substitute your `AGENT_CONSOLE_DATA_ROOT` / `AGENT_CONSOLE_SERVICE_USER`
overrides for the defaults. The start points are the two trees the walker
runs in, so `source-repos/` (setup-script-owned; interactive users clone
into it) and any other top-level directory an operator keeps under the data
root never appear. `-maxdepth 5` (counted from each start point) reaches the
deepest walked segments under a two-segment slug:
`repositories/<org>/<repo>/messages/<session>/<worker>` (depth 5),
`repositories/<org>/<repo>/memory/<definition>` (depth 4). Under a
one-segment slug the same trees sit one level shallower —
`repositories/<repo>/messages/<session>/<worker>` (depth 4),
`repositories/<repo>/memory/<definition>` (depth 3) — and under `_quick` the
`memory/<definition>/<cwd-slug>` and `messages/<session>/<worker>` trees sit
at depth 3; `-maxdepth 5` covers all three shapes. The `-path`
exclusion skips the `wt-NNN-XXXX` directories under `worktrees/` (created by
`git worktree add` as the requesting user); `worktrees` itself is still
listed.

**Read the listing by position, not by count — only an entry at a walked
position needs re-owning.** The walked positions are `_quick`,
`repositories`, a repository base (`repositories/<repo>` for a one-segment
slug, or `repositories/<org>` and `repositories/<org>/<repo>` for a
two-segment slug), the base's own `worktrees` directory, and the `outputs/`,
`memos/`, `messages/`, `memory/` directories under `_quick` or under the
base, together with the session / worker / definition directories the
server creates below `outputs/`, `messages/` and `memory/` (`memos/` holds
memo files directly -- `<sessionId>.md` -- and has no directories below it).

A walked position is not fully determined by depth alone: `repositories/<a>`
and `repositories/<a>/<b>` are ambiguous between "the base itself" and "an
ad-hoc child of a shallower one-segment base" at the same depth. The
resolution is by NAME, not just position — a segment named `outputs`,
`memos`, `messages`, `memory`, or `worktrees` (the names the walker itself
creates), or matching the session / worker id's UUID v4 shape under
`outputs/` or `messages/`, is what the walker actually created or verifies.
Anything else the command prints — a `templates/` directory, an operator's
ad-hoc directory under a repository base or under `outputs/` — sits at a
position the walker never creates or verifies, and needs no change. (The
`memory/<definition>` directory is walked for any single name below it,
since a builtin definition id such as `claude-sdk-builtin` and a quick cwd
slug are not UUIDs — this over-includes a little rather than under-include,
at the cost of at most one harmless re-own.) Re-own each entry at a walked
position before deploying:

```bash
sudo chown agentconsole:agent-console-users /var/lib/agent-console/<printed-dir>
```

The deploy script's `V0 data-root-ownership` check applies these name-aware
rules mechanically, before every restart -- see "The post-deploy screen and
its exit code" above. The manual `find` command above stays a
position-only listing: it prints every directory not owned by the service
user under the two walked trees, for a human to then read against the
NAME rules stated above. Running it by hand is still useful for a
pre-deploy preview; V0 is what makes the full classification a deploy-time
gate rather than a step an operator can forget or misjudge by hand.

A mismatch that reaches the running server is logged at `error` level by
the `trusted-dir` logger, with this exact message shape (the uid, the
expected uid, and the path vary):

```text
Trusted directory segment has unexpected owner uid=1001 (expected 998): /var/lib/agent-console/repositories/org/repo
```

The sibling rejections use the same prefix: `Trusted directory segment is a
symlink: <path>` and `Trusted directory segment is not a directory: <path>`.
Search the journal for `Trusted directory segment` to find any of them:

```bash
sudo journalctl -u agent-console --since "10 min ago" | grep "Trusted directory segment"
```

## Shared source-repos directory (Linux multi-user)

The bootstrap script (`scripts/setup-multiuser-for-ubuntu.sh`) creates an
empty shared directory at `${DATA_ROOT}/source-repos` (default
`/var/lib/agent-console/source-repos`) during Step 5, owned
`<service-user>:<shared-group>` with mode `2775` (setgid + group-writable).
This is the recommended location for cloning source repositories that
multiple OS users will share through Agent Console (Issue
[#833](https://github.com/ms2sato/agent-console/issues/833)).

### Why a shared location

The alternatives are operationally fragile:

- **An interactive user's `~/dev/<repo>`** works only when that home is
  world-traversable; it usually is not, and other interactive users in the
  shared group cannot read it.
- **An ad-hoc system path** (e.g., `/srv/repos/...`) works if perms are set
  by hand, but every operator invents their own convention.
- **The data root itself** is conflated with the worktree subtree that
  agent-console manages, making manual operator action there risky.

Cloning into `${DATA_ROOT}/source-repos` gives every interactive group
member and the service user a consistent place to read, fetch, and update
refs.

### Recommended clone procedure

The operator's interactive user (e.g., `alice`) must be in the
`agent-console-users` group **before** cloning so newly created files
inherit the shared group via the directory's setgid bit:

```bash
# Verify group membership first.
id -nG alice | tr ' ' '\n' | grep -Fxq agent-console-users \
  || sudo scripts/add-multiuser-user.sh alice  # then re-login

cd /var/lib/agent-console/source-repos

# Either: set the umask for this one shell so new files are 0664 / dirs 0775
( umask 0002 && git clone <upstream-url> <repo-name> )

# Or: let git apply the equivalent permission policy per-repo
git clone --config core.sharedRepository=group <upstream-url> <repo-name>
```

The `umask 0002` / `--config core.sharedRepository=group` step matters
because default umask `0022` produces files at mode `0644` — the service
user can read them, but the `git fetch` / ref-update path will not be able
to refresh `.git/refs/*` after the first push from another group member.

After the clone, register the absolute path through the UI's "Register
Repository" form (or `POST /api/repositories`). At registration time the
server runs the same `core.sharedRepository=group` + group-writable `.git`
configuration automatically (Issue #845 / PR #848) — see [Source Repo
Group-Writability (Linux multi-user)](#source-repo-group-writability-linux-multi-user)
for what gets applied and the manual fallback when the server cannot apply
it itself.

### Customizing the location

Operators who prefer a different absolute path can pass
`--source-repos-dir <path>` to the bootstrap script (or set
`AGENT_CONSOLE_SOURCE_REPOS_DIR`). The script applies the same owner /
group / mode and is idempotent. If a different layout already exists,
re-run with `--force` to reconcile owner / group / mode drift.

```bash
sudo scripts/setup-multiuser-for-ubuntu.sh --source-repos-dir /srv/agent-console-repos
```

## Migrating Pre-#838 Worktrees (Linux multi-user)

Issue #838 changes worktree creation so the resulting files are owned by the
requesting user (not the service user). New worktrees created after the
upgrade are owned correctly automatically; **existing worktrees created
before the upgrade remain owned by the service user** and will continue to
trigger `fatal: detected dubious ownership in repository` when the user runs
any git command inside them.

The fix is a one-time `chown` per pre-existing worktree. For each affected
worktree path:

```bash
sudo chown -R <user>:agent-console-users \
  /var/lib/agent-console/repositories/<org>/<repo>/worktrees/wt-NNN-XXXX
```

`<user>` is the OS username of the person who originally created the
worktree. If the session is still listed in the Agent Console UI, the
worktree row's owner can be inferred from the session's creator; otherwise
ask the user who has been working in that worktree.

After the chown, the user can run `git status` inside the worktree from
their PTY without further configuration. No restart of the server is
required.

This documentation-based migration is intentional: production multi-user
installs at the time of #838 had a small number of pre-existing worktrees
(per the bootstrap-script-era setup window), so a per-path operator step
costs less than a database-aware migration script. A scripted variant can
be added later if installs in the wild accumulate many pre-#838 worktrees.

## v43 Pre-Flight: Normalize Non-ISO8601 Session Timestamps

Migration v43 re-adds the two ISO8601 `CHECK` constraints on
`sessions.created_at` / `sessions.updated_at` that were silently dropped
during an earlier table rebuild (migration v19). Every production insert
path has always written both timestamps explicitly in the correct ISO8601
shape, so this migration's own pre-flight check is expected to find
nothing on any real deployment -- but the migration aborts rather than
silently rewriting data if it does find a row that would violate the new
constraint.

If the server fails to start after an upgrade with an error containing
`Migration to v43 aborted: N sessions row(s) carry a non-ISO8601
created_at/updated_at`, find the offending rows first (read-only, safe to
run at any time; while the server is stopped, run it as the service account):

```sql
SELECT id, created_at, updated_at FROM sessions
WHERE (created_at IS NOT NULL AND created_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
   OR (updated_at IS NOT NULL AND updated_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z');
```

Run it against the data directory's `data.db` with the `sqlite3` CLI (or
any SQLite client; see [Reading or Backing Up `data.db` While the Server
Runs](#reading-or-backing-up-datadb-while-the-server-runs)). A pre-flight backup of `data.db` is taken automatically
before this check runs (the same convention every table-rebuild migration
in this codebase follows), so the pre-upgrade database is preserved even
though the upgrade itself did not proceed.

For each offending row, decide the correct ISO8601 value (UTC,
`YYYY-MM-DDTHH:MM:SS.sssZ`) from the row's actual creation/update time,
then update **every** invalid column on that row -- the query above checks
both `created_at` and `updated_at`, and a row still fails the pre-flight
check (and migration v43 still aborts) if either one is left uncorrected:

```sql
-- Run only for a row whose created_at is invalid.
UPDATE sessions SET created_at = '2024-01-01T00:00:00.000Z' WHERE id = '<session-id>';

-- Run only for a row whose updated_at is invalid.
UPDATE sessions SET updated_at = '2024-01-01T00:00:00.000Z' WHERE id = '<session-id>';
```

Re-run the query above until it returns zero rows, then restart the
server -- migration v43 will proceed on the next startup.

## Reading or Backing Up `data.db` While the Server Runs

The database runs in SQLite's WAL mode, so it is **three files**: `data.db`,
`data.db-wal` and `data.db-shm`. Rows written recently can be in `data.db-wal`
only. The data directory must be on a local disk: WAL does not work on a network
file system. If the switch to WAL is refused, the server logs one warning
(`database_journal_mode`) and runs with the previous journal mode.

### Taking a backup

- **While the server runs,** never copy `data.db` with a file tool: the copy can
  miss rows. Take the backup as the service account, with the same bun the
  server runs (`ExecStart` of the unit; `/usr/local/bin/bun` below):

  ```bash
  sudo -u agentconsole /usr/local/bin/bun -e '
    import { Database } from "bun:sqlite";
    process.umask(0o077);
    const db = new Database("/var/lib/agent-console/data.db", { readwrite: true });
    db.run("PRAGMA busy_timeout = 5000");
    db.run("VACUUM INTO ?", ["/path/to/backup.db"]);
    db.close();
    console.log("backup written");
  '
  ```

  The backup is readable by the service account only. Keep it in a folder other
  users cannot write.

  Always use a new file name, in a folder the service account can write. Do not
  create the file beforehand: an empty file is written over and keeps the
  permissions it had. Success prints `backup written`. If a file with data is
  already there, it is not touched and the command fails with
  `output file already exists`.

  The `.backup` command of `sqlite3` works too, if it is version 3.51.3 or newer
  (`sqlite3 --version`). Run it as the service account, under `umask 077`, with a
  new file name. Do not point an older `sqlite3` at the live files.
- **Before an upgrade,** take a backup yourself. Not every schema migration
  takes one: going from schema version 57 to 61 takes none.
- **Before copying the files of a stopped server,** make sure no other program
  has the database open (an SQL tool you left running, for example). If one may,
  use `.backup` or `VACUUM INTO` instead.
- **After a clean stop,** `data.db` alone is complete. Check that no
  `data.db-wal` or `data.db-journal` is left; if one is, copy it with `data.db`.
- **After a crash,** copy `data.db` together with whichever of `data.db-wal`,
  `data.db-shm` and `data.db-journal` exist (the last one appears when the
  server was not in WAL mode).

### Restoring a backup

1. Stop the server and close every other program that has the database open (an
   SQL tool, for example): one that keeps the old file open can damage the
   restored one.
2. Move `data.db-wal`, `data.db-shm` and `data.db-journal` out of the data
   directory. An old `-wal` or `-journal` left there is replayed into the
   restored file.
3. Put the backup in place as `data.db`, owned by the service account. If the
   same backup set has a `data.db-wal` or `data.db-journal`, put that in place
   beside it too, with the same owner: it can hold rows, or undo a half-made
   write. Never take one from another set. It must be named `data.db-wal` (or
   `data.db-journal`): if the backup was kept under another name, rename the side
   file the same way as the database file.
4. Start the server.

Opening a backup made with `.backup` can create `-wal` and `-shm` files beside it.

### Trying an upgrade on a copy

> **Warning:** start a server on a copy of the database only on another
> machine, or in a container with its own process namespace. A second server on
> the same machine can end the running server's agents, even from another data
> directory, and it resumes the copy's sessions with their real agent commands
> ([#2699](https://github.com/ms2sato/agent-console/issues/2699)).

Also, before the copy's **first** start, pause every session in it and clear the
recorded server, so that it resumes no agent. Run this on the copy only, never on
the live `data.db` (replace the path):

```bash
bun -e '
  import { Database } from "bun:sqlite";
  const db = new Database("/path/to/copy/data.db", { readwrite: true });
  const now = new Date().toISOString();
  db.run("UPDATE sessions SET paused_at = coalesce(paused_at, ?), server_pid = NULL", [now]);
  db.close();
'
```

This stops the copy from resuming sessions. It does not cover other work the copy
carries, such as queued jobs and integrations, and it was not checked in
multi-user mode. It does not replace the separate machine or container.

### Other processes

- While the server runs in WAL mode (its log has `database_journal_mode` with
  `mode: 'wal'`), a tool that only reads is fine: it does not block the server's
  writes. In another mode a long read does block them: close the reader if
  writes fail. A tool that **writes** takes a lock. The server waits for up
  to 2 seconds for each blocked statement, then fails it with
  `database is locked`.
- The whole server stands still while it waits: terminals and every request stop
  for up to 2 seconds per blocked write.
- A statement that took 200 ms or more is logged as `Slow database statement`,
  with its duration and first keyword.
- **While the server is stopped,** open the database only as the service account,
  or work on a copy. Even a tool that only **reads** the database, run by another
  account (a member of the shared group, for example), can leave `data.db-wal` and
  `data.db-shm` of its own behind, and the server then does not start
  (`The server cannot write to the database`). Give the two files back to the
  service account and start again. Do not delete them: they can hold data.

If another process still holds the database when the server starts, and the wait
runs out, the server can exit and say so. Close that process and start the server
again. Do not delete `data.db`: it holds every session.

### Going back from schema version 61 to 57

An older version does not know some values that the newer one writes:

- A **one-shot timer** (`create_timer` with `fireAt`) is read as a repeating
  timer with an interval of zero, which types its notice into the agent without
  stopping. It has to be removed first.
- A stored **pause origin** goes stale, and after rolling forward again the
  server could resume a session that a person paused.

1. Stop the server.
2. Take a backup (above).
3. Run the following. It is one transaction. It first prints every one-shot
   timer that it removes (session, time and text), so that they can be made
   again later. In the block, replace the first word, `bun`, with the start of
   the backup command, `sudo -u agentconsole /usr/local/bin/bun` (your service
   account, and the bun in `ExecStart`):

   ```bash
   bun -e '
     import { Database } from "bun:sqlite";
     const db = new Database("/var/lib/agent-console/data.db", { readwrite: true });
     db.run("PRAGMA busy_timeout = 5000");
     db.transaction(() => {
       const lost = db.query("SELECT s.title, t.session_id, t.fire_at, t.action FROM timers t LEFT JOIN sessions s ON s.id = t.session_id WHERE t.fire_at IS NOT NULL ORDER BY t.fire_at").all();
       for (const timer of lost) console.log(JSON.stringify(timer));
       console.log("one-shot timers removed:", db.run("DELETE FROM timers WHERE fire_at IS NOT NULL").changes);
       console.log("pause origins cleared:", db.run("UPDATE sessions SET paused_origin = NULL").changes);
     }).immediate();
     db.close();
   '
   ```

4. Deploy the previous version.

The version with schema version 57 starts and runs on a file that is still in
WAL mode, so changing the journal mode is not required. Change it if the backups
that version takes before a migration must be complete: run step 2 of
[Going back to the previous journal mode](#going-back-to-the-previous-journal-mode)
after step 3 above and before step 4.

Sessions, repeating timers, TODOs and memos stay. Notices that the newer version
had stored but not yet delivered reach the agent as a digest that says they
arrived while the session was paused. Conditional wakeups made on the newer
version do not run on the older one; their rows stay and return when you roll
forward again.

Restoring the backup taken before the upgrade is the other way back. It needs
none of these statements, and loses everything done since that backup.

### Going back to the previous journal mode

Reverting the code alone leaves the file in WAL mode, and an older version's copy
taken before a migration would then be incomplete. To go back:

1. Stop the server.
2. With nothing else connected, run the following (bun, because the installed
   `sqlite3` may be older than 3.51.3). Replace the first word, `bun`, with the
   start of the backup command, `sudo -u agentconsole /usr/local/bin/bun`:

   ```bash
   bun -e '
     import { Database } from "bun:sqlite";
     const db = new Database("/var/lib/agent-console/data.db", { readwrite: true });
     db.run("PRAGMA busy_timeout = 5000");
     console.log(db.query("PRAGMA journal_mode=DELETE").get());
     db.close();
   '
   ```
3. Deploy the previous version.

### Known limits

- In a session whose folder contains the data directory, do not open `data.db`
  in the file viewer or the diff view: the server would lose its lock on the file,
  and a tool run afterwards could remove `data.db-wal` with rows in it
  ([#2657](https://github.com/ms2sato/agent-console/issues/2657)).
- A database too damaged to be read fully cannot be backed up before a
  migration, and the migration stops.
- `data.db-wal` grows while a reader never lets go. It is removed when every
  connection is closed.
- A second writer that holds its lock for more than 2 seconds still makes the
  server's write fail.
- Do not use a `sqlite3` older than 3.51.3 on the live files.

## Embedded-Agent Credentials (provider keys, MCP tokens)

Applies to deployments using [EmbeddedAgentWorker](glossary.md#embeddedagentworker)
(Agent Console's own in-process LLM-loop worker type, as opposed to a
terminal `AgentWorker` like Claude Code). Skip this section if you only use
terminal agents and never configure an `EmbeddedAgentDefinition`.

### `provider-keys.json` (LLM provider API keys)

`EmbeddedAgentDefinition.provider.apiKeyRef` names entries in
`<AGENT_CONSOLE_HOME>/provider-keys.json` (mode `0600`, owned by the service
user), shape:

```json
{
  "my-openai-key": "sk-...",
  "my-local-endpoint-key": "..."
}
```

v1 management is **manual editing only** — there is no UI or API for writing
this file. After creating or updating it:

```bash
sudo -u agentconsole touch /var/lib/agent-console/provider-keys.json
sudo -u agentconsole chmod 600 /var/lib/agent-console/provider-keys.json
sudo -u agentconsole $EDITOR /var/lib/agent-console/provider-keys.json
```

A dangling `apiKeyRef` (missing file, missing entry, or non-string value)
fails embedded-agent activation with an explicit error — it never silently
falls back to a keyless request. Keyless local endpoints (e.g. a same-host
Ollama server) do not need an entry here at all.

**Multi-user trust boundary (read before enabling a keyed provider in
multi-user mode).** A server-wide key delivered into a per-user subprocess is
readable by that OS user — stdin delivery prevents *incidental* leaks (argv,
env, other users), not exfiltration by the process's own user. v1 therefore
treats provider keys as **shared with every user permitted to run embedded
agents**; the definition-ownership rules controlling who can *configure*
agents do not control who can *read a key* once a worker runs as them.
Deployments that cannot accept this must not enable keyed providers in
multi-user mode until per-user keys (a post-v1 feature) land — keyless local
endpoints are unaffected.

### MCP authentication mode (`AGENT_CONSOLE_MCP_AUTH`)

Every agent process (embedded or terminal) that calls the built-in MCP server
is provisioned with a per-worker bearer token (see
[MCP Caller Token](glossary.md#mcp-caller-token)) — note this is distinct
from *binding a specific tool call to a specific claimed session*, which
only a handful of tools do (see below). The `AGENT_CONSOLE_MCP_AUTH` env var
controls how a MISSING token is treated — and, since Issue #1269, this is
enforced by a single transport-level gate in front of the `/mcp` endpoint
that **authenticates** every registered MCP tool call (list/read/write/mutate
alike, i.e. "is this caller anyone at all?"), not a subset:

| Value | Behavior |
|-------|----------|
| `off` | Tokenless calls proceed unchecked (pre-#878 behavior). |
| `warn` | Tokenless calls proceed, with a log line. **Default for every `AUTH_MODE`**, including multi-user, since Sprint 2026-07-16 (see Issue #1107). |
| `enforce` | Tokenless calls are rejected for every `/mcp` request, including `initialize` and `tools/list`, before any tool ever runs. Briefly the default for multi-user (`AUTH_MODE=multi-user`) starting at Phase 4; reverted to `warn` in Sprint 2026-07-16. Opt in explicitly with `AGENT_CONSOLE_MCP_AUTH=enforce` (requires `AUTH_MODE=multi-user` — see the startup-error note below). |

Separately from the transport-wide authentication gate above, a **smaller**
set of tools also perform **authorization** (session-ownership binding):
`delegate_to_worktree`, `remove_worktree`, `run_process`,
`create_conditional_wakeup`, and `send_session_message` compare the verified
caller's identity against the session id they were called with, via
`checkCallerOwnsSession`. At those 5 tools specifically, a
presented-but-mismatched token (the caller's verified identity does not own
the claimed session) is **always** rejected, regardless of this setting —
only the *missing-token* case is mode-dependent, and only for those 5 tools
does "missing token" carry ownership semantics at all. The other 17 tools
have no claimed-session concept to bind against; the transport gate above is
their only auth mechanism.

**Before Issue #1269 (fixed 2026-08-03), `enforce` only covered the small
set of MCP tools that claim a specific session** (`delegate_to_worktree`,
`remove_worktree`, `run_process`, `create_conditional_wakeup`,
`send_session_message`) — every other registered tool, including
state-mutating ones (`close_session`, `restart_all_agents`,
`update_repository`, and others), had no credential requirement at all,
regardless of this setting. **After the fix, `enforce` covers all
registered MCP tools structurally** — a newly-registered tool inherits the
same protection automatically, with no per-tool wiring. Deployments that
enabled `enforce` before this fix should treat that period as
effectively `warn`-equivalent for the tools outside the original five.

Since Issue #1555, `restart_all_agents` (both the `restart_all_agents` MCP
tool and the `POST /api/sessions/restart-all-agents` REST route) is scoped
to the sessions the calling user may operate — their own sessions, or a
shared-account session — in `AUTH_MODE=multi-user`; a tokenless MCP call is
refused outright (not silently downgraded to `warn`'s unscoped behavior)
when `AUTH_MODE=multi-user`.

Multi-user deployments do not need to set this variable — `warn` is the
default regardless of `AUTH_MODE`, and it still logs tokenless callers for
observability. The deployment model this project currently targets is a
team-of-trust, where the ops cost of `enforce` (existing-session token
re-delivery, Claude Code `headersHelper` per-OS-user wiring, a full dogfood
pass) outweighs the safety benefit today. Operators that want stricter
enforcement can set `AGENT_CONSOLE_MCP_AUTH=enforce` explicitly once every
agent path (embedded-agent via stdin `init`, terminal-agent via the token
file below, including `headersHelper` wiring per target user) carries a
token — see [Terminal-agent MCP token file](#terminal-agent-mcp-token-file-multi-user-mode)
below. Restoring `enforce` as the multi-user default is not planned; the
prerequisites are recorded in the closed Issue
[#1107](https://github.com/ms2sato/agent-console/issues/1107) and
reconsideration requires a fresh Issue.

**Startup error: `enforce` requires `AUTH_MODE=multi-user`.** Setting
`AGENT_CONSOLE_MCP_AUTH=enforce` explicitly while `AUTH_MODE` is not
`multi-user` (i.e. single-user mode) makes the server refuse to start, with
an error naming both variables. This is deliberate, not a bug: terminal-agent
MCP bearer tokens are only ever minted when `AUTH_MODE=multi-user`
(`worker-manager.ts`'s mint gate), so enforcing without it would reject
every terminal-agent MCP call outright — a silent downgrade to `warn` would
instead hand the operator a false sense of protection, which is exactly what
this setting exists to avoid. If you see this error at startup, either set
`AUTH_MODE=multi-user`, or remove the explicit `AGENT_CONSOLE_MCP_AUTH=enforce`
(leave it unset, or set it to `warn`/`off`) for a single-user deployment.

### Terminal-agent MCP token file (multi-user mode)

In multi-user mode, the server mints an MCP token for each terminal-agent
(`AgentWorker`, e.g. Claude Code) PTY at activation, writes it to a
user-owned `0600` file at `<target-user-home>/.agent-console/mcp-tokens/<workerId>.token`,
and passes only the file **path** to the spawned process via the
`AGENT_CONSOLE_MCP_TOKEN_FILE` env var — never the raw token via argv, an
elevation-embedded env var, or PTY-injected bytes (all three leak into
world-readable `/proc/<pid>/cmdline`, or into the persisted-and-broadcast
worker output stream). The file is deleted on the same events that revoke
the in-memory token: worker exit, kill, or delete.

**Operator setup: wiring the token into Claude Code's MCP client.** The
`AGENT_CONSOLE_MCP_TOKEN_FILE` env var only gets the token bytes onto the
target user's filesystem; Claude Code's own MCP client configuration still
needs to attach them as an `Authorization: Bearer <token>` header on its
`/mcp` HTTP requests. Claude Code's HTTP-transport `mcpServers` config
supports a `headersHelper` mechanism — a script Claude Code invokes to
produce dynamic header values (re-invoked on demand, e.g. after a rejected
request) — confirmed present in the installed CLI (verified directly against
the `claude` binary; consult Claude Code's own MCP documentation for the
exact `headersHelper` config schema, since it is not exposed via `claude mcp
add`'s CLI flags and may evolve across CLI releases). Configure it, per
target user, to read `AGENT_CONSOLE_MCP_TOKEN_FILE` and return
`{"Authorization": "Bearer <file contents>"}`. Until this is configured for a
given user, that user's terminal-agent MCP calls are tokenless; under the
current `warn` default (see above) they are merely logged and still succeed,
but a terminal agent's MCP-dependent tools (`delegate_to_worktree`,
`run_process`, `send_session_message`, etc.) return an authentication error
for that account once an operator opts into `AGENT_CONSOLE_MCP_AUTH=enforce`
(fail-closed, by design) — a terminal agent still starts normally and runs
either way. **Functionally verified** (2026-08-03, against a throwaway
multi-user instance): the helper does read the file and the resulting
`Authorization` header does reach `/mcp` carrying the exact matching token
— this was tracked as a prerequisite for Issue
[#1107](https://github.com/ms2sato/agent-console/issues/1107) (restoring
`enforce` as the multi-user default), not as a gate on general multi-user
support, and that prerequisite is now satisfied.

### Which credential an embedded agent ran with

The server writes one line per (re)start of an embedded agent's subprocess:

```bash
journalctl -u agent-console | grep 'Embedded-agent credential source'
```

Every line has `sessionId`, `workerId`, `engine`, `osUser` (the user the subprocess runs as) and `sessionOwner`.

- **`openai-api`** logs at activation, with `apiKeyRef`: the name of the provider key, or `null` when the definition has none. The key itself is never logged.
- **`claude-sdk`** logs at the **first turn**, not at activation: the engine only reports once the first prompt is in flight, so a worker that never received a prompt has no line. It adds `apiKeySource`, `claudeCodeVersion`, `accountInfo` (`ok` or `unavailable`) and, when the engine reports them, `apiProvider`, `organization`, `subscriptionType` and `tokenSource`.

| `apiKeySource` | Meaning |
|---|---|
| `ANTHROPIC_API_KEY` | An API key from that environment variable |
| `apiKeyHelper` | An API key returned by the configured `apiKeyHelper` |
| `/login managed key` | An API key created by `/login` with a Console account |
| `none` | No API key |

`none` does **not** tell you which credential was used instead: a claude.ai OAuth login, a bearer token (`ANTHROPIC_AUTH_TOKEN`) and a cloud provider all have no API key. Read `tokenSource` and `apiProvider` on the same line to tell them apart.

The values come from the subprocess, which runs as the session's user. The line is a record of what the engine reported, not a proof. It never contains an email address, key or token.

A worker stopped right after its first turn may log no credential line, because the account report can be lost when the subprocess exits before it completes.

## Shared Account Setup (shared sessions)

Optional. A **Shared Account** is a dedicated OS account that runs
[SharedSessions](design/shared-orchestrator-session.md) — sessions any
authenticated user can read and write. It is structurally an ordinary
account (real home, real login shell), distinct from both the service user
and individual users; its LLM-vendor authentication is API-key-based rather
than subscription-based. See `docs/glossary.md` for the term.

### 1. Provision the OS account

```bash
sudo scripts/setup-shared-account.sh agent-console-shared
```

The script is idempotent (safe to re-run) and accepts `--group <name>`,
`--shell <path>`, and `--dry-run` (previews without root). It:

- verifies the shared group exists (run the bootstrap script first if not);
- creates the account with a real home and a login shell the sudoers rule
  permits (`/bin/bash` by default — zsh and others are rejected because the
  elevation path invokes the target's login shell and the installed rule
  only allows `sh`/`bash`);
- locks the password (the account is a pure execution identity — humans
  authenticate as themselves; elevation into it is NOPASSWD via the service
  user's existing rule, so no sudoers change is needed);
- adds it to the shared group (required for the setgid data-root tree). It
  deliberately does NOT add the account to `shadow` and does NOT edit
  sshd_config — blocking SSH login with a `DenyUsers` entry is a
  recommended manual step the script prints.

### 2. Register the account with the server

Since Release 2, registration is DB-backed, not an env var: in the web UI
(**Settings → Shared Accounts**, visible only under `AUTH_MODE=multi-user`),
click **Register** and enter the OS username provisioned in step 1.
Equivalently, via the API:

```bash
curl -s -X POST http://localhost:<port>/api/shared-accounts \
  -H 'Content-Type: application/json' -H 'Cookie: <session cookie>' \
  -d '{"username":"agent-console-shared"}'

curl -s http://localhost:<port>/api/shared-accounts \
  -H 'Cookie: <session cookie>'   # lists every registered account with its bound-repository and session counts
```

Registration is refused in two cases, both interim safeguards until a
dedicated who-may-register allowlist lands: you cannot register your own
logged-in account (`400`), and you cannot register an account that already
has personal (non-shared) sessions attached to it (`409`, naming the
count), since that shape of history marks it as a human's account, not a
shared execution identity.

Then verify:

```bash
curl -s http://localhost:<port>/api/config   # expect "sharedAccountsAvailable":true
```

Registration is honoured only under `AUTH_MODE=multi-user`. No restart is
needed — registering (or unregistering) an account takes effect
immediately for the next session creation.

### 3. Configure LLM vendor credentials in the account's own home

The elevation path deliberately does not forward server env to spawned
PTYs, so vendor credentials must come from the shared account's own
login-shell init. Put exports in `~/.profile` — NOT `~/.bashrc`, which the
elevated inner shell (dash) never reads.

Example for AWS Bedrock with a long-term Bedrock API key, keeping the
rotating secret in its own file so rotation is a one-file overwrite:

```bash
sudo -u agent-console-shared -i

cat >> ~/.profile <<'EOF'
export CLAUDE_CODE_USE_BEDROCK=1
export AWS_REGION=us-east-1
[ -f ~/.bedrock-key.env ] && . ~/.bedrock-key.env
EOF

umask 077
cat > ~/.bedrock-key.env <<'EOF'
export AWS_BEARER_TOKEN_BEDROCK=<long-term Bedrock API key>
EOF

exit
```

Use a **long-term** Bedrock API key (short-term keys expire within 12
hours and will break unattended shared sessions). To rotate, overwrite
`~/.bedrock-key.env` with the new key and recreate running shared sessions
(PTYs read env at spawn time). Do NOT put `CLAUDE_CODE_*` or `AWS_*`
variables on the server's systemd unit — they do not reach elevated PTYs,
and `CLAUDE_CODE_*` on the server env triggers the direct-path unset-prefix
hazard (`packages/server/src/services/env-filter.ts`).

The same applies to Claude itself: a shared account authenticates with an
API key (Bedrock as above, or an Anthropic API key exported from
`~/.profile` the same way), never with a personal
Claude subscription login — a subscription is tied to one person and is not
for shared use.

### 3a. Give the account its own, narrowly scoped GitHub access

Everyone who can operate a shared session acts with the account's GitHub
credentials, so those credentials must not be a person's own. Never copy a
personal SSH key or a classic personal access token into the shared
account's home: that would let every operator of the session do anything
that person can do on GitHub.

- **git (clone / push)**: a per-repository **deploy key** — generate an SSH
  key in the shared account's home and add its public half under the
  repository's *Settings → Deploy keys* with write access. A deploy key
  reaches exactly one repository.
- **gh (Issues / PRs)**: a **fine-grained personal access token** limited
  to the bound repository (or repositories) with only the permissions the
  agent needs (typically Contents, Issues, Pull requests). Owned by a
  dedicated machine user when one exists; export it as `GH_TOKEN` from the
  shared account's `~/.profile` (the GitHub CLI's documented path for
  fine-grained tokens). Deleting one of the account's worktrees without
  `force` runs the open-PR check as that account, so this token must exist
  or the deletion is refused with a message naming the account.
- **Verify the boundary**, as the shared account: `git ls-remote` on the
  bound repository succeeds, and a write against a repository outside the
  scope is refused — use a disposable repository you control (for example
  `gh api -X POST repos/<you>/<disposable-repo>/issues -f title=probe`, and
  close the issue if the probe unexpectedly succeeds). Expect 403, or 404
  when that repository is private and invisible to the token. Read access
  to public repositories is not a scope leak — test a write.

### 3b. Claude's config directory (`CLAUDE_CONFIG_DIR`)

Claude Code keeps its transcripts and settings in `CLAUDE_CONFIG_DIR`, or in
`~/.claude` when that is unset. Which value a process gets depends on what
kind of worker runs it, for a user other than the server's own:

| Worker | A login profile and a repository environment variable both set it |
|---|---|
| Terminal agent (Claude Code) | the repository variable wins: it is exported after the login profile has run, and the agent's shell is not a login shell |
| Plain terminal | the login profile wins: the shell is a login shell and reads the profile again, silently overriding the repository variable |
| Embedded agent | only the login profile applies: repository variables are not given to embedded agents |

What `~/.bashrc` sets overrides both in a terminal agent's shell. For the
server's own user, a terminal agent also starts through a login shell, so
there the login profile silently overrides the repository variable.

Converting a session to a shared one reads this value for both accounts the
way their workers get it, and copies from one directory to the other. It is
refused, before the session is paused, when the value is not an absolute path,
when both accounts end up with the same directory, when the running CLI keeps
its files somewhere else than a new session would, or when the shared
account's directory does not exist or does not belong to it. Logging the
account in once (`claude`) creates that directory.

### 4. Bind repositories to a shared account

Which repository's shared sessions run as which registered account is a
per-repository **binding**, separate from registration (step 2). On a
repository's edit page, use the **Shared account** dropdown to bind that
repository to one of the registered accounts. Unbinding or changing a
binding never affects a session that already exists — only future session
creation. See
[Shared-Account Set and Per-Repository Binding](design/shared-orchestrator-session.md#shared-account-set-and-per-repository-binding-db-backed)
for the full design.

Equivalently, via the API:

```bash
curl -s -X PATCH http://localhost:<port>/api/repositories/<id> \
  -H 'Content-Type: application/json' -H 'Cookie: <session cookie>' \
  -d '{"sharedAccountUsername":"agent-console-shared"}'   # or null to unbind
```

Unregistering an account (`DELETE /api/shared-accounts/:username`) is
refused (`409`, naming the counts) while any repository is bound to it or
any session was created under it, regardless of how long ago it was
registered.

If `AGENT_CONSOLE_SHARED_USERNAME` is still set on the unit from a
pre-Release-2 deployment, remove it once every repository that needs a
shared account has one registered and bound — the server logs a startup
warning until then as a reminder, but keeps running either way. Removing
the unit's env var is a separate, owner-gated deploy step (see the
`AGENT_CONSOLE_SHARED_USERNAME` row above).

### 5. Verify

```bash
# Vendor auth works for the account itself
sudo -u agent-console-shared -i claude -p "hello"

# Full elevation chain delivers the login-init env (see Post-deploy Verification)
sudo -u agentconsole sh -c 'cd /home/agentconsole/agent-console && /usr/local/bin/bun scripts/smoke/check-multiuser-pty-env.ts agent-console-shared'
```

Finally, log in to the web UI as a regular user, open a repository bound
to the shared account (step 4), and create a worktree session with
**Create as shared session** checked (the checkbox appears only when that
repository has a shared account bound). Confirm `whoami` in the session
terminal reports the shared account and the agent responds via the
configured vendor.

With Claude Code, the folder-trust prompt appears once per shared account
and repository; answering yes in any session of that repository covers its
worktrees (measured with Claude Code 2.1.346). After a conversion, the
completion message is held until the prompt is answered in the terminal.

### 6. A conversion refused after an earlier attempt

Converting a personal session to a shared one copies its conversation into
the shared account. Each conversion records what it is about to create, and
the processes doing the copying, in
`<AGENT_CONSOLE_HOME>/conversion-manifests/<sessionId>.jsonl`.

- **"An earlier attempt to move this session is still copying. Retry later."**
  A copy process is still alive. Nothing needs to be done: retry once it has
  ended.
- **"An earlier attempt to move this session did not stop cleanly. ..."** The
  server killed a copy and could not confirm that it ended, or its record of a
  copy cannot tell whether that process still runs. It will not remove anything
  such a copy may still be writing. The message names a marker file,
  `<AGENT_CONSOLE_HOME>/conversion-manifests/<sessionId>.stop-unconfirmed`.

  1. **Check that no copy is running for the session.** The marker file and the
     server log line `A conversation copy process could not be confirmed to have
     ended` carry the process ids, where they are known. Look for those ids and
     for the copy commands, and stop any that survive:

     ```bash
     ps -o pid,pgid,user,lstart,args -p <pid>,<pid>
     pgrep -af 'tar .*(\.ac-carry-|-cf -)'
     ```

  2. **Remove the marker file, and only that file**, then convert again.

  Do **not** delete the manifest (`<sessionId>.jsonl`, beside the marker), and
  do not delete anything in the shared account's home. The next conversion
  removes exactly what the manifest lists and continues; without the manifest
  the leftovers cannot be told from the account's own files, and they refuse the
  conversion.

  If the marker file exists and the manifest does not, the conversion stays
  refused until the marker file is removed: find out why the manifest is missing
  first.

## Post-deploy Verification (smoke tests)

Smokes default `NODE_ENV=production` for logging only (Issue #1289); the
three that verify NODE_ENV-dependent behaviour
(`check-artifact-sandbox-boundary.mjs`, `check-artifact-server-story-e2e.mjs`,
`check-webhook-issue-label-routing.ts`) refuse to run without it set
explicitly -- no `NODE_ENV=production` prefix is needed on any of the
commands below.

**The first thing to read after a deploy is the deploy script's own
seven-line screen** (`  PASS  V0 data-root-ownership` ... `RESULT: 7 PASS`),
printed at the end of `scripts/update-and-deploy-for-multiuser-ubuntu.sh` and
described under "Iterative Updates" above: data-root ownership, unit drift,
entry-path readability, MainPID identity, unit active, health, journal
digest, in one invocation as the operator. The smokes below stay as they are
-- they go further (real elevated spawns, PTY env, orphan sweeps) and are
run by hand when the code paths they cover change.

Run the smokes after every deploy that touches a privilege-elevation code path
(`packages/server/src/services/user-mode.ts`, `env-filter.ts`, or
`scripts/setup-multiuser-for-ubuntu.sh`). Unit tests cover the inner-command
string shape, but only an on-host smoke can confirm what env the elevated
user actually sees -- which depends on distro `sudo` defaults, sudoers
config, and the target user's login shell init. Run the smokes from a checkout
that has had `bun install`: the deploy builds in a throwaway directory, so the
source repo is no longer installed by the deploy.

Prerequisite for the unprivileged-user readability checks referenced below
(both `scripts/update-and-deploy-for-multiuser-ubuntu.sh`'s own automatic
gate and the manual `runuser -u nobody -- test -r ...` verify commands
elsewhere in this guide): `runuser` (package `util-linux`, installed by
default on Debian/Ubuntu) must be present on the host.

### PTY env propagation check

```bash
sudo -u agentconsole bun scripts/smoke/check-multiuser-pty-env.ts <target-user>
```

Replace `<target-user>` with an OS user authorized in `/etc/sudoers.d/agent-console`
(any of the interactive users the multi-user deployment supports).

What it verifies (against the **real** machine -- real `sudo`, real sudoers,
real login shell init, real OS env):

- The color env (`TERM=xterm-256color`, `COLORTERM=truecolor`, `FORCE_COLOR=3`)
  reaches the inner shell. Without these, chalk-based CLIs (Claude Code, etc.)
  render in plain white.
- The elevated user's natural login env (`PATH`, `HOME`, `USER`, `LOGNAME`,
  `SHELL`) is correctly populated by `sudo -i`'s shell init -- NOT overridden
  by the service-account user's env.
- The target user's PATH includes their own home tree (typical for npm global
  or nvm setups where claude is installed under the user's home).

Exit codes:

- `0` -- all assertions passed
- `1` -- one or more assertions failed (details on stderr)
- `2` -- bad usage (missing target-user argument) or the smoke could not run
  (target user not in passwd, no home directory field, etc.). Distinct from `1`
  so operators can tell apart "the smoke ran and found a real problem" vs "the
  smoke could not even start".

The script imports `buildElevationArgs` directly from
`packages/server/src/services/elevation-args.ts`, the same helper production
uses in `MultiUserMode.spawnSudoPty`. Drift between what production sends to
`sudo` and what the smoke verifies is impossible by construction -- adding a
new env contribution in the helper propagates to both paths automatically.

The motivating regression (Issue #866) was a case where the service-account
user's `PATH` leaked into the elevated session and broke `claude` resolution
with `sh: 1: claude: Permission denied`. Future smoke checks land as sibling
scripts under `scripts/smoke/`.

### Login-shell sentinel protocol check

Agent workers launch through a login shell that first echoes a one-shot
sentinel line, then execs an interactive shell into which the worker-manager
injects the agent command. This smoke spawns a **real** PTY running a real
login shell, waits for the sentinel, injects a probe command, and asserts the
observable end state.

Direct mode (runs as the current user -- no elevation):

```bash
bun scripts/smoke/check-login-shell-sentinel.ts
```

Elevated mode (runs the target user's login shell through the elevation chain):

```bash
sudo -u agentconsole bun scripts/smoke/check-login-shell-sentinel.ts --elevated <target-user>
```

What it verifies (against the **real** login shell):

- The sentinel line is emitted exactly once, before the interactive shell.
- Command injection after the sentinel gate runs as the expected user
  (`whoami` matches the current user in direct mode, `<target-user>` under
  elevation).
- `PATH` is populated by login-shell init and (WARN-only) includes the user's
  own home tree.
- Negative: no probe output leaks before the gate, and the sentinel string
  never reappears after the gate.

Exit codes:

- `0` -- all assertions passed
- `1` -- the protocol ran but an assertion failed (the system is wrong)
- `2` -- bad usage, or the probe could not run at all. In `--elevated` mode
  this is how an unmet precondition surfaces (elevation not permitted, a
  password is required, or the target user cannot log in) -- distinct from `1`
  so operators can tell apart "found a real problem" vs "could not run".

Like the PTY env check, this script imports the production command builders
(`buildDirectSentinelShellCommand` / `buildElevatedSentinelCommand` from
`packages/server/src/services/sentinel-spawn-command.ts`) and the production
`bunPtyProvider`, so the spawn shape it exercises cannot drift from what
`SingleUserMode` / `MultiUserMode` actually spawn.

### Embedded-agent elevation check

Run before claiming multi-user support for
[EmbeddedAgentWorker](glossary.md#embeddedagentworker). It spawns the real
embedded-agent loop as a real second OS user via the production `spawnAsUser`,
with `AUTH_MODE=multi-user` forced on and `AGENT_CONSOLE_MCP_AUTH=enforce` set
explicitly by the script itself (`warn` is the default for every auth mode
since Sprint 2026-07-16, PR #1109; restoring `enforce`-by-default is not
planned, the prerequisites are recorded in the closed Issue #1107, so the
script does not rely on an unset value resolving to `enforce`; nothing needs
to be set in the environment you
run the command from), against a real `/mcp` endpoint running in `enforce`
mode -- and it proves enforcement itself, not only that enforcement leaves
token delivery working (Issue #1738; see the E1/E2 bullet below). Its
`--auth-mode warn` flag runs the same apparatus with the inverse assertion
(the polarity arm); the tier-2 verification container runs both arms, this
step runs the default one:

```bash
sudo -u agentconsole bun scripts/smoke/check-embedded-agent-elevation.ts <target-user>
```

What it verifies:

- The embedded-agent package resolves via the **package-resolution** path
  (`Bun.resolveSync('@agent-console/embedded-agent/package.json', ...)`), not
  the dev-only source-tree fallback — this is the one thing only a
  real-deploy-layout smoke can catch, since a dev checkout would silently
  exercise the fallback too.
- The loop completes its `init` handshake and reaches the `ready` state
  against the real, `enforce`-mode `/mcp` endpoint — proving `enforce` mode
  (see [MCP authentication mode](#mcp-authentication-mode-agent_console_mcp_auth)
  above; opt-in only since Sprint 2026-07-16, PR #1109) does
  not break the already-working embedded-agent token delivery.
- (Issue #1738) Enforcement itself, read back from the running instance:
  after `ready`, the same JSON-RPC `tools/call` of `list_sessions` is sent
  to the real `/mcp` port twice — tokenless (E1: refused with HTTP 401 and
  the gate's exact `AGENT_CONSOLE_MCP_AUTH=enforce` message, no warn line
  logged) and with the bearer token the loop itself presented (E2: admitted,
  200, a result). `--auth-mode warn` asserts the inverse of E1 (accepted,
  200, the gate's exact warn line logged) with E2 still admitted, so either
  arm run against the other's assertions fails — the effective mode is what
  the gate does to a tokenless call, not a configured string echoed back.
- Negative: neither the MCP bearer token nor the provider API key appear in
  `/proc/<pid>/cmdline` or `/proc/<pid>/environ` of the elevated subprocess,
  with an "actually executed" guard: an unread `cmdline` (process already
  exited, `/proc` unreadable) reports as a failure, not a pass; `environ` is
  searched when it can be read. Neither may appear in the cmdline of any
  descendant of that subprocess either, where the delivered command runs, and a
  live descendant whose cmdline cannot be read fails the run.
- (Issue #1694) Positive: scanning `/proc/*/environ` AS THE TARGET USER
  (through the real `runAsUser`, since another user's `environ` is EACCES
  for the server process) with the orphan sweep's exact match semantics
  (`grep -Fxz`), at least one live process carries the record
  `AGENT_CONSOLE_SESSION_ID=<activated sessionId>` — the worker's own
  identity reached the elevated tree, and that tree is now in the orphan
  sweep's population. A never-activated id is scanned in the same run and
  must match zero processes (negative control), so the positive result is
  attributable to this activation.
- (Issue #1222) When `EMBEDDED_AGENT_BUN_PATH` is configured to an absolute
  path, the LIVE `agent-console.service` systemd process is resolved via
  `systemctl show -p MainPID` and its actual executable (`/proc/<pid>/exe`)
  is asserted to be that same configured path — proving the running server
  really executes the unit-unified binary, not merely that two config
  strings happen to match. This replaces the pre-#1222 assertion that
  compared `${EMBEDDED_AGENT_BUN_PATH} --version` against the version at the
  conventional `${service_home}/.bun/bin/bun` path: once `ExecStart` and
  `EMBEDDED_AGENT_BUN_PATH` were unified to the same rendered value, that
  comparison became a file-vs-itself check that could never fail — it was
  **removed**, not repointed. See [`scripts/setup-multiuser-for-ubuntu.sh`
  §Step 4](#step-4-configure-the-service-linux) above for the unification. An
  unreadable LIVE process executable (a permission gap reading
  `/proc/<MainPID>/exe`, needing the unit's own `User=`/`Group=`, or root) and
  an unreadable CONFIGURED path are distinguished: each is a probe-cannot-run
  condition (exit 2) with its own message naming what to fix, rather than
  being reported as though the binaries differ.
- (Issue #1222, WARNING-only, never fails the smoke) A version difference
  between the configured `EMBEDDED_AGENT_BUN_PATH` and the service user's own
  `~/.bun/bin/bun` is reported, not failed. Unification removes drift
  *between the server and the embedded-agent subprocess* (both now execute
  the same file, verified above); it does not eliminate drift entirely — the
  service user's own bun install can still advance past the provisioned
  `/usr/local/bin/bun` after a `bun upgrade`. That is expected freshness (the
  deployed server deterministically stays on its provisioned version until
  `scripts/setup-multiuser-for-ubuntu.sh` is re-run), not a correctness bug.
- (Issue #1668, OPT-IN — set `EMBEDDED_AGENT_ENTRY_PATH` before invoking to
  exercise it, since this smoke's default checkout has no
  `dist/embedded-agent.js` sibling) When configured, a positive
  `/proc/<pid>/cmdline` assertion over the descendants of the spawned wrapper
  (the wrapper's own argv holds only a fixed boot line, because the command
  travels on stdin) — PAIRED in the same run with the `ready` assertion above
  (same activation, no separate re-run) — confirms the real elevated
  subprocess both received the configured path as an argv element AND
  actually executed it to a working init handshake as the
  second OS user. This closes the gap the smoke's own header comment
  documents: without this pairing, `resolveEmbeddedAgentEntryPath()`'s
  `'bundle'` branch (the one a real bundled production deploy takes) is
  never exercised by this smoke, only unit-tested against a fixture
  directory. Opt in with either — note the variable is set via `env`
  **after** `sudo -u agentconsole`, not as a `VAR=value` prefix before it:
  under Ubuntu's default `env_reset`, `sudo` resets the environment it
  hands to the target user, so a prefix assignment placed before `sudo`
  never reaches `bun` and the smoke would silently fall back to automatic
  resolution instead of exercising the short-circuit at all:
  ```bash
  # against a real build's bundle sibling
  bun run build
  sudo -u agentconsole env EMBEDDED_AGENT_ENTRY_PATH="$(pwd)/dist/embedded-agent.js" \
    bun scripts/smoke/check-embedded-agent-elevation.ts <target-user>

  # or, on a live multi-user host, the real unified path
  sudo -u agentconsole env EMBEDDED_AGENT_ENTRY_PATH=/usr/local/lib/agent-console/embedded-agent.js \
    bun scripts/smoke/check-embedded-agent-elevation.ts <target-user>
  ```
  **The bundle-sibling form is expected to FAIL against a real second
  `<target-user>` on a live multi-user host** — the path under the service
  user's own checkout is exactly the unreachable-to-other-users path Issue
  #1668 is about, so a real cross-user run reproducing that failure is the
  smoke's own detection power confirming itself, not a gotcha. Use the
  unified-path form for an actual pass/fail verification; the
  bundle-sibling form is for local, same-user (degenerate-mode) iteration
  only.

Exit codes: `0` all assertions passed, `1` an assertion failed (the system is
wrong), `2` bad usage or the smoke could not run (missing target-user
argument, target user unknown, spawn-launch failure; `EMBEDDED_AGENT_BUN_PATH`
configured to an absolute path that does not exist on disk, meaning the
bun-binary copy step from the setup guide/script has not been applied yet;
`EMBEDDED_AGENT_ENTRY_PATH` configured but not present on disk, meaning `bun
run build` has not been run or the unified copy step has not been applied
yet; or — Issue #1222 — `systemctl` / the `agent-console` unit's `MainPID` /
`/proc/<pid>/exe` could not be resolved, meaning the live-process check needs
the real production service active and reachable, distinct from an assertion
FAILURE which means the service IS running but on the wrong binary).

Passing the current process user as `<target-user>` runs in a degenerate
same-user mode where `spawnAsUser` bypasses elevation (target equals the
server user) — this still exercises everything except the actual OS-boundary
crossing, useful for a quick non-elevated sanity check before running the
real cross-user version.

### Boot-time `EMBEDDED_AGENT_BUN_PATH` reachability WARN (Issue #1291)

At boot, in `AUTH_MODE=multi-user` only, the server assesses `EMBEDDED_AGENT_BUN_PATH`
against its own running binary and logs a `WARN` (never a fatal error — the
server still starts and PTY sessions are unaffected) for anything that looks
wrong. The check covers four things:

1. **Identity** — does the configured path resolve to the exact same file
   the server itself is running (`/proc/self/exe`)?
2. **File reachability** — is the configured file itself executable by
   users other than its owner (the file's own other-execute mode bit)?
3. **Every containing directory's traversability** — is EACH ancestor
   directory in the resolved path, from its immediate parent up to `/`,
   traversable (other-execute bit set) by users other than its owner? A
   file can be world-executable while sitting inside a non-traversable
   directory (e.g. a `0750` home directory) — in that case no other user
   can ever reach the file, regardless of the file's own mode. This is
   checked separately from (2) because a file's own permissions say
   nothing about whether the path leading to it is walkable.
4. **Readability** — if the configured path (or any containing directory)
   cannot even be read (`EACCES`, `ENOENT`, etc.), the WARN names the OS
   error code rather than staying silent — nothing about (1)-(3) is
   determinable in that state.

**Operator note for hosts where the service user's home is not
world-traversable** (the common case — `scripts/setup-multiuser-for-ubuntu.sh`
creates the service user's home at the OS default, typically `0750`): if the
unit's `Environment=EMBEDDED_AGENT_BUN_PATH=` line is unset or points at the
service user's own `~/.bun/bin/bun`, the boot WARN fires with the "not
traversable" or "could not read" message above, because that path sits inside
the service user's own (non-traversable) home directory — even though the
*server itself* can execute that binary fine (it owns the directory), no
*other* elevation-target user can ever reach it. The fix is exactly what
[Step 4](#step-4-configure-the-service-linux) already provisions: set
`Environment=EMBEDDED_AGENT_BUN_PATH=/usr/local/bin/bun` (the setup script's
copy, world-traversable by construction — see
[`.claude/rules/os-environment-coupling.md`](../.claude/rules/os-environment-coupling.md)
Discipline 3) in the unit, then restart. A host whose unit was rendered before
this line existed, or whose `EMBEDDED_AGENT_BUN_PATH` was left unset, will see
this WARN at every boot until the unit is updated — that is the WARN doing its
job, not a false positive.

### Embedded-agent Bash env non-leakage check

Run before claiming multi-user support for the `Bash` builtin tool
([Built-in tools](design/embedded-agent-worker.md#built-in-tools-fast-follow),
FF-1b). Unlike the elevation check above, this smoke drives a full scripted
turn — a stub provider requests a `Bash` tool call (`env`), the loop executes
it as the real target OS user, and the result is fed back for a final
answer:

```bash
sudo -u agentconsole bun scripts/smoke/check-embedded-agent-bash-env.ts <target-user>
```

What it verifies:

- The `Bash` tool actually runs as the real target OS user — the captured
  `env` output's `USER=`/`LOGNAME=` line matches `<target-user>`, not the
  server-process user.
- (Issue #1694) The captured output carries EXACTLY this worker's own
  identity: `AGENT_CONSOLE_BASE_URL` (`http://localhost:<PORT>`, the origin
  of the MCP dial-back URL), `AGENT_CONSOLE_SESSION_ID` and
  `AGENT_CONSOLE_WORKER_ID` with the activated session's values, and no
  other `AGENT_CONSOLE_*` key (the smoke's session is a quick session with
  no parent, so `REPOSITORY_ID` / `PARENT_*` are correctly absent) — proof
  that the spawn-time injection (`buildAgentConsoleEnv`, exported inside the
  elevated inner command by `spawnAsUser`) AND `buildBashEnv`'s allowlist
  (`packages/embedded-agent/src/tools/env-cleaner.ts`) survive the real
  `spawnAsUser` -> login-shell-init -> loop-subprocess -> Bash-child chain,
  not just direct in-process unit test calls. Before #1694 this check was
  the pure negative "no `AGENT_CONSOLE_*` key at all", which the injection
  makes false by design. The checks are line-anchored
  (`AGENT_CONSOLE_<KEY>=`), not bare substring matches, so they do not
  false-positive on an ambient `SUDO_COMMAND` env var that may legitimately
  contain the literal text "AGENT_CONSOLE_" from the elevation invocation's
  own command line.
- Negative: the provider's fake API key does not appear in the captured
  output either.
- A silently-skipped assertion (the Bash tool-result event never observed) is
  treated as a failure, not a pass.

Exit codes: `0` all assertions passed, `1` an assertion failed (the system is
wrong), `2` bad usage or the smoke could not run (missing target-user
argument, target user unknown, spawn-launch failure).

Passing the current process user as `<target-user>` runs in a degenerate
same-user mode where `spawnAsUser` bypasses elevation — this still exercises
the full Bash tool-call round trip except the actual OS-boundary crossing.

### Elevated orphan-worker kill check

Run after every deploy that touches
`packages/server/src/services/privilege-elevation.ts`'s `killAsUser` or
`SessionInitializationService.killOrphanWorkers` (Issue #1197 Part A). Prior
to this helper, a server restart could not actually terminate an orphaned
worker PID that was spawned as a different OS user in multi-user mode —
`process.kill` raises `EPERM` for a cross-user PID, and (before the
companion `isProcessAlive` fix) that `EPERM` was misread as "already dead",
so the orphan was silently left running forever:

```bash
sudo -u agentconsole bun scripts/smoke/check-kill-as-user.ts <target-user>
```

What it verifies (against the **real** machine — real `sudo`, real target
process):

- `spawnAsUser` launches a real, long-lived `sleep` as `<target-user>`, and
  the smoke captures that process's own PID (not the outer `sudo`/`sh`
  wrapper PID `subprocess.pid` would report when elevated).
- `killAsUser` sends a real elevated `SIGTERM` to that PID and the process
  actually terminates (polled via `/proc/<pid>` existence, bounded to 5s).
- Negative: a second, unrelated `sleep` process spawned as the same target
  user survives the `killAsUser` call against the first one — proof the
  helper signals exactly the targeted PID (`kill -s <SIG> -- <pid>`), not
  something broader like a name-based `pkill`.

This smoke does NOT exercise `killAsUser`'s SIGTERM → SIGKILL fallback
orchestration (that lives in the caller,
`SessionInitializationService.killOrphanWorkers`, and is covered by unit
tests with an injected fake) or `isProcessAlive`'s ESRCH/EPERM distinction
(covered by `packages/server/src/lib/__tests__/process-utils.test.ts`,
which spies on `process.kill` directly and needs no second OS user).

Exit codes: `0` all assertions passed, `1` an assertion failed (the system
is wrong), `2` bad usage or the smoke could not run (missing target-user
argument, spawn-launch failure).

Passing the current process user as `<target-user>` runs in a degenerate
same-user mode where `spawnAsUser` / `killAsUser` bypass elevation — this
still exercises the full mechanism (spawn, PID capture, kill, negative
assertion) except the actual `sudo` OS-user-boundary crossing. Unlike the
smokes above, this degenerate mode does not require `AUTH_MODE=multi-user`
to be meaningful — the elevation bypass is evaluated independently of it,
based solely on whether `<target-user>` equals the server-process user.

### SESSION_ID marker orphan-process sweep

Run after every deploy that touches
`packages/server/src/services/orphan-process-sweeper.ts` or
`SessionInitializationService.sweepSessionProcesses` (Issue #1197 Part B).
`killOrphanWorkers` (Part A, checked above) only kills processes tracked via
a session's persisted `worker.pid` — the direct PTY wrapper process. A
worker's detached descendant processes (a `bun run dev` child, an MCP
subprocess, ...) are never in that PID set and leak forever across server
restarts. Every worker process already carries
`AGENT_CONSOLE_SESSION_ID=<sessionId>` in its environment, inherited by
every descendant; the sweep scans `/proc/[pid]/environ` for that marker,
tree-wide, and kills anything matching regardless of whether it was ever
tracked as a `worker.pid`:

```bash
sudo -u agentconsole bun scripts/smoke/check-orphan-sweep.ts <target-user>
```

What it verifies (against the **real** machine — real `sudo`, real
`/proc/<pid>/environ` read permissions, real target processes):

- `spawnAsUser` launches a real, long-lived `sleep` as `<target-user>` with
  `AGENT_CONSOLE_SESSION_ID=<generated-session-id>` set in its environment
  (the same marker every real worker process carries in production).
- `sweepOrphanProcesses` runs the marker-scan-and-kill script AS
  `<target-user>` — a real cross-user `/proc/<pid>/environ` read, which the
  server process itself cannot do directly — and actually terminates the
  marked process (polled via `/proc/<pid>` existence, bounded to 8s).
- Negative: a second, real process spawned as the same target user WITHOUT
  the marker survives the sweep — proof the sweep matches on the exact
  `SESSION_ID` record, not a broader name-based or substring match.

This smoke's distinct value versus Part A's `check-kill-as-user.ts` is
proving the marker-based **discovery** mechanism works end-to-end against
real `sudo` / real `/proc` read permissions — Part A never reads `environ`,
it only signals an already-known pid. This smoke does NOT exercise the
TERM → SIGKILL escalation path for a marked process that ignores SIGTERM
(covered by the real-process tests in
`packages/server/src/services/__tests__/orphan-process-sweeper.test.ts`,
which drive the sweep script directly via `Bun.spawn`, same-user, no
elevation needed to exercise the script's own grace/escalation logic) or
`SessionInitializationService.sweepSessionProcesses`'s best-effort
wrapping (covered by unit tests with an injected fake).

Exit codes: `0` all assertions passed, `1` an assertion failed (the system
is wrong), `2` bad usage or the smoke could not run (missing target-user
argument, spawn-launch failure, or a bounded phase exceeding its deadline).

Passing the current process user as `<target-user>` runs in a degenerate
same-user mode where `spawnAsUser` / `sweepOrphanProcesses` bypass
elevation — this still exercises the full mechanism (spawn, marker match,
kill, negative assertion) except the actual `sudo` OS-user-boundary
crossing and the cross-user `/proc/<pid>/environ` read permission.

### PTY master fd leak check

Run after every deploy that touches `packages/server/src/lib/pty-provider.ts`
or `packages/server/src/services/worker-manager.ts`'s `detachPty` (unlike the
other smokes above, this one is not privilege-elevation-specific -- it
verifies a resource-lifecycle contract of the default `bunTerminalProvider`):

```bash
bun scripts/smoke/check-pty-fd-leak.ts
```

What it verifies: `bunTerminalProvider` wraps `Bun.spawn({ terminal: ... })`,
whose returned `Bun.Terminal` handle owns the PTY master fd (`/dev/ptmx`).
Bun's native binding appears to release the fd via a GC finalizer once the
`Bun.Terminal` wrapper becomes unreachable, but production `InternalPtyWorker`
objects stay reachable (referenced via session/worker maps) for the life of
the worker, so incidental GC is not a reliable release path -- only an
explicit `Bun.Terminal.close()` call deterministically releases it.
`BunTerminalPtyAdapter.dispose()` performs that release and is wired into
both the adapter's own
`subprocess.exited`-triggered exit path and `WorkerManager.detachPty` (a
backstop for the case where a killed PTY's exit was never confirmed within
the kill timeout). The smoke runs 100 spawn/kill cycles through the
production `bunTerminalProvider` and asserts that both the process's own
ptmx-fd count (`/proc/self/fd`) and the kernel-wide allocated-pty counter
(`/proc/sys/kernel/pty/nr`) are flat (non-increasing) across the run,
confirming the master fd is actually released rather than merely
believed-released. See Issue #1196.

Exit codes: `0` all assertions passed, `1` an assertion failed (a leak was
observed), `2` bad usage / cannot run (non-Linux; the check depends on
`/proc`).

This smoke is scoped to `bunTerminalProvider` (the default `PTY_PROVIDER`).
The legacy native `bunPtyProvider` (`PTY_PROVIDER=bun-pty`) has a
similar-shaped leak on natural process exit, but rather than a standalone
fix, `bun-pty` itself is slated for full removal (Issue #828), which deletes
the leaky code path entirely -- out of scope here.

## Local Multi-User Dev Mode

`scripts/dev-multiuser.sh` (also runnable as `bun run dev:multiuser`) starts
a hot-reloading dev instance that **mirrors production multi-user ownership**
without touching the production data root. Unlike `bun run dev`
(single-user, runs as the developer under `~/.agent-console-dev`), this
script runs the server as the production service user (`agentconsole`) with
a parallel `/var/lib/agent-console-dev` data root.

Use this when:

- Verifying a feature that depends on the privilege-elevation chain
  (`runAsUser`, shared-group ownership, setgid inheritance,
  `sharedRepository=group`, server-side `safe.directory`).
- Iterating on UI code while preserving production-mirrored server-side
  ownership semantics. The developer's worktree is rsynced to
  `/home/agentconsole/agent-console-dev/` so the service user has its own
  source tree (mirroring production's `/home/agentconsole/agent-console/`).
  Client-side HMR (vite) works against the worktree as usual; server-side
  edits require re-running this script to re-sync.

### Prerequisites (one-time)

`scripts/setup-multiuser-for-ubuntu.sh` must have run on the host to create
the service user (`agentconsole`), the shared group (`agent-console-users`),
the sudoers configuration, and install the production systemd unit. The dev
script reuses all of these. In addition the developer's user must be a
member of the shared group:

```bash
sudo gpasswd -a $(whoami) agent-console-users
# start a NEW login session (or use `newgrp agent-console-users`) so the
# group is effective in the running shell
```

`rsync` must be installed (standard on most distros; `sudo apt install -y rsync`
if missing).

### Path layout

```text
/var/lib/agent-console-dev/              agentconsole:agent-console-users  drwxrwsr-x (2775)
/var/lib/agent-console-dev/source-repos/  same -- cloned repos land here
/var/lib/agent-console-dev/repositories/  same -- per-repo worktrees
/var/lib/agent-console-dev/uploads/        same -- uploaded files
```

Created idempotently on each run via `sudo install -d`, owned by
`agentconsole:agent-console-users` with mode `2775` (setgid + group-writable).
The developer accesses files through their membership in
`agent-console-users` plus setgid + `sharedRepository=group` -- the **same**
access path used in production.

### Ports

Default `3457` (server) / `5173` (client) mirror `bun run dev`. The
production systemd instance on `8080` is untouched. Only one dev instance
can run at a time (single-user `bun run dev` OR `bun run dev:multiuser`,
not both).

### How it works

1. **Pre-flight:** validate service user, shared group, current shell's
   effective group membership (caught via `id -nG` no-arg), `rsync`
   availability, and locate the service user's `bun` binary.
2. **Data root setup (idempotent):** ensure `/var/lib/agent-console-dev/`
   subtree exists with `agentconsole:agent-console-users` ownership and
   mode `2775`. Subsequent runs verify ownership AND mode; drifted entries
   (e.g., `0755` from a previous manual touch) are repaired in-place.
3. **Source rsync to service-user target:** `sudo rsync -a --delete
   --chown=agentconsole:agent-console-users` copies the worktree to
   `/home/agentconsole/agent-console-dev/`, owned by the service user.
   Excludes `node_modules`, `dist`, `.git`, `.claude/worktrees` (target gets
   its own node_modules via `bun install`). The developer's home directory
   permissions are NEVER modified.
4. **`bun install` in target** (as `agentconsole`): ensures the service user
   has its own dependency tree (correct platform binaries, matches what
   `agentconsole` can exec).
5. **Start vite client** (as the developer, from the worktree, port 5173).
6. **Start server** (as `agentconsole`, from the target, port 3457) with env
   mirroring the production systemd unit (`AUTH_MODE=multi-user`,
   `AGENT_CONSOLE_HOME=/var/lib/agent-console-dev`,
   `AUTH_COOKIE_SECURE=false`, `NODE_ENV=development`, `UMask=0002` via
   shell, `PATH=$SERVICE_HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin`).
7. **Cleanup on Ctrl+C** — both processes terminate.

### Iteration loop

- **Client edits** (anything under `packages/client/`) propagate to the
  running UI via vite HMR. No re-run needed.
- **Server / shared edits** (anything under `packages/server/` or
  `packages/shared/`) require **re-running this script** to re-rsync into
  `$TARGET_HOME`. The re-sync is fast (rsync only transfers changed files);
  the server's `bun --watch` then restarts.

### Comparison: single-user dev vs multi-user dev

| | `bun run dev` (single) | `bun run dev:multiuser` |
|---|---|---|
| Server runs as | developer (current user) | `agentconsole` |
| Data root | `$HOME/.agent-console-dev` | `/var/lib/agent-console-dev` |
| Data owner | developer | `agentconsole:agent-console-users` (mode 2775 setgid) |
| `AUTH_MODE` | unset (single) | `multi-user` |
| PAM auth on login | bypassed | required |
| Privilege elevation (`runAsUser`) | bypassed | active |
| `sharedRepository=group` applied | no | yes (`#845`) |
| Server-side `safe.directory` bootstrap (`#853`) | no | yes |
| Use when | iterating on UI / logic | testing features that depend on multi-user semantics |

### Configurable overrides

```bash
SERVICE_USER=otheruser \
SHARED_GROUP=other-shared \
DEV_DATA_ROOT=/var/lib/agent-console-dev-alt \
TARGET_HOME=/home/otheruser/agent-console-dev \
PORT=3458 CLIENT_PORT=5174 \
bun run dev:multiuser
```

`SERVICE_BUN=/path/to/bun` overrides the auto-detected bun binary location
when it lives outside the production-mirrored search path
(`$SERVICE_HOME/.bun/bin/bun`, `/usr/local/bin/bun`, `/usr/bin/bun`).
