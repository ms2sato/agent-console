# Multi-User Shared Setup

## Context

Agent Console is currently single-user. When started by one OS user, all sessions, repositories, and PTY processes share that user's identity. The goal is to enable multiple OS users on the same machine to share a single server instance where each user works exactly as if they were logged in directly — with their own HOME, API keys, SSH keys, environment variables, and file permissions.

## Terminology

- **Server operator**: The person who installs, configures, and starts the Agent Console server. Responsible for sudoers configuration and repository setup.
- **User**: Anyone who accesses Agent Console via the browser (including the server operator). Authenticated by OS username and password in multi-user mode.

## Architecture Decisions

- **Two operating modes** — `AUTH_MODE` environment variable switches between `none` (single-user, default) and `multi-user`. All behavioral differences are determined by this single setting.
- **Dedicated service user + sudoers** — In multi-user mode, the server runs as a dedicated service user (e.g., `agentconsole`). PTY processes are spawned via `sudo -u <loginuser>` to run as the authenticated OS user. No root required.
- **`users` table with UUID primary key** — Provides stable identity across OS username changes. OS UID is stored for lookup, but the app's own UUID is used as foreign key from `sessions.created_by`. Also serves as the future home for per-user settings (e.g., env_vars overrides).
- **OS authentication** — Login with OS username + password. Validated via platform-specific commands (macOS: `dscl`, Linux: PAM).
- **JWT in httpOnly cookie** — Secret stored in `$AGENT_CONSOLE_HOME/jwt-secret` (persists across restarts).
- **`createdBy` is nullable** — Backwards-compatible with existing sessions (pre-multi-user). References `users.id` (UUID).
- **All sessions remain visible** — No server-side filtering. Client filters by user (localStorage-persisted preference).
- **Repositories are shared globally** — All registered repositories and their settings (env_vars, setup_command, default_agent, etc.) are shared across all users. Both the server operator and users can register repositories.
- **System-wide data root in multi-user mode (Issue [#830](https://github.com/ms2sato/agent-console/issues/830))** — The `AUTH_MODE=multi-user` default for `AGENT_CONSOLE_HOME` is `/var/lib/agent-console`, not `$HOME/.agent-console`. The service user's HOME on Debian / Ubuntu defaults to mode `0750` and is not traversable by other OS users, so a repository worktree under it cannot be reached by the per-user PTY (which runs as the logged-in user, not the service user). Single-user mode (`AUTH_MODE=none`) preserves the historical `$HOME/.agent-console` default so existing installs are unaffected.
- **Shared system group `agent-console-users` (Issue [#830](https://github.com/ms2sato/agent-console/issues/830))** — The data root and its subtree (including all worktrees) are owned `<service-user>:agent-console-users` with mode `2775` (setgid + group-writable). The setgid bit ensures new entries inherit the group automatically. The systemd unit sets `UMask=0002` so files the server writes are group-writable; the per-user PTY's inner shell prepends `umask 0002` for the same reason. Every interactive user joins this group; the service user is also a member.
- **Upload buffer kept in `/tmp` (Issue [#830](https://github.com/ms2sato/agent-console/issues/830))** — Even under multi-user mode, the per-uid upload buffer at `/tmp/agent-console-uploads-<uid>/` introduced by Issue [#821](https://github.com/ms2sato/agent-console/issues/821) remains in `/tmp` rather than moving under the data root. Rationale: the server has no read-completion signal for `injectMessage`, so abandoned upload buffers rely on OS-level `/tmp` reaping (`systemd-tmpfiles` / reboot) to avoid leaking disk over time. A persistent location would accumulate. Two changes for multi-user reachability:
  1. Under `AUTH_MODE=multi-user` the directory mode is `2750` (setgid + group-rx) and the group is the shared group (the server process's primary gid, set by `Group=` on the systemd unit). Under `AUTH_MODE=none` the existing `0700` / euid-owned behaviour is preserved.
  2. The in-process readiness cache is dropped so that if `/tmp` is reaped by `systemd-tmpfiles` during long-running server uptime, the next upload re-creates the directory on demand with the same mode / group invariants.
- **Concurrent worktree edits accepted; conflict resolution AI-mediated (Issue [#830](https://github.com/ms2sato/agent-console/issues/830))** — All worktrees are flat (`<data-root>/repositories/<org>/<repo>/worktrees/wt-NNN-XXXX/`). The `worktrees/` base directory is owned `<service-user>:agent-console-users` mode `2775`; each `wt-NNN-XXXX` directory is owned by the requesting user. The `repositories/<org>/<repo>/worktrees/` base directory is created by the server through the trusted-root walker (`ensureTrustedDirChain`, [session-data-path.md](session-data-path.md) section 2), so a symlink pre-planted at `repositories/<org>/<repo>` or at `worktrees` by a group member cannot redirect the checkout; the `wt-NNN-XXXX` directory below it is created by `git worktree add` as the requesting user and is not walked. Any group member can read and write. There is no per-worktree owner concept and no DB schema change for worktrees. Concurrent edits are accepted; conflict resolution is delegated to the AI agents using the worktree. The project policy is that AI-mediated edits do not race in practice.

### Cross-User Operation Semantics

The `2775 agent-console-users` mode on the worktrees parent directory is a deliberate **team-trust** design choice, not an oversight. Direct consequences at the OS layer:

- **Any `agent-console-users` group member can list, read, modify, and delete entries inside another user's worktree.** POSIX `unlink` / `rmdir` permission is controlled by the **parent directory's** write bit, not by the entry's owner. Parent dir `2775` grants group-wide write — so user A can remove user B's worktree files even though those files are uid-owned by B.
- **Files created via the per-user PTY are 664 group-writable** (umask 0002 + setgid inheritance). This extends the same group-shared semantics one level down: user A can read and modify B's source files, run B's git workflow against B's worktree, etc.
- **The trust boundary is the `agent-console-users` group itself, not the individual OS user.** All group members are treated as a single trusted collaboration domain. This matches the project's "team uses one server instance for shared collaboration" model.

What this means for the application layer:

- **Don't rely on OS-level isolation between users in this group.** Server-side authorization checks (route gating, session-ownership policies, audit attribution) are the only enforced boundary. The filesystem will not prevent cross-user mistakes or intentional cross-user actions; the application must.
- **Cross-user operations are expected, not exceptional.** The shared-session design ([`shared-orchestrator-session.md`](shared-orchestrator-session.md)) and the application's elevation routing both presume team members may legitimately operate on each other's worktrees / sessions. Server identity (`agentconsole`) is the canonical actor for cross-user operations; per-user elevation (`runAsUser(authUser.username)`) is for operations the user is performing on their own resources. See the per-user vs service-user policy discussion in design follow-ups.
- **OS-level mistakes are reversible only by group convention, not by FS-level protection.** If user A accidentally `rm -rf` B's worktree, only B's git remote (push state) preserves the work. The system assumes this risk because the alternative (per-user 700 isolation) would break the team collaboration model — concurrent worktree edits, shared session viewing, and AI-mediated handoff all require group write.

This is intentional within the existing trust boundary. The strategic question of whether to add an application-layer authorization model on top (and how it interacts with upstream vendor identity models such as Anthropic's per-account Claude Code subscription) is a separate design topic.

**The same team-trust boundary applies at the MCP tool layer (owner decision, 2026-12-04; Issue [#2368](https://github.com/ms2sato/agent-console/issues/2368)).** One Linux host is one team's boundary. Team members may operate each other's processes and sessions through MCP tools (`list_processes` / `write_process_response` / `kill_process`, and the session-management tools generally) the same way they may already operate each other's files at the OS layer above. No "caller's own processes only" restriction is added — mirroring the application layer's existing stance that cross-user operations are expected, not exceptional. The enforced boundaries that DO apply to any one MCP tool call are the OS user it runs as, the sandbox (when enabled), and `bashRules` / `permissions` (when the sandbox is off) — never "which session started the target process". One call path outside this scope runs with neither boundary today: a repository hook (setup/cleanup/pause/resume; tracked separately, [#2356](https://github.com/ms2sato/agent-console/issues/2356)) — a conditional-wakeup recheck command closed this gap (Issue [#2376](https://github.com/ms2sato/agent-console/issues/2376)); see the final-state table in [`embedded-agent-os-sandbox.md`](embedded-agent-os-sandbox.md#final-state-table) for the full accounting of which call paths are closed and which stay open.

### Who Runs git in a Session's Directory

Git in a session's directory runs as the account the session runs as. For a shared session that is the shared account.

| Operation | Web (REST) | MCP |
|---|---|---|
| Clean check, branch read and fetch of a worktree pull | The session's account; the requester when the session has no resolvable account, or no session owns the path | No pull tool |
| Commit list of a session | The session's account; the requester when the session has no resolvable account | Not exposed |
| Repository name for the pull request link | The session's account; the requester when the session has no resolvable account | Not exposed |
| Worktree removal | The session's account; the requester when the session has no resolvable account, or no session owns the path | The session's account. In multi-user mode the tool refuses a session with no resolvable account and points to the web UI |

A session has no resolvable account when its `createdBy` is missing or does not match a user. Whether the requester may then read or remove the directory is decided by the operating system. A refused pull or removal is reported as an error. A refused commit list is returned empty, and a refused repository name is returned as none.

Inbound webhook routing also reads a repository's remote name. No person starts that read, so the server process runs it.

In single-user mode there is one account, and git runs directly as it.

### Why This Approach (PTY User Isolation)

| Approach | Pros | Cons |
|----------|------|------|
| **Service user + sudoers** | No root risk, minimal privilege, full user isolation | Requires sudoers config |
| root + sudo | Simple | Entire server runs as root — any vulnerability compromises the system |
| SSH to localhost | No root needed | Desktop session resources inaccessible (MCP tools, Keychain, etc.) |
| Env var override only | Simplest | No real user isolation (UID unchanged, file permissions wrong) |

SSH was rejected because PTY sessions run in an SSH login session rather than a local process, which breaks tools that need desktop session resources (e.g., Chrome MCP, OS Keychain for git credentials).

## Operating Modes

The server behavior is controlled by the `AUTH_MODE` environment variable:

```bash
AUTH_MODE=none         # Default. Current single-user behavior.
AUTH_MODE=multi-user   # Multi-user mode with OS authentication.
```

### Behavioral Differences

| | `none` (default) | `multi-user` |
|---|---|---|
| Authentication | SingleUserMode (always returns server process user) | MultiUserMode (OS credential validation, JWT) |
| Login page | None (client skips based on `authMode` config) | Required |
| Auth middleware | Runs, but SingleUserMode always provides server process user | Runs, validates JWT cookie |
| PTY spawning | Direct: `sh -c '...'` with env in process options | `sudo -u <user> -i sh -c 'cd ... && export ...; ...'` |
| Session `createdBy` | Server process user's `users.id` (from SingleUserMode) | Authenticated user's `users.id` |
| `/api/config` homeDir | Server user's `homedir()` | Authenticated user's home |
| WebSocket auth | Middleware runs, SingleUserMode always passes | Middleware runs, validates JWT cookie |

### Structural Separation

Mode-dependent behavior is abstracted behind the `UserMode` interface — a single facade that encapsulates authentication, login, and PTY spawning. `createAppContext()` selects the implementation based on `AUTH_MODE`:

```
UserMode (interface)
├── SingleUserMode    # mode=none: Null Object — always returns server process user, direct PTY spawn
└── MultiUserMode     # mode=multi-user: OS auth + JWT, sudo -u PTY spawn
```

The mode decision is made once at startup in `createAppContext()`. All other code depends only on the `UserMode` interface, so no mode-checking logic is scattered throughout the codebase.

The auth middleware always runs in both modes. In `none` mode, `SingleUserMode` ensures `authUser` is always present on the Hono context (set to the server process user). This eliminates null checks for `authUser` throughout the codebase.

The client learns the mode from `GET /api/config` response (`authMode` field) and conditionally shows the login page.

## User Identity

### users Table

```sql
CREATE TABLE users (
  id TEXT PRIMARY KEY,           -- UUID (app's stable identifier)
  os_uid INTEGER,                -- OS UID (nullable for future non-OS auth)
  username TEXT NOT NULL,         -- Current OS username
  home_dir TEXT NOT NULL,         -- Home directory path
  created_at TEXT NOT NULL,       -- ISO 8601
  updated_at TEXT NOT NULL        -- ISO 8601
);
CREATE UNIQUE INDEX idx_users_os_uid ON users(os_uid) WHERE os_uid IS NOT NULL;
```

- **`id` (UUID)**: App's own stable primary key. Used as `sessions.created_by` foreign key. Survives OS username changes.
- **`os_uid`**: OS numeric user ID. Stable across username changes. Used to find existing user records on login. Nullable to support future non-OS authentication methods (OAuth, etc.).
- **`username` / `home_dir`**: Cached from OS. Updated on each login (upsert by `os_uid`).

### AuthUser

`AuthUser` (`id` is `users.id`, a UUID; `username` is the current OS username; `homeDir` is the home directory) is derived from `AuthUserSchema` in `packages/shared/src/schemas/auth.ts` (`v.InferOutput`); the schema is the single writer of its fields. It is returned by `UserMode.authenticate()` and `UserMode.login()`. It always includes `id` so callers can use it as a stable reference (e.g., `sessions.created_by`).

### User Record Lifecycle

- **`none` mode**: `SingleUserMode` creates a user record for the server process user on initialization (upsert by `os_uid`). `authenticate()` always returns this cached user.
- **`multi-user` mode**: `MultiUserMode.login()` creates or updates a user record on successful OS credential validation (upsert by `os_uid`). `authenticate()` decodes JWT which contains `users.id`.

## Shared Resources

### Repositories

Repositories and all their associated settings are **global resources shared across all users**:

- **Repository registration**: Both the server operator and users can register repositories.
- **Repository settings**: `env_vars`, `setup_command`, `cleanup_command`, `pause_command`, `resume_command`, `default_agent_id`, `description` — all shared. The server operator sets up the repository configuration once, and all users can use it immediately.
- **Worktrees**: Created per-session, so each user works in their own worktree of a shared repository.

This means a new user can log in and start working with pre-configured repositories without any setup.

### Future: Per-User env_vars Override

In a future version, `env_vars` will support per-user overrides. This will allow users to customize environment variables (e.g., personal API keys) while inheriting the shared base configuration. The override mechanism is out of scope for the initial implementation.

## PTY Spawning

### Single-User Mode (SingleUserMode)

Current behavior. The PTY process inherits the server user's identity:

```
sh -c '<unset-prefix> <command>'
```

Environment variables (repository env_vars, AGENT_CONSOLE_* vars) are passed via the process `env` option, merged into the parent process environment.

### Multi-User Mode (MultiUserMode)

PTY processes are spawned as the authenticated OS user via `sudo -u`:

```
sudo -u <loginuser> -i sh -c 'cd /path/to/worktree && export KEY1=val1 KEY2=val2; <command>'
```

Key differences from SingleUserMode:
- **`sudo -u <user> -i`** creates a full login shell as the target user, loading `.profile`/`.bashrc`/`.zshrc`
- **`cd` is required** — `-i` changes the working directory to the target user's HOME, so an explicit `cd` to the worktree path is needed
- **`<unset-prefix>` is not needed** — the login shell starts with a clean environment, so server env vars are not inherited
- **Environment variables are embedded in the command** — since `sudo -i` does not inherit the parent's process environment, repository env_vars and `AGENT_CONSOLE_*` variables are passed as `export` statements within the shell command
- The `UserMode` interface encapsulates these differences, so `WorkerManager` is unaware of the spawning mechanism

**Sudo skip optimization**: When the authenticated user is the same as the server process user (e.g., the server operator logs in as themselves), `MultiUserMode` skips `sudo` and falls back to direct spawning. This avoids unnecessary privilege escalation and removes the requirement for the service user to `sudo` to itself. This is an internal optimization within `MultiUserMode` — the `UserMode` interface is unaffected.

Since the process runs as the actual OS user:
- `HOME`, `USER`, `SHELL` are set correctly by the OS
- File permissions work naturally
- SSH keys (`~/.ssh/`) are accessible
- API keys in `~/.config/` or shell profile are loaded
- Git credential helpers (OS Keychain) work
- Chrome MCP and other local tools work

**Note**: In multi-user mode, the service account (`agentconsole`) is not intended to be used as a regular user. It exists solely to run the server process. All users, including the server operator, should log in with their own OS accounts.

## Same-origin guard

State-changing `/api` requests pass through `sameOriginGuard()` (`packages/server/src/middleware/same-origin-guard.ts`), mounted first on the `/api` router in `routes/api.ts`, before `authMiddleware`. It also covers `/api/auth/*`.

Rule (first match wins), applied to every method except `GET`, `HEAD` and `OPTIONS`:

1. `Sec-Fetch-Site` present: `same-origin` and `none` are accepted; any other value is refused.
2. Otherwise `Origin` present: accepted when its host, including the port, equals the request's `Host` header; refused otherwise. `X-Forwarded-Host` is not trusted.
   - Step 2 compares host and port, not the scheme: an `http://` Origin carrying the site's own host is accepted. Reaching it needs a browser that omits `Sec-Fetch-Site` and content served on that host over plain http, a position that already defeats more than this guard; recorded as an accepted limit. Operators who want it closed enable HSTS at the proxy, which keeps returning browsers off the plain-http origin.
3. Neither header present: accepted. Non-browser callers (MCP server, scripts, `curl`, the embedded-agent harness) send neither header and are unchanged.

A refusal answers `403 { "error": "Cross-site request refused" }` (deliberately distinct from the `401` of the auth middleware, since the guard runs first) and is logged at `debug` only.

Exemptions, by mounting position rather than by an allowlist: `/webhooks/*` (signature-verified, must accept cross-origin POSTs) and `/mcp` (bearer-authenticated).

WebSocket upgrades on `/ws/app` and `/ws/session/:sessionId/worker/:workerId` apply the same header rule before the upgrade, through the shared predicate `crossSiteRefusal()` (`wsSameOriginGuard` in `packages/server/src/websocket/routes.ts`, the first middleware on both routes, ahead of authentication). A refusal answers `403 { "error": "Cross-site request refused" }` as a plain HTTP response, so no socket is created, and is logged at `debug` only. The safe-method pass-through does not apply: an upgrade is a `GET`, so the header rule is evaluated for every handshake.

Multi-user mode already sets the auth cookie with `SameSite=Lax`, so there the guard is defence in depth. Single-user mode authenticates every request, so there the guard is the primary check. Step 2 is reached only by browsers that do not send `Sec-Fetch-Site`; behind a reverse proxy it requires the proxy to forward the original `Host` (see the [operator note](../multi-user-setup-guide.md#reverse-proxy-forward-the-original-host)).

## Deployment Prerequisites (Multi-User Mode Only)

The following setup is only required when running with `AUTH_MODE=multi-user`. In `none` mode (default), no additional setup is needed.

### Service User Setup

```bash
# 1. Create dedicated service user
sudo useradd -r -m agentconsole   # Linux
# or on macOS:
sudo dscl . -create /Users/agentconsole
sudo dscl . -create /Users/agentconsole UserShell /bin/zsh
sudo dscl . -create /Users/agentconsole NFSHomeDirectory /var/agentconsole

# 2. Configure sudoers (allow PTY spawning as any user)
# /etc/sudoers.d/agentconsole
agentconsole ALL=(ALL) NOPASSWD: /bin/sh, /bin/bash, /bin/zsh
```

This gives the service user the minimum privilege needed: the ability to start a shell as another user. The server itself runs as a regular user with no elevated privileges.

### Bootstrap script

The canonical entry point for new Ubuntu / Debian hosts is `scripts/setup-multiuser-for-ubuntu.sh` (Issue [#830](https://github.com/ms2sato/agent-console/issues/830)). It is idempotent and performs all 8 prerequisite steps from `docs/multi-user-setup-guide.md` in a single invocation. Identifiers (service user, shared group, data root, port) accept CLI / environment overrides. The companion helper `scripts/add-multiuser-user.sh <username>` adds an existing OS user to the shared group post-install.

## Implementation Phases

### Phase 1: Shared Types & Schemas

**Modify:**
- `packages/shared/src/types/auth.ts` — Add `id: string` to `AuthUser` (UUID from users table)
- `packages/shared/src/types/session.ts:44` — Add `createdBy?: string` to `SessionBase` (references `users.id`)

**New files:**
- `packages/shared/src/schemas/auth.ts` — `LoginRequestSchema` (Valibot: username + password)

**Modify:**
- `packages/shared/src/index.ts` — Export new auth schemas

### Phase 2: Database Migration (v14)

**Modify:**
- `packages/server/src/database/schema.ts` — Add `UsersTable` interface and `created_by: string | null` to `SessionsTable`
- `packages/server/src/database/connection.ts` — Migration v14:
  - `CREATE TABLE users (id TEXT PRIMARY KEY, os_uid INTEGER, username TEXT NOT NULL, home_dir TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`
  - `CREATE UNIQUE INDEX idx_users_os_uid ON users(os_uid) WHERE os_uid IS NOT NULL`
  - `ALTER TABLE sessions ADD COLUMN created_by TEXT` (FK constraint deferred to v19)
  
  > **Migration Note**: The foreign key constraint `REFERENCES users(id) ON DELETE SET NULL` was deferred to migration v19 due to SQLite's table-recreation requirement for adding constraints. Migration v14 added the column without constraint; v19 recreated the table with the FK constraint.

### Phase 3: UserMode (Backend)

**New files:**
- `packages/server/src/services/user-mode.ts` — `UserMode` interface + `SingleUserMode` + `MultiUserMode`

#### UserMode Interface

```typescript
interface UserMode {
  authenticate(resolveToken: () => string | undefined): AuthUser | null;
  login(username: string, password: string): Promise<LoginResult | null>;
  spawnPty(request: PtySpawnRequest): PtyInstance;
}

// AuthUser is derived from `AuthUserSchema` in
// `packages/shared/src/schemas/auth.ts` (`v.InferOutput`).

interface LoginResult {
  user: AuthUser;
  token: string;  // Opaque cookie value
}
```

#### PtySpawnRequest (Discriminated Union)

```typescript
interface PtySpawnRequestBase {
  username: string;
  cwd: string;
  additionalEnvVars: Record<string, string>;  // Repository + template env vars
  cols: number;
  rows: number;
}

interface AgentPtySpawnRequest extends PtySpawnRequestBase {
  type: 'agent';
  command: string;
  agentConsoleContext: AgentConsoleContext;
}

interface TerminalPtySpawnRequest extends PtySpawnRequestBase {
  type: 'terminal';
}

type PtySpawnRequest = AgentPtySpawnRequest | TerminalPtySpawnRequest;

interface AgentConsoleContext {
  baseUrl: string;
  sessionId: string;
  workerId: string;
  repositoryId?: string;
  parentSessionId?: string;
  parentWorkerId?: string;
}
```

- **Agent worker**: `command` and `agentConsoleContext` are required — missing fields are compile errors
- **Terminal worker**: Neither `command` nor `agentConsoleContext` can be provided — the shell command (`exec $SHELL -l`) is constructed internally by UserMode, which ensures the correct user's shell is used in both modes

#### SingleUserMode (Null Object for `none` mode)

Constructor receives `PtyProvider` and `UserRepository` (injected at startup). On initialization, upserts a user record for the server process user (by `os_uid`) and caches the resulting `AuthUser`.

- `authenticate()` — Always returns the cached server process user (ignores token)
- `login()` — Always returns the cached server process user (no credential validation)
- `spawnPty()` — Direct spawn: `sh -c '<unset-prefix> <command>'` with env vars passed via process `env` option. Internally calls `getCleanChildProcessEnv()` for base environment and `getUnsetEnvPrefix()` for command prefix.

#### MultiUserMode (`multi-user` mode)

Constructor receives `PtyProvider` (injected at startup). Requires async initialization to load or generate JWT secret from `${AGENT_CONSOLE_HOME}/jwt-secret`.

- `authenticate()` — Calls `resolveToken()` to get JWT, validates it, returns `AuthUser` from token payload. Returns `null` if invalid.
- `login()` — Validates OS credentials (macOS: `dscl . -authonly`, Linux: PAM), looks up home directory, generates JWT. Returns `LoginResult` or `null`. Home directory lookup is an internal implementation detail (not exposed on the interface).
- `spawnPty()` — Spawns via `sudo -u <user> -i sh -c 'cd <cwd> || { <message on stderr>; exit 125; }; export ...; <command>'` with env vars embedded in the command string; a cwd that cannot be entered fails closed (message on the terminal, exit 125) instead of starting the shell in the user's HOME. No base environment needed (login shell loads user's profile). **Sudo skip optimization**: when username matches server process user, falls back to direct spawn.
- JWT secret: `crypto.randomBytes(32)`, stored at `${AGENT_CONSOLE_HOME}/jwt-secret` (persists across restarts)
- Token payload: `{ sub: username, home: homeDir, iat, exp }`, expires 7 days

### Phase 4: AppContext Integration

**Modify:**
- `packages/server/src/lib/server-config.ts` — Add `AUTH_MODE` (`'none' | 'multi-user'`, default `'none'`)
- `packages/server/src/app-context.ts:46` — Add `userMode: UserMode` to `AppContext` interface
- `packages/server/src/app-context.ts:104` — In `createAppContext()`, select implementation based on `AUTH_MODE`:
  - `none` → `await SingleUserMode.create(bunPtyProvider, userRepository)`
  - `multi-user` → `await MultiUserMode.create(bunPtyProvider, userRepository)` (async: loads JWT secret)
- `packages/server/src/app-context.ts:191` — Add `userMode?: UserMode` to `CreateTestContextOptions` for test injection (tests pass `new SingleUserMode(mockPtyProvider)`)

### Phase 5: Auth Middleware & Routes (Backend)

**New files:**
- `packages/server/src/middleware/auth.ts` — Hono middleware: calls `userMode.authenticate(() => getCookie(c, 'auth_token'))` → set `authUser` on context. In `none` mode, `SingleUserMode` always returns the server process user, so all requests pass. In `multi-user` mode, `MultiUserMode` validates the JWT and returns 401 if `null`.
- `packages/server/src/routes/auth.ts` — Auth endpoints:
  - `POST /api/auth/login` — Call `userMode.login(username, password)`, set cookie from `LoginResult.token`, return `AuthUser`
  - `POST /api/auth/logout` — Clear cookie
  - `GET /api/auth/me` — Return current user via `userMode.authenticate(resolveToken)` (no 401, returns `null` if unauthenticated). In `none` mode, returns the server process user.

**Modify:**
- `packages/server/src/routes/api.ts` — Mount auth routes BEFORE auth middleware. Auth middleware runs on all `/api/*` routes in both modes (`SingleUserMode` handles `none` mode transparently).
- `packages/server/src/routes/api.ts:22` — `GET /config` returns `authMode` field and `authUser.homeDir`

### Phase 6: Session Ownership (Backend)

**New files:**
- `packages/server/src/repositories/user-repository.ts` — `UserRepository` interface
- `packages/server/src/repositories/sqlite-user-repository.ts` — SQLite implementation with `upsertByOsUid()` and `findById()`

**Modify:**
- `packages/server/src/services/internal-types.ts` — Add `createdBy?: string` to `InternalSessionBase` (references `users.id`)
- `packages/server/src/repositories/persisted-types.ts` — Add `createdBy?: string` to `PersistedSessionBase`
- `packages/server/src/database/mappers.ts` — Map `created_by` ↔ `createdBy`
- `packages/server/src/repositories/sqlite-session-repository.ts` — Include `created_by` in save (not in update — immutable after creation)
- `packages/server/src/services/session-manager.ts:511` — `createSession()` accepts `createdBy` param (users.id), stores it
- `packages/server/src/services/session-manager.ts` — `toPublicSession()` includes `createdBy`
- `packages/server/src/routes/sessions.ts:60` — Extract `authUser.id` from context (always present due to Null Object pattern), pass to `createSession()`

### Phase 7: MCP User Propagation

**Modify:**
- `packages/server/src/mcp/mcp-server.ts` — `delegate_to_worktree`: inherit `createdBy` from parent session
- `packages/server/src/mcp/mcp-server.ts` — `send_session_message`: no auth change needed (operates within server)

### Phase 8: Per-User PTY Spawning

**Modify:**
- `packages/server/src/services/worker-manager.ts` — Use `userMode.spawnPty(request)` (injected via AppContext) instead of calling `ptyProvider.spawn()` directly:
  - WorkerManager constructs `AgentPtySpawnRequest` or `TerminalPtySpawnRequest` with `additionalEnvVars` (repository + template + agentConsole context) and calls `userMode.spawnPty()`
  - `username` for PTY spawning is resolved from the session's `createdBy` (users.id → users.username). For backwards compatibility, if `createdBy` is null (pre-multi-user sessions), the server process username is used — this results in direct spawning (no sudo) regardless of mode.
  - WorkerManager no longer calls `getCleanChildProcessEnv()` or `getUnsetEnvPrefix()` — base environment construction is an internal concern of each UserMode implementation
  - WorkerManager no longer holds `PtyProvider` — it is owned by UserMode
  - WorkerManager does not check AUTH_MODE — it delegates to UserMode
- `packages/server/src/services/env-filter.ts` — No interface changes needed. `getCleanChildProcessEnv()` and `getUnsetEnvPrefix()` are used internally by `SingleUserMode`.

### Phase 9: WebSocket Authentication

**Modify:**
- `packages/server/src/websocket/routes.ts:444` — In `/ws/app` onOpen: call `userMode.authenticate(resolveToken)` with cookie. In `none` mode, `SingleUserMode` always passes. In `multi-user` mode, `null` result causes connection close with `POLICY_VIOLATION`.
- `packages/server/src/websocket/routes.ts:512` — In `/ws/session/:id/worker/:id` onOpen: same pattern.

Note: Browser automatically sends cookies with WebSocket upgrade requests (same-origin), so no client-side changes needed for WebSocket auth.

### Phase 10: Client Auth Flow

**New files:**
- `packages/client/src/routes/login.tsx` — Login page (username + password form)
- `packages/client/src/lib/auth.ts` — Auth state management (React context + TanStack Query)
- `packages/client/src/contexts/AuthContext.tsx` — `AuthProvider` wrapping app, provides `authUser`

**Modify:**
- `packages/client/src/routes/__root.tsx` — On mount, fetch `GET /api/config` to get `authMode`. If `multi-user`, check auth state via `GET /api/auth/me` and redirect to `/login` if unauthenticated. If `none`, skip login and proceed directly.
- `packages/client/src/lib/api.ts` — Add `login()`, `logout()`, `fetchCurrentUser()` functions
- `packages/client/src/lib/path.ts` — `setHomeDir()` already exists, will receive per-user home from `/api/config`

### Phase 11: Client Session Filtering

**New files:**
- `packages/client/src/hooks/useSessionFilter.ts` — Filter hook: `all` | `mine` | specific username. Persisted to localStorage.

**Modify:**
- Session list UI (sidebar/dashboard) — Add filter dropdown. Show `createdBy` on session cards.

## Verification

1. **Login flow**: Access app with `AUTH_MODE=multi-user` → redirected to login → enter OS username + password → logged in → see dashboard
2. **Session ownership**: Create session → verify `createdBy` shows current username in UI and API response
3. **Home directory**: After login, check `GET /api/config` returns authenticated user's home. Verify `~` in path display resolves correctly.
4. **PTY identity**: Create terminal worker → run `whoami && echo $HOME && echo $SSH_AUTH_SOCK` → verify all match the logged-in user
5. **File permissions**: Create a file in terminal → verify owner is the logged-in user, not the service user
6. **Session filtering**: Create sessions as different users → filter toggle works → "My sessions" shows only own sessions
7. **MCP delegation**: `delegate_to_worktree` → child session inherits parent's `createdBy`
8. **WebSocket auth**: In `multi-user` mode, open WebSocket without auth cookie → connection rejected
9. **Backwards compat**: Existing sessions (no `createdBy`) display without errors, appear under "All users" filter. PTY spawns directly (no sudo) for sessions without `createdBy`.
10. **Mode switching**: Start with `AUTH_MODE=none` → no login page, current behavior preserved. Start with `AUTH_MODE=multi-user` → login required.
11. **Shared repositories**: In multi-user mode, repository registered by server operator is visible and usable by all users immediately.
12. **Run existing tests**: `bun test` passes (with `AUTH_MODE=none`)
