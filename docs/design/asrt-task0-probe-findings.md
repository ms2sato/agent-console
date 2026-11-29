# ASRT Task 0 feasibility probe: findings

Issue [#2336](https://github.com/ms2sato/agent-console/issues/2336) (Layer 2 of [#1045](https://github.com/ms2sato/agent-console/issues/1045)). Measured 2026-11-29 against `@anthropic-ai/sandbox-runtime` ("ASRT") **0.0.83** under **Bun 1.4.4**, on aarch64. Investigation only: nothing here is implemented.

## Summary

**Verdict: GO.** None of the four switch-to-self-built criteria is met. ASRT fits, on two conditions.

1. **Owner decision, blocks Layer 2 deployment.** The production host cannot run bubblewrap as configured today. It needs `socat` and `ripgrep` installed, plus one of:
   - an AppArmor profile that grants `userns` to `/usr/bin/bwrap` (**preferred**, it relaxes only bubblewrap), or
   - `kernel.apparmor_restrict_unprivileged_userns=0` (relaxes every program on the host).
2. **Design accommodation for the Layer 2 AC.** Do not wrap in the server process and hand the string to the elevated shell. Run **one `srt` CLI process per command, as the OS user the command runs as** (see [Q2](#q2-composition-with-the-gateway)).

Not measured: a billed `claude-sdk` turn against the real provider (owner-gated leftover; a local stub model was used instead), and anything on the dogfood host itself with the restriction lifted.

## Where each measurement ran

| Place | What ran there | State |
|---|---|---|
| Dogfood host (Ubuntu 24.04.3, kernel 6.8.0-151, bwrap 0.9.0, Docker 29.10.1) | Q1 bare-host failure, ASRT install and import | `kernel.apparmor_restrict_unprivileged_userns=1`, not changed |
| Disposable containers on that host (built on the Tier-2 verification image, bwrap 0.12.0) | Q1 container matrix | `--rm`, no mounts, default capabilities |
| GitHub-hosted `ubuntu-24.04-arm` runner (24.04.5, kernel 7.0.0-azure, bwrap 0.9.0) | Every enforcement measurement (Q1 to Q4) | Throwaway branch `probe/2336-asrt-runner`, `permissions: contents: read`, no secrets, never merged, **deleted** after capture |

Runner runs: [46246159298](https://github.com/ms2sato/agent-console/actions/runs/46246159298), [46246701455](https://github.com/ms2sato/agent-console/actions/runs/46246701455), [46247060447](https://github.com/ms2sato/agent-console/actions/runs/46247060447), [46247262730](https://github.com/ms2sato/agent-console/actions/runs/46247262730). GitHub expires run logs; the outputs below are the durable copy. GitHub masks proxy URLs in logs as `***`.

Host changes: none. `socat` and `ripgrep` were unpacked into a session scratch directory (`apt-get download` + `dpkg -x`), not installed. **Disclosure:** two of the container runs used `--security-opt seccomp=unconfined`, which the Issue did not name (it named `apparmor=unconfined` only); accepted after the fact.

## Q1. Does ASRT run, and does it enforce?

### Install and import under Bun

```text
$ npm view @anthropic-ai/sandbox-runtime version time.modified license engines
version = '0.0.83'
time.modified = '2026-11-13T02:30:40.501Z'
license = 'Apache-2.0'
engines = { node: '>=22.12.0' }

$ bun add @anthropic-ai/sandbox-runtime@0.0.83        # disposable directory
bun add v1.4.4 (38afee6c8)
Resolving dependencies
Resolved, downloaded and extracted [16]
Saved lockfile
installed @anthropic-ai/sandbox-runtime@0.0.83 with binaries:
 - srt
5 packages installed [643.00ms]

$ bun -e "import { SandboxManager } from '@anthropic-ai/sandbox-runtime'; console.log(typeof SandboxManager, ...)"
object initialize isSupportedPlatform isSandboxingEnabled checkDependencies ... wrapWithSandbox wrapWithSandboxArgv registerCommandNetworkLists ... updateConfig
```

No native build step. The package ships a prebuilt arm64 `apply-seccomp`. The `srt` bin has a `#!/usr/bin/env node` shebang; `bun x srt` and `bun <path>/dist/cli.js` both work.

### Bare dogfood host: fails

```text
$ bun x srt "echo hello-from-sandbox"
Error: Sandbox dependencies not available: ripgrep (rg) not found, socat not installed
EXIT 1

# with socat and rg on PATH from the scratch directory:
$ bun x srt -c "echo hi"
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
EXIT 1
$ head -c 20 ~/.bashrc
# ~/.bashrc: execute   EXIT 0
$ bun x srt --settings s2.json -c "head -c 20 ~/.bashrc"      # denyRead ~/.bashrc
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
EXIT 1
$ bwrap --ro-bind / / --unshare-user true
bwrap: setting up uid map: Permission denied
$ unshare -Ur true
unshare: write failed /proc/self/uid_map: Operation not permitted
```

The deny line failing here proves nothing about enforcement: nothing runs at all.

### Containers: fail, including the Issue's suggested mitigation

Same script in each (`bwrap` with `--unshare-user`, then `srt` echo / allow / deny):

| `docker run` option | Result |
|---|---|
| (default) | `bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.` |
| `--security-opt apparmor=unconfined` | same message |
| `--security-opt seccomp=unconfined` | `bwrap: Failed to make / slave: Permission denied` |
| both `unconfined` | `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted` |

**Correction to the AC.** `apparmor=unconfined` does not help here. `kernel.apparmor_restrict_unprivileged_userns=1` restricts exactly the *unconfined* processes. The real options are an AppArmor profile that explicitly allows `userns`, or the host sysctl.

### Runner: reproduces the host failure, then both fixes work

Baseline (sysctl 1, no profile), the same error as on the host:

```text
$ bun x srt -c "echo hello-from-sandbox"
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
EXIT 1
```

Profile loaded, sysctl still 1:

```text
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

`q1.json`: `{"network":{"allowedDomains":[],"deniedDomains":[]},"filesystem":{"denyRead":["/etc/shadow","$HOME/q1-secret","$HOME/.bashrc"],"allowWrite":[],"denyWrite":[]}}`

```text
$ bun x srt -c "echo hello-from-sandbox"                          -> hello-from-sandbox            EXIT 0
$ bun x srt --settings q1.json -c "cat /etc/hostname"             -> runnervmu7lcj                 EXIT 0   (allow)
$ head -c 20 /etc/shadow              (no sandbox)                -> Permission denied             EXIT 1   (vacuous, see below)
$ bun x srt --settings q1.json -c "cat /etc/shadow"               -> Permission denied             EXIT 1
$ cat $HOME/q1-secret                 (no sandbox)                -> own secret                    EXIT 0
$ bun x srt --settings q1.json -c "cat $HOME/q1-secret"           -> Permission denied             EXIT 1   (deny)
$ head -n 2 $HOME/.bashrc             (no sandbox)                -> # ~/.bashrc: executed by ...  EXIT 0
$ bun x srt --settings q1.json -c "head -n 2 $HOME/.bashrc"       -> Permission denied             EXIT 1   (deny)
$ python3 -c "import socket; socket.socket(socket.AF_UNIX); ..."  -> unix socket created           EXIT 0
$ bun x srt ... (the same inside)                                 -> PermissionError: [Errno 1] Operation not permitted   (arm64 apply-seccomp works)
$ unshare -Ur true                    (not via bwrap)             -> write failed /proc/self/uid_map: Operation not permitted   EXIT 1
```

Sysctl 0, no profile: the same allow / deny results, **and `unshare -Ur true` now exits 0**. That is the difference between the two options.

**Two defects in the AC's commands.**

- `cat /etc/shadow` is not a discriminating deny control for a normal user: it fails without any sandbox. The own-secret and `~/.bashrc` pairs carry the claim.
- At 0.0.83 the positional form `srt "echo hello-from-sandbox"` treats the whole string as one program name (`/usr/bin/bash: line 1: echo hello-from-sandbox: command not found`, exit 127). A shell string needs `-c`.

**Q1 verdict: PARTIAL.** ASRT installs, imports and enforces unprivileged on Ubuntu 24.04 arm64, but not on the dogfood host as configured.

## Q2. Composition with the gateway

All runner measurements, with the AppArmor profile. "Server wrap" means `SandboxManager.wrapWithSandbox()` in the calling process; "target srt" means the target OS user runs the `srt` CLI itself.

### Q2.1 Long-lived, stdin-fed (`spawnCallerCommand`)

Real `spawnCallerCommand`, wrapped command `while read -r line; do echo "got:$line pid=$$"; done; echo eof`:

```text
server-user wrote first, read: got:first pid=2
server-user wrote second, read: got:second pid=2
server-user after end(): eof
server-user exit: 0
```

stdin passes through bubblewrap, and `end()` delivers EOF. **PASS.**

### Q2.2 Timeout and kill

Bubblewrap does create a new PID namespace (`$$` is 2 above), but a **parent** namespace still sees and can signal every process in a child namespace. `listDescendantPids` returned the whole tree (11 pids), and the outer `ps` showed the real command:

```text
3646  3645  /usr/bin/bash -c { socat TCP6-LISTEN:3128,...
...
3653  3652  /usr/bin/bash -c sleep 61001 & sleep 61002; true
3654  3653  sleep 61001
3655  3653  sleep 61002
```

Real `runCallerHookCommand` with `timeoutMs: 2500`, and direct signals; each row has its unsandboxed control:

| Case | Unsandboxed | Sandboxed |
|---|---|---|
| Hook timeout, plain | returns 2504 ms, no survivors | returns 2502 ms, no survivors |
| Hook timeout, `trap ... TERM` | trap ran | **trap did not run**, no survivors |
| Hook timeout, TERM ignored | no survivors | no survivors |
| SIGTERM to the outer pid only | **grandchild survives** | no survivors |
| SIGTERM to the process group | no survivors, trap ran | no survivors, trap did not run |
| `nohup sleep & ` then normal exit | background process **survives** | background process **killed** |

Control for "trap did not run": a sandboxed `touch` of the same file is visible outside (`control: the trap file is writable and visible outside (sandboxed=true): true`). Cause (from the process tree and ASRT's argv, `--new-session --die-with-parent`): when the outer `bwrap` dies, the kernel kills the sandboxed processes at once.

Accommodation, measured: signal the non-`bwrap` descendants first and leave the wrapper alone.

```text
signalled (non-infrastructure descendants carrying the command): [3873,3874]
SIGTERM trap file: present
SURVIVORS: (none)
```

**PASS for termination, with two behaviour changes** Layer 2 must handle: no graceful SIGTERM unless the kill path signals leaf processes first, and background processes no longer outlive the command (this affects a `setupCommand` that starts a daemon).

### Q2.3 The elevated branch

A second OS user created on the runner (home mode 0700), `AUTH_MODE=multi-user`, real elevation. The target user can create the user namespace through the elevated login shell.

**(b) Sandbox outermost: not viable.**

```text
$ [control, no sandbox] <elevation> -u probeuser -i sh -c 'id -un'   -> probeuser, exit 0
$ [wrapped]                                                          -> exit 1
sudo: The "no new privileges" flag is set, which prevents sudo from running as root.
```

**(a) Sandbox innermost, server wrap: breaks in four ways.**

1. **The gateway's argv delivery fails outright.** The wrapped string (about 6 kB) contains newlines and `$`, and the elevated login shell re-joins and expands argv:

   ```text
   argv form (gateway as it is today): {"success":false,"error":"/usr/bin/bash: -c: line 1: syntax error near unexpected token `}'..."}
   stdin form (sh -s):                 {"exitCode":0,"stdout":"probeuser\nallow:\nshared-ok\ndeny:\ndeny-exit:1\nwrite-in:\nok\nwrite-out:\nrefused\n", ...}
   ```

2. **A 0700 target home is silently replaced.** The server user cannot stat inside it. The sandbox saw an empty `tmpfs` at `/home/probeuser`; a write "succeeded" and vanished:

   ```text
   probeuser
   total 4
   drwxr-xr-x  2 probeuser probeuser   40 .
   / /home/probeuser rw,nosuid,nodev,relatime - tmpfs tmpfs rw,mode=755,uid=1002,...
   wrote-outside
   inside
   cat: /home/probeuser/secret: No such file or directory
   on the REAL filesystem afterwards: (no file named "outside")
   ```

3. **Network allow list does not work across users.** `example.com` allowed, command run as the target user: `com=000 org=000`. The same-user control gives `com=200 org=000`. Likely cause (inferred from `ls -l`, not isolated): the proxy sockets are `srwxr-xr-x` and owned by the server user.
4. **Mandatory write denies follow the wrapping process's working directory, not the command's.** Same-user measurement:

   ```text
   wrap with server cwd elsewhere:   "plain-ok\nhook-written\nbashrc-written\n"     (.git/hooks/pre-commit and .bashrc in the worktree were writable)
   wrap with server cwd = worktree:  "plain-ok\n"
   ```

Writing the server-wrapped string to a script file and running `sh <file>` solves item 1 only. With it, elevated long-lived stdin through `spawnCallerCommand` works (`got:first user=probeuser`, `got:second user=probeuser`, `eof`, exit 0), and an elevated hook timeout leaves no survivors, sandboxed or not.

**(a') Sandbox innermost, target srt: works.** `exec /usr/local/bin/<bun> <abs>/dist/cli.js --settings F -c '<cmd>'`, delivered to the target user:

```text
home0700: "probeuser\nallow:\ntarget-ok\ndeny:\nwrite-in-ok\nwrite-out-refused\ncom=200 org=000\n"
          stderr: cat: /home/probeuser/secret: Permission denied / touch: ... '/home/probeuser/outside': Read-only file system
          outside file exists on the real fs?: no
shared:   "probeuser\nallow:\nshared-ok\ndeny:\nwrite-in-ok\nwrite-out-refused\ncom=200 org=000\n"
```

Through the real gateway paths, with `-c 'sh <commandfile>'` (run [46247262730](https://github.com/ms2sato/agent-console/actions/runs/46247262730)):

```text
run_process (real InteractiveProcessManager, requestUser=probeuser) [srt as target]
  output: probeuser / cat: /srv/probe-shared/secret: Permission denied / denied / got:hello
  killProcess returned: true      SURVIVORS 4s after killProcess: (none)
hook command timeout (real runCallerHookCommand, elevated) [srt as target]
  result: {"success":false,"error":"Command timed out after 3000 ms"}      SURVIVORS 4s later: (none)
(unsandboxed control in the same run: reads "TARGET-SECRET", same stdin and kill results)
```

Not measured for this composition: the mandatory-deny list with the worktree as `cwd` (expected to be right, since `srt` then runs in the command's own directory), and a graceful-SIGTERM kill.

**Environment.** Non-elevated branch with `getCleanChildProcessEnv()`, process inside the sandbox: server has `PORT=45999 AUTH_MODE=none`, the command sees `PORT=absent AUTH_MODE=absent hook=from-hook proxy_set=yes`. Elevated: `canary=absent hook=from-hook PORT=absent HOME=/home/probeuser USER=probeuser`, and the server env canary is not embedded in the wrapped string.

**Proxy credential visibility.** The wrapped argv carries the proxy URL with its token. Another OS user reading `ps` found it (`HTTPS_PROXY http://srt.<id>:<REDACTED>@localhost:3128`, 5 lines). `localhost:3128` exists only inside the sandbox's network namespace, but the bridging `socat` processes also show the host-side proxy's loopback TCP port. Whether another host user holding the token can use that port was **not tested**; Layer 2 should treat it as a risk until it is.

### Pre-existing defect found on the way (not caused by ASRT)

On unwrapped commands, the elevated branch of the real `runCallerHookCommand` already mangles them:

```text
multi-line (echo line-one\necho line-two):  {"success":true,"output":"line-oneecho line-two\n"}
variable   (x=assigned; echo "x=$x"):       {"success":true,"output":"x=\n"}
```

This affects multi-user `setupCommand` / `cleanupCommand` / `pauseCommand` / `resumeCommand` today, and it is the same delivery path the server-wrapped string fails on above. It is the shape `.claude/rules/elevation-helpers.md` documents. Tracked as Issue [#2337](https://github.com/ms2sato/agent-console/issues/2337); not changed here.

### Q2.4 One server process, many configurations

Code reading (`dist/sandbox/sandbox-manager.js`): `config`, the proxy servers and `initializationPromise` are module-level variables; `SandboxManager` is one exported object, not a class. `initialize()` returns early once initialized. `filterNetworkRequest` reads the **global** `config.network`, then a per-command list keyed by the id the sandboxed client presents as proxy user name.

| Live test | Result |
|---|---|
| `initialize(A)` then `initialize(B)` | `getConfig()` still says deny A. **B is silently ignored** |
| Command in flight under A, then `updateConfig(B)` | in-flight keeps filesystem policy A, the next wrap gets B |
| Concurrent per-call `customConfig.filesystem` (deny A / deny B) | each call confined by its own: correct |
| Per-call `customConfig.network.allowedDomains=[example.com]`, global `[]` | `com=000`: **ignored** |
| Per-call `allowedDomains=[]`, global `[example.com]` | `com=200`: **ignored** |
| Running command allowed `example.com`, then `updateConfig` to `example.org` | the running command gets `com=000 org=200`: **global network policy changes under it** |
| `registerCommandNetworkLists`, two concurrent ids | `com=200 org=000` and `com=000 org=200`: isolated |
| Command 2 presenting command 1's id (14 occurrences rewritten) | `com=200 org=000`: **gets command 1's list** (the library documents this as attribution, not a boundary) |
| **Workaround: one `srt` process per call**, concurrent, own settings | A: `com=200 org=000`, `content-B`, deny A. B: `com=000 org=200`, `content-A`, deny B |

Network controls without sandbox: both domains return 200. The per-call `srt` process also passes stdin through (`via-stdin`), and `SIGTERM` to it leaves no survivors. Cost: about 250 to 280 ms per command (mean of 5, `srt` started with `node`; 1 to 2 ms for plain `sh`).

**The in-process library is a process-wide singleton for the network half** (the same hazard shape as the shared `RegisteredTool.enable()` flag discussed in [embedded-agent-worker.md](embedded-agent-worker.md#sandbox--tool-policy-hardening-ff-2)). The per-call process removes it.

**Q2 verdict: PARTIAL.** Works with the target-user, per-call `srt` composition; server-side wrapping with argv delivery does not.

## Q3. The calling agent's own Bash tool

### `claude-sdk`: the CLI confines its own Bash, natively

Observable confirmed before any run (Q12): `sandbox` exists in the installed SDK 0.3.238 types, both as `Options.sandbox` and as a settings-file key (`enabled`, `failIfUnavailable`, `allowUnsandboxedCommands`, `network.allowedDomains`, `network.strictAllowlist`, `filesystem.denyRead` / `allowRead` / `allowWrite` / `denyWrite`). The bundled CLI binary contains the ASRT strings (`apply-seccomp`, `SRT_ENCODED_CMD`).

**Proxy:** the model was a local scripted stub (`ANTHROPIC_BASE_URL`, fake key). Real: SDK, bundled CLI, its Bash and Read tools, its sandbox. `permissionMode: 'bypassPermissions'` and `settingSources: ['user','local']` as in `sdk-engine.ts`.

| Tool call | No sandbox (control) | `Options.sandbox` | `settings.json` `sandbox` block only |
|---|---|---|---|
| Bash `cat` an allowed file | content | content | content |
| Bash `cat` the denied file | `CLAUDE-SECRET-VALUE` | `Permission denied` | `Permission denied` |
| Bash write outside the cwd | `wrote` | `Read-only file system` | `Read-only file system` |
| Bash `curl` allowed / other domain | `200` / `200` | `200` / `403` | `200` / `403` |
| **Read tool** on the denied file | content | **content (not confined)** | **content (not confined)** |

Further measurements:

- `dangerouslyDisableSandbox: true` from the model: refused with `allowUnsandboxedCommands: false`; **with the default it escapes** (`CLAUDE-SECRET-VALUE`), with no prompt under `bypassPermissions`.
- A permission rule `deny: ["Read(//abs/path)"]` blocks the Read tool even under `bypassPermissions` (`File is in a directory that is denied by your permission settings.`), and the sandboxed Bash `cat` is denied too.
- `bwrap` missing from `PATH`, `failIfUnavailable` unset: via **`settings.json` the command runs unsandboxed** (`CLAUDE-SECRET-VALUE`, warning on stderr only); via `Options.sandbox` the query errors. With `failIfUnavailable: true` both error.
- `bwrap` present but blocked by the AppArmor restriction: the command fails with the `bwrap` error (it does not run unsandboxed).

So the engine needs no sandbox mechanism of its own, but "zero new code" is not right. Layer 2 must set `Options.sandbox` with `failIfUnavailable: true` and `allowUnsandboxedCommands: false`, **and** emit `Read` / `Edit` permission deny rules, because the sandbox covers Bash only.

Open, not measured: how a user's own `~/.claude/settings.json` sandbox arrays merge with the definition's (`settingSources` loads them). The type docs say several arrays are merged, which would let a user's settings widen a definition's policy.

### `openai-api`: wrap inside `runBash`

Run with `cwd = packages/embedded-agent`, real `runBash` and `buildBashEnv` (the package was imported from the disposable install by absolute path; nothing was added to a `package.json`):

```text
typeof SandboxManager: object
control: runBash unsandboxed cat secret   -> exitCode 0, "Q3-SECRET\n"
allow: sandboxed cat /etc/hostname        -> exitCode 0, "runnervmu7lcj\n"
deny: sandboxed cat secret                -> exitCode 1, "cat: ...: Permission denied"
timeout kill, sandboxed (plain and TERM trap): timedOut true, SURVIVORS (none), trap did NOT run
timeout kill, unsandboxed TERM trap (control): trap ran
```

The integration point is `runBash` in `packages/embedded-agent/src/tools/bash.ts`. Each embedded-agent worker is its own process with one definition, so the in-process singleton is harmless there. It loses graceful SIGTERM as in Q2.2.

### Q3.4 How the gateway and the Bash tool share one configuration

**Recommendation: a field on the definition, read by the server from its own database.** Concretely, `embedded_agents` (the actual table name) gains a nullable JSON column such as `sandbox_config`, with `filesystem.{denyRead,allowRead,allowWrite,denyWrite}` and `network.{allowedDomains,deniedDomains}`, the keys ASRT and the SDK share. **This is a DDL change: an owner gate for the Layer 2 Issue. No migration is added here.** No existing column fits.

Reading the worker's own settings file from the server is a non-starter: in multi-user mode the server cannot read inside the user's 0700 home (measured in Q2.3), and the file would be writable by the party it confines.

Two things the column alone does not solve, for the Layer 2 AC:

- `CallerCommandContext` carries only `originSessionId`. A session can hold several embedded-agent workers with different definitions, so the context must also carry the calling worker (or its definition id).
- Stored commands (hooks, conditional wakeups) run later than they were authored. Which definition's policy applies, and what applies with no caller at all, is Issue [#2334](https://github.com/ms2sato/agent-console/issues/2334).

**Q3 verdict: PASS** (stub model; billed turn outstanding).

## Q4. Switch-to-self-built criteria

| Criterion | Met? | Positive control that rules out a broken test |
|---|---|---|
| Q1: cannot run unprivileged even with mitigations | **No.** Works with the profile or the sysctl | the same runner reproduces the host failure first, then succeeds |
| Q2.4: singleton with no safe multi-tenant story and no workaround | **No.** The singleton is real; one `srt` process per call works | per-call test shows both policies enforced concurrently; domains return 200 unsandboxed |
| Q2.2: timeout / kill semantics cannot be preserved | **No.** Termination is preserved; graceful SIGTERM needs leaf-first signalling | unsandboxed trap runs; sandboxed `touch` works; leaf-first run shows the trap |
| Q2.3: elevated composition cannot work | **No.** Target-user `srt` works through the real `run_process` and hook paths | unsandboxed elevated control in the same run |

Negative results and their controls: per-call network override ignored (global list gives `com=200`); cross-user network failure (same user and target-user `srt` give `com=200`); outermost ordering (unwrapped invocation succeeds); Read tool unconfined (Bash confined in the same run).

No criterion resolves NO-GO, so the AC's addendum (one line per alternative per NO-GO criterion) does not apply.

## Q5. Self-pass (Q12 / Q13)

**Executability.** The `claude-sdk` settings shape was read from the installed SDK before any run. Nothing was billed.

**Proxies, and what stayed real.**

| Substituted | Real |
|---|---|
| GitHub runner for the dogfood host (kernel 7.0.0-azure, not 6.8.0) | Ubuntu 24.04, bwrap 0.9.0, aarch64, the AppArmor restriction |
| A user created on the runner for the Tier-2 container's users (approved deviation) | a second OS user, 0700 home, real elevation |
| The runner's unrestricted elevation rules for production's `sh` / `bash`-only rules | the same argv shape, built by the production helpers |
| Probe scripts calling `wrapWithSandbox` for the future in-gateway wrap | `spawnCallerCommand`, `runCallerHookCommand`, `runAsUser`, `InteractiveProcessManager`, `runBash` |
| A scripted local model for the Anthropic API | SDK, CLI binary, tools, sandbox |

**Polarity.** Every enforcement claim above is paired: an allowed operation succeeds and the denied one fails, and the denied operation succeeds without the sandbox. The one control that is not paired that way, `/etc/shadow`, is marked vacuous and carries no claim.

## Overall recommendation: GO

Cited switch criteria met: **none**.

For the Layer 2 Issue:

1. **Owner decision (host):** install `bubblewrap`, `socat`, `ripgrep`; load a `userns` AppArmor profile for `/usr/bin/bwrap` (preferred over the sysctl). The profile lets any local user obtain a user namespace *through bwrap*; that is the accepted surface to weigh. The setup and deploy scripts must own both, and a deploy check should prove `bwrap` runs.
2. **Owner decision (DDL):** `embedded_agents.sandbox_config`, and a caller identity on `CallerCommandContext`.
3. **Gateway:** one `srt` process per command, as the command's OS user; command and settings in files the confined command cannot rewrite; absolute paths for `bun` and `cli.js`.
4. **Kill path:** signal leaf processes first where a graceful stop matters; document that background processes end with the command.
5. **`claude-sdk`:** `Options.sandbox` with `failIfUnavailable: true`, `allowUnsandboxedCommands: false`, `strictAllowlist: true`, plus `Read` / `Edit` deny rules; settle the user-settings merge question.
6. **Fail closed** wherever ASRT cannot start.
7. **Leftover, owner-gated:** one billed `claude-sdk` turn on the production-shaped host once the restriction is lifted.
