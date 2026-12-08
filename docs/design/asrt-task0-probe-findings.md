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

`q1.json` as written to disk (an unquoted shell heredoc expanded `$HOME` before ASRT read it; `$HOME` in the commands below is likewise shell-expanded): `{"network":{"allowedDomains":[],"deniedDomains":[]},"filesystem":{"denyRead":["/etc/shadow","/home/runner/q1-secret","/home/runner/.bashrc"],"allowWrite":[],"denyWrite":[]}}`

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

Commands: `q22()`, `killCase()`, `groupKillCase()` and `leafFirstCase()` in [Appendix: probe code](#appendix-probe-code).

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

Commands and configuration for every row: function `q24()` in [Appendix: probe code](#appendix-probe-code), in the same order as the rows (`Q2.4(1)` to `Q2.4(6)`).

Captured output of the first three rows (run 46246701455). `q4-a` and `q4-b` hold `content-A` and `content-B`, and each command is `cat q4-a q4-b; true`, so a denied file shows up as a `Permission denied` line and a missing line on stdout (the exit code is 0 because of `; true`):

```text
######## Q2.4(1) second initialize() without reset
getConfig().filesystem.denyRead after initialize(A); initialize(B): ["/home/runner/q4-a"]
wrap after both:  {"exitCode":0,"stdout":"content-B","stderr":"cat: /home/runner/q4-a: Permission denied"}

######## Q2.4(2) in-flight command keeps the filesystem policy it was wrapped with
second wrap (after updateConfig(B)): {"exitCode":0,"stdout":"content-A","stderr":"cat: /home/runner/q4-b: Permission denied"}
first, in-flight (wrapped under A):  {"exitCode":0,"stdout":"content-B","stderr":"cat: /home/runner/q4-a: Permission denied"}

######## Q2.4(3) per-call customConfig.filesystem, concurrent
call with denyRead=A: {"exitCode":0,"stdout":"content-B","stderr":"cat: /home/runner/q4-a: Permission denied"}
call with denyRead=B: {"exitCode":0,"stdout":"content-A","stderr":"cat: /home/runner/q4-b: Permission denied"}
```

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
- Stored commands (hooks, conditional wakeups) run later than they were authored. Which definition's policy applies, and what applies with no caller at all, was Issue [#2334](https://github.com/ms2sato/agent-console/issues/2334). **Settled by Issue [#2356](https://github.com/ms2sato/agent-console/issues/2356):** identity for a stored hook command is the run-time effective spawn user (`resolveEffectiveSpawnUsername`) plus the worktree path, resolved fresh on every run, whether or not a caller (origin session) exists at all -- so #2334's "no caller at all" case needed no separate design.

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

## Appendix: probe code

The exact code that produced the outputs above, copied from the deleted probe branch. It is a record, not a maintained script. Rerunning needs a disposable Ubuntu 24.04 machine with the repository checked out at `.probe2336/`'s parent, `bun install` done, ASRT 0.0.83 in `/opt/asrt-probe`, a second user `probeuser` (home mode 0700) and a directory `/srv/probe-shared` owned by that user, and the AppArmor profile shown in Q1 loaded.

| Run | Executed (environment) |
|---|---|
| 46246159298 | `q3-claude.ts full`; `q2.ts q21`; `q2.ts q23env` (`PORT=45999 AUTH_MODE=none`); first versions of the other steps |
| 46246701455 | `q3-claude.ts missing`; `q1.sh`; `q2.ts q22`; `q2.ts q23` (`AUTH_MODE=multi-user`); `q2.ts q24`; `q3-openai.ts` |
| 46247060447 | `q1.sh` before and after `sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` |
| 46247262730 | `q2-target.ts` (`AUTH_MODE=multi-user`) |

All `q2.ts` and `q2-target.ts` steps ran with `NODE_ENV=production LOG_LEVEL=silent` from the repository root; the `q3-*` steps ran from `packages/embedded-agent`.

<details>
<summary>.probe2336/lib.ts</summary>

```ts
// Throwaway probe helpers for Issue #2336. Never merged.
import { SandboxManager } from '/opt/asrt-probe/node_modules/@anthropic-ai/sandbox-runtime/dist/index.js';

export { SandboxManager };

export function section(title: string): void {
  console.log(`\n######## ${title}`);
}

export function show(label: string, value: unknown): void {
  console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run argv, return trimmed outputs. */
export async function exec(argv: string[], opts: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}) {
  const p = Bun.spawn(argv, {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : 'ignore',
    cwd: opts.cwd,
    env: opts.env ?? (process.env as Record<string, string>),
  });
  const timer = setTimeout(() => p.kill('SIGKILL'), 30_000);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  clearTimeout(timer);
  return { exitCode, stdout: stdout.trim().slice(0, 1500), stderr: stderr.trim().slice(0, 900) };
}

export const sh = (command: string, opts: Parameters<typeof exec>[1] = {}) => exec(['sh', '-c', command], opts);

export async function report(label: string, command: string, opts: Parameters<typeof exec>[1] = {}) {
  console.log(`$ [${label}] ${command.length > 300 ? `${command.slice(0, 120)} ...(${command.length} chars)` : command}`);
  console.log(JSON.stringify(await sh(command, opts)));
}

export function baseConfig(over: { network?: Record<string, unknown>; filesystem?: Record<string, unknown> } = {}) {
  return {
    network: { allowedDomains: [] as string[], deniedDomains: [] as string[], ...over.network },
    filesystem: { denyRead: [] as string[], allowWrite: [] as string[], denyWrite: [] as string[], ...over.filesystem },
  };
}

export const curl = (url: string) => `curl -sS -o /dev/null -w '%{http_code}' --max-time 15 ${url}`;
```

</details>

<details>
<summary>.probe2336/q1.sh</summary>

```bash
#!/usr/bin/env bash
# Q1: does ASRT run unprivileged, and does it enforce? Throwaway (Issue #2336).
echo "######## Q1 [$1]"
echo "sysctl: $(sysctl -n kernel.apparmor_restrict_unprivileged_userns)  user: $(id -un)"
echo "own secret" > "$HOME/q1-secret"
cat > /tmp/q1.json <<EOF
{"network":{"allowedDomains":[],"deniedDomains":[]},"filesystem":{"denyRead":["/etc/shadow","$HOME/q1-secret","$HOME/.bashrc"],"allowWrite":[],"denyWrite":[]}}
EOF
run() { echo "\$ $*"; "$@" > /tmp/q1.out 2>&1; rc=$?; head -c 600 /tmp/q1.out; echo; echo "EXIT $rc"; }
cd /opt/asrt-probe || exit 1
run bwrap --ro-bind / / --dev /dev --proc /proc --unshare-user --unshare-pid --unshare-net true
run bun x srt -c "echo hello-from-sandbox"
echo "-- allow control"
run bun x srt --settings /tmp/q1.json -c "cat /etc/hostname"
echo "-- /etc/shadow: without sandbox, then with deny (vacuous for a non-shadow user)"
run head -c 20 /etc/shadow
run bun x srt --settings /tmp/q1.json -c "cat /etc/shadow"
echo "-- own-readable secret: without sandbox, then with deny"
run cat "$HOME/q1-secret"
run bun x srt --settings /tmp/q1.json -c "cat $HOME/q1-secret"
echo "-- ~/.bashrc: without sandbox, then with deny"
run head -n 2 "$HOME/.bashrc"
run bun x srt --settings /tmp/q1.json -c "head -n 2 $HOME/.bashrc"
echo "-- apply-seccomp (arm64): AF_UNIX socket, without sandbox then inside"
run python3 -c "import socket; socket.socket(socket.AF_UNIX); print('unix socket created')"
run bun x srt --settings /tmp/q1.json -c "python3 -c 'import socket; socket.socket(socket.AF_UNIX); print(1)' 2>&1 | tail -n 1"
echo "-- scope of the relaxation: a non-bwrap user namespace request by the same user"
run unshare -Ur true
```

</details>

<details>
<summary>.probe2336/q2.ts</summary>

```ts
// Q2 / Q4: gateway composition. Throwaway (Issue #2336). Real gateway, real bwrap, real OS users.
import * as fs from 'node:fs';
import { SandboxManager, section, show, sleep, sh, report, baseConfig, curl } from './lib.ts';
import {
  spawnCallerCommand,
  runCallerHookCommand,
  type CallerCommandContext,
} from '../packages/server/src/services/caller-command-execution.ts';
import { runAsUser } from '../packages/server/src/services/privilege-elevation.ts';
import { listDescendantPids } from '../packages/server/src/lib/process-tree.ts';

const context: CallerCommandContext = { callerKind: 'embedded-agent', originSessionId: 'probe', isDesignatedOrchestrator: false };
const HOME = process.env.HOME!;
const WT = `${HOME}/probe-wt-dir`;
const SECRET = `${HOME}/q2-secret`;
const USER2 = 'probeuser';
const U_HOME = `/home/${USER2}`; // mode 0700: the server user cannot stat inside it
const U_SHARED = '/srv/probe-shared'; // owned by probeuser, world-traversable
const only = process.argv[2] ?? 'all';

fs.mkdirSync(WT, { recursive: true });
fs.writeFileSync(SECRET, 'SERVER-USER-SECRET\n');

const survivors = (marker: string) => sh(`ps -eo pid,ppid,pgid,user,args | grep -E '${marker}' | grep -v grep | grep -v ' bwrap ' | cut -c1-110`);

async function drain(p: ReturnType<typeof spawnCallerCommand>) {
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(p.subprocess.stdout).text(),
    new Response(p.subprocess.stderr).text(),
    p.subprocess.exited,
  ]);
  return { exitCode, stdout: stdout.trim().slice(0, 3000), stderr: stderr.trim().slice(0, 600) };
}

async function stdinCase(label: string, username: string | null, cwd: string) {
  const wrapped = await SandboxManager.wrapWithSandbox('while read -r line; do echo "got:$line pid=$$"; done; echo eof');
  const p = spawnCallerCommand({ username, command: wrapped, cwd }, context);
  const reader = p.subprocess.stdout.getReader();
  const timer = setTimeout(() => p.subprocess.kill('SIGKILL'), 20_000);
  for (const msg of ['first', 'second']) {
    p.stdin.write(`${msg}\n`);
    await p.stdin.flush();
    const chunk = await reader.read();
    show(`${label} wrote ${msg}, read`, new TextDecoder().decode(chunk.value ?? new Uint8Array()).trim());
  }
  p.stdin.end();
  const rest = await reader.read();
  show(`${label} after end()`, new TextDecoder().decode(rest.value ?? new Uint8Array()).trim());
  show(`${label} exit`, await p.subprocess.exited);
  show(`${label} stderr`, (await new Response(p.subprocess.stderr).text()).trim().slice(0, 600));
  clearTimeout(timer);
}

async function trapControl(sandboxed: boolean) {
  fs.rmSync('/tmp/q2-term', { force: true });
  const command = sandboxed ? await SandboxManager.wrapWithSandbox('touch /tmp/q2-term') : 'touch /tmp/q2-term';
  await sh(command);
  show(`control: the trap file is writable and visible outside (sandboxed=${sandboxed})`, fs.existsSync('/tmp/q2-term'));
}

async function leafFirstCase() {
  section('Q2.2 accommodation: SIGTERM only the non-bwrap descendants first, wrapper untouched');
  fs.rmSync('/tmp/q2-term', { force: true });
  const command = await SandboxManager.wrapWithSandbox('trap "touch /tmp/q2-term; exit 0" TERM; sleep 61008 & wait');
  const p = spawnCallerCommand({ command, cwd: '/tmp', newProcessGroup: true }, context);
  p.stdin.end();
  await sleep(1500);
  const pids = await listDescendantPids(p.subprocess.pid);
  const comms: Array<[number, string]> = pids.map((pid) => [pid, fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')]);
  show('descendants', comms.map(([pid, c]) => `${pid} ${c.slice(0, 60)}`));
  const leaves = comms.filter(([, c]) => !c.startsWith('bwrap') && !c.includes('apply-seccomp') && !c.includes('socat') && c.includes('61008')).map(([pid]) => pid);
  show('signalled (non-infrastructure descendants carrying the command)', leaves);
  for (const pid of leaves) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  await sleep(2000);
  show('SIGTERM trap file', fs.existsSync('/tmp/q2-term') ? 'present' : 'absent');
  show('SURVIVORS', (await survivors('sleep 61008')).stdout || '(none)');
  try { process.kill(-p.subprocess.pid, 'SIGKILL'); } catch {}
}

async function killCase(label: string, inner: string, marker: string, sandboxed: boolean, username: string | null) {
  section(`Q2.2 ${label} sandboxed=${sandboxed} user=${username ?? 'server'}`);
  fs.rmSync('/tmp/q2-term', { force: true });
  const command = sandboxed ? await SandboxManager.wrapWithSandbox(inner) : inner;
  const started = Date.now();
  const pending = runCallerHookCommand({ command, worktreePath: '/tmp', env: {}, requestUsername: username, timeoutMs: 2500, context });
  await sleep(1200);
  show('while running (outer namespace ps)', (await survivors(marker)).stdout);
  show('result', await pending);
  show('returned after ms', Date.now() - started);
  await sleep(4000);
  show('SURVIVORS 4s later', (await survivors(marker)).stdout || '(none)');
  show('SIGTERM trap file', fs.existsSync('/tmp/q2-term') ? 'present (inner process received SIGTERM)' : 'absent');
}

async function groupKillCase(label: string, inner: string, marker: string, sandboxed: boolean, target: 'outer-pid' | 'group') {
  section(`Q2.2 ${label} sandboxed=${sandboxed} signal=${target}`);
  fs.rmSync('/tmp/q2-term', { force: true });
  const command = sandboxed ? await SandboxManager.wrapWithSandbox(inner) : inner;
  const p = spawnCallerCommand({ command, cwd: '/tmp', newProcessGroup: true }, context);
  p.stdin.end();
  await sleep(1200);
  show('outer pid', p.subprocess.pid);
  show('listDescendantPids(outer)', await listDescendantPids(p.subprocess.pid));
  show('ps forest', (await sh(`ps -eo pid,ppid,pgid,sid,args --forest | grep -E '${marker}|bwrap|socat|apply-seccomp' | grep -v grep | cut -c1-170`)).stdout);
  process.kill(target === 'group' ? -p.subprocess.pid : p.subprocess.pid, 'SIGTERM');
  await sleep(3000);
  show('SURVIVORS 3s later', (await survivors(marker)).stdout || '(none)');
  show('SIGTERM trap file', fs.existsSync('/tmp/q2-term') ? 'present' : 'absent');
  await sh(`pkill -KILL -f '${marker}'`);
}

async function q21() {
  section('Q2.1 long-lived stdin through spawnCallerCommand (server user)');
  await SandboxManager.initialize(baseConfig({ filesystem: { allowWrite: [WT] } }));
  await stdinCase('server-user', null, WT);
}

async function q22() {
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig({ filesystem: { allowWrite: ['/tmp'] } }));
  for (const sandboxed of [false, true]) {
    await trapControl(sandboxed);
    await killCase('hook timeout', 'sleep 61001 & sleep 61002; true', 'sleep 6100', sandboxed, null);
    await killCase('hook timeout with TERM trap', 'trap "touch /tmp/q2-term; exit 0" TERM; sleep 61003 & wait', 'sleep 61003', sandboxed, null);
    await killCase('hook timeout TERM-ignoring', 'trap "" TERM; sleep 61004; true', 'sleep 61004', sandboxed, null);
    await groupKillCase('direct signal', 'trap "touch /tmp/q2-term; exit 0" TERM; sleep 61005 & wait', 'sleep 61005', sandboxed, 'outer-pid');
    await groupKillCase('direct signal', 'trap "touch /tmp/q2-term; exit 0" TERM; sleep 61006 & wait', 'sleep 61006', sandboxed, 'group');
  }
  for (const sandboxed of [false, true]) {
    section(`Q2.2 backgrounded grandchild after normal exit, sandboxed=${sandboxed}`);
    const inner = 'nohup sleep 61007 >/dev/null 2>&1 & echo started';
    const command = sandboxed ? await SandboxManager.wrapWithSandbox(inner) : inner;
    show('result', await runCallerHookCommand({ command, worktreePath: '/tmp', env: {}, context }));
    await sleep(1000);
    show('SURVIVORS', (await survivors('sleep 61007')).stdout || '(none)');
    await sh(`pkill -KILL -f 'sleep 61007'`);
  }
  await leafFirstCase();
}

const CLI = '/opt/asrt-probe/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js';
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

async function q23() {
  show('AUTH_MODE', process.env.AUTH_MODE);
  await sh(`sudo -u ${USER2} -i sh -c 'echo TARGET-SECRET > ${U_HOME}/secret; echo target-ok > ${U_HOME}/readable; mkdir -p ${U_HOME}/wt; echo TARGET-SHARED-SECRET > ${U_SHARED}/secret; echo shared-ok > ${U_SHARED}/readable; mkdir -p ${U_SHARED}/wt'`);
  await sh(`sudo install -m 0755 ${process.execPath} /usr/local/bin/bun-probe`);
  const viaStdin = async (label: string, wrapped: string, cwd: string, env: Record<string, string> = {}) => {
    const r = await runAsUser({ username: USER2, command: 'sh -s', stdin: wrapped, cwd, env, timeoutMs: 30_000 });
    show(label, { exitCode: r.exitCode, stdout: r.stdout.slice(0, 1500), stderr: r.stderr.slice(0, 900) });
  };

  section('Q2.3(a) 0700 target home, wrap done by the SERVER process: what does the sandbox see, where do writes go?');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig({ filesystem: { denyRead: [`${U_HOME}/secret`], allowWrite: [`${U_HOME}/wt`] } }));
  const diag = `id -un; ls -la ${U_HOME}; grep probeuser /proc/self/mountinfo | cut -d' ' -f4-10; cat ${U_HOME}/secret; echo inside > ${U_HOME}/outside && echo wrote-outside; cat ${U_HOME}/outside`;
  await viaStdin('sandboxed', await SandboxManager.wrapWithSandbox(diag), `${U_HOME}/wt`);
  show('on the REAL filesystem afterwards', (await sh(`sudo ls -la ${U_HOME}`)).stdout);
  await sh(`sudo rm -f ${U_HOME}/outside`);

  section('Q2.3(a) alternative: the TARGET user runs the srt CLI (wrapper and proxy in the target identity)');
  for (const [place, base] of [['home0700', U_HOME], ['shared', U_SHARED]] as const) {
    const settings = `/tmp/asrt-${place}.json`;
    fs.writeFileSync(settings, JSON.stringify(baseConfig({ filesystem: { denyRead: [`${base}/secret`], allowWrite: [`${base}/wt`] }, network: { allowedDomains: ['example.com'] } })));
    fs.chmodSync(settings, 0o644);
    const inner = `id -un; echo allow:; cat ${base}/readable; echo deny:; cat ${base}/secret; touch ${base}/wt/in && echo write-in-ok; touch ${base}/outside && echo write-out-ok || echo write-out-refused; echo com=$(${curl('https://example.com')} 2>/dev/null) org=$(${curl('https://example.org')} 2>/dev/null)`;
    await viaStdin(`${place}: srt CLI as target user`, `exec /usr/local/bin/bun-probe ${CLI} --settings ${settings} -c ${shellQuote(inner)}`, `${base}/wt`);
    show(`${place}: outside file exists on the real fs?`, (await sh(`sudo test -e ${base}/outside && echo yes || echo no`)).stdout);
    await sh(`sudo rm -f ${base}/outside ${base}/wt/in`);
  }

  section('Q2.3(a) network, wrap by server, delivery by stdin (proxy owned by the server user)');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig({ network: { allowedDomains: ['example.com'] } }));
  await viaStdin('com / org', await SandboxManager.wrapWithSandbox(`echo com=$(${curl('https://example.com')} 2>/dev/null) org=$(${curl('https://example.org')} 2>/dev/null)`), '/tmp');

  section('Q2.3 argv-form corner cases through the elevated login shell (no sandbox)');
  for (const [label, inner] of [['multi-line', 'echo line-one\necho line-two'], ['variable', 'x=assigned; echo "x=$x"']] as const) {
    show(label, await runCallerHookCommand({ command: inner, worktreePath: '/tmp', env: {}, requestUsername: USER2, context }));
  }

  section('Q2.3 elevated long-lived stdin: wrapped string in a script file, spawnCallerCommand runs `sh <file>`');
  const file = '/tmp/asrt-wrapped.sh';
  fs.writeFileSync(file, await SandboxManager.wrapWithSandbox('while read -r line; do echo "got:$line user=$(id -un)"; done; echo eof'));
  fs.chmodSync(file, 0o644);
  const p = spawnCallerCommand({ username: USER2, command: `sh ${file}`, cwd: '/tmp' }, context);
  const reader = p.subprocess.stdout.getReader();
  const timer = setTimeout(() => p.subprocess.kill('SIGKILL'), 20_000);
  try {
    for (const msg of ['first', 'second']) {
      p.stdin.write(`${msg}\n`);
      await p.stdin.flush();
      show(`wrote ${msg}, read`, new TextDecoder().decode((await reader.read()).value ?? new Uint8Array()).trim());
    }
    p.stdin.end();
    show('after end()', new TextDecoder().decode((await reader.read()).value ?? new Uint8Array()).trim());
    show('exit', await p.subprocess.exited);
  } catch (error) {
    show('error', (error as Error).message);
  }
  show('stderr', (await new Response(p.subprocess.stderr).text()).trim().slice(0, 600));
  clearTimeout(timer);

  section('Q2.3 elevated timeout kill; command string is `sh <file>`, the file holds the plain or the wrapped command');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig({ filesystem: { allowWrite: ['/tmp'] } }));
  for (const sandboxed of [false, true]) {
    const inner = 'sleep 61011 & sleep 61012; true';
    const f = `/tmp/asrt-kill-${sandboxed}.sh`;
    fs.writeFileSync(f, sandboxed ? await SandboxManager.wrapWithSandbox(inner) : inner);
    fs.chmodSync(f, 0o644);
    show('file holds a sandboxed command', sandboxed);
    await killCase('elevated hook timeout (see "file holds" line above)', `sh ${f}`, 'sleep 6101', false, USER2);
    await sh(`sudo pkill -KILL -f 'sleep 6101'`);
  }

  section('Q2.3(b) sandbox-outermost: wrap the whole elevation invocation');
  const outer = `sudo -n -u ${USER2} -i sh -c 'id -un'`;
  await report('control, no sandbox', outer);
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig());
  await report('wrapped', await SandboxManager.wrapWithSandbox(outer));

  section('Q2.3 env inside the elevated sandbox (stdin delivery)');
  process.env.PROBE_SERVER_CANARY = 'server-env-canary';
  const envWrapped = await SandboxManager.wrapWithSandbox('echo "canary=${PROBE_SERVER_CANARY:-absent} hook=${HOOK_VAR:-absent} PORT=${PORT:-absent} HOME=$HOME USER=$USER proxy_set=${HTTPS_PROXY:+yes}"');
  show('server canary embedded in wrapped string?', envWrapped.includes('server-env-canary'));
  await viaStdin('env', envWrapped, '/tmp', { HOOK_VAR: 'from-hook' });
}

async function q23env() {
  section('Q2.3 getCleanChildProcessEnv() on the non-elevated branch, process INSIDE the sandbox');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig());
  const probe = 'echo "PORT=${PORT:-absent} AUTH_MODE=${AUTH_MODE:-absent} hook=${HOOK_VAR:-absent} proxy_set=${HTTPS_PROXY:+yes}"';
  show('server process env', { PORT: process.env.PORT, AUTH_MODE: process.env.AUTH_MODE });
  show('sandboxed via gateway', await runCallerHookCommand({ command: await SandboxManager.wrapWithSandbox(probe), worktreePath: '/tmp', env: { HOOK_VAR: 'from-hook' }, context }));

  section('Q2 wrapped string visibility to another OS user (proxy credential in argv)');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig({ network: { allowedDomains: ['example.com'] } }));
  const wrapped = await SandboxManager.wrapWithSandbox('sleep 61020', undefined, undefined, undefined, { commandId: 'probe-command-id-0123456789abcdef' });
  const p = spawnCallerCommand({ command: wrapped, cwd: '/tmp', newProcessGroup: true }, context);
  p.stdin.end();
  await sleep(1000);
  show('lines of ps (as probeuser) carrying a proxy URL with credentials', (await sh(`sudo -u ${USER2} -i sh -c 'ps -eo user,args' | grep -c 'HTTPS_PROXY.*@localhost'`)).stdout);
  show('redacted sample', (await sh(`sudo -u ${USER2} -i sh -c 'ps -eo user,args' | grep -o 'HTTPS_PROXY [^ ]*' | head -1 | sed -E 's#(//[^:]*:)[^@]*@#\\1<REDACTED>@#'`)).stdout);
  process.kill(-p.subprocess.pid, 'SIGKILL');

  section('Q2 mandatory write denies follow the WRAPPING process cwd, not the command cwd');
  fs.mkdirSync(`${WT}/.git/hooks`, { recursive: true });
  const before = process.cwd();
  for (const [label, dir] of [['wrap with server cwd elsewhere', before], ['wrap with server cwd = worktree', WT]] as const) {
    process.chdir(dir);
    await SandboxManager.reset();
    await SandboxManager.initialize(baseConfig({ filesystem: { allowWrite: [WT] } }));
    const w = await SandboxManager.wrapWithSandbox(`touch ${WT}/plain && echo plain-ok; echo x > ${WT}/.git/hooks/pre-commit && echo hook-written; echo x >> ${WT}/.bashrc && echo bashrc-written; true`);
    process.chdir(before);
    show(label, await runCallerHookCommand({ command: w, worktreePath: WT, env: {}, context }));
    await sh(`rm -f ${WT}/.git/hooks/pre-commit ${WT}/.bashrc ${WT}/plain`);
  }
}

async function q24() {
  const A = `${HOME}/q4-a`;
  const B = `${HOME}/q4-b`;
  fs.writeFileSync(A, 'content-A\n');
  fs.writeFileSync(B, 'content-B\n');
  const cat = `cat ${A} ${B}; true`;
  const denyA = baseConfig({ filesystem: { denyRead: [A] } });
  const denyB = baseConfig({ filesystem: { denyRead: [B] } });

  section('Q2.4(1) second initialize() without reset');
  await SandboxManager.reset();
  await SandboxManager.initialize(denyA);
  await SandboxManager.initialize(denyB);
  show('getConfig().filesystem.denyRead after initialize(A); initialize(B)', SandboxManager.getConfig()?.filesystem.denyRead);
  await report('wrap after both', await SandboxManager.wrapWithSandbox(cat));

  section('Q2.4(2) in-flight command keeps the filesystem policy it was wrapped with');
  const inFlight = sh(await SandboxManager.wrapWithSandbox(`sleep 3; ${cat}`));
  await sleep(500);
  SandboxManager.updateConfig(denyB);
  show('second wrap (after updateConfig(B))', await sh(await SandboxManager.wrapWithSandbox(cat)));
  show('first, in-flight (wrapped under A)', await inFlight);

  section('Q2.4(3) per-call customConfig.filesystem, concurrent');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig());
  const wraps = await Promise.all(
    [[A], [B]].map((denyRead) => SandboxManager.wrapWithSandbox(`sleep 1; ${cat}`, undefined, { filesystem: { denyRead, allowWrite: [], denyWrite: [] } })),
  );
  const results = await Promise.all(wraps.map((w) => sh(w)));
  show('call with denyRead=A', results[0]);
  show('call with denyRead=B', results[1]);

  section('Q2.4(4) network: controls without sandbox');
  await report('example.com', curl('https://example.com'));
  await report('example.org', curl('https://example.org'));

  const both = `echo "com=$(${curl('https://example.com')} 2>/dev/null) org=$(${curl('https://example.org')} 2>/dev/null)"`;

  section('Q2.4(4) per-call customConfig.network.allowedDomains while global allowedDomains=[]');
  show('custom allowedDomains=[example.com]', await sh(await SandboxManager.wrapWithSandbox(both, undefined, { network: { allowedDomains: ['example.com'], deniedDomains: [] } })));

  section('Q2.4(4) global allowedDomains applies to every call, whatever customConfig says');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig({ network: { allowedDomains: ['example.com'] } }));
  show('custom allowedDomains=[] under global [example.com]', await sh(await SandboxManager.wrapWithSandbox(both, undefined, { network: { allowedDomains: [], deniedDomains: [] } })));

  section('Q2.4(4) updateConfig() changes an ALREADY RUNNING command network policy');
  const running = sh(await SandboxManager.wrapWithSandbox(`sleep 3; ${both}`));
  await sleep(500);
  SandboxManager.updateConfig(baseConfig({ network: { allowedDomains: ['example.org'] } }));
  show('wrapped under [example.com], config changed to [example.org] while running', await running);

  section('Q2.4(5) per-command allow lists (registerCommandNetworkLists), concurrent');
  await SandboxManager.reset();
  await SandboxManager.initialize(baseConfig());
  const ids = [crypto.randomUUID() + crypto.randomUUID(), crypto.randomUUID() + crypto.randomUUID()].map((s) => s.replaceAll('-', ''));
  SandboxManager.registerCommandNetworkLists(ids[0], { allowedDomains: ['example.com'] });
  SandboxManager.registerCommandNetworkLists(ids[1], { allowedDomains: ['example.org'] });
  const perCommand = await Promise.all(ids.map((commandId) => SandboxManager.wrapWithSandbox(`sleep 1; ${both}`, undefined, undefined, undefined, { commandId })));
  const perResults = await Promise.all(perCommand.map((w) => sh(w)));
  show('command 1 (list: example.com)', perResults[0]);
  show('command 2 (list: example.org)', perResults[1]);
  // Command 2 presents command 1's id by rewriting the id in its own wrapped string.
  const enc = (id: string) => Buffer.from(id.slice(0, 100)).toString('base64').replace(/=+$/, '');
  const forged = perCommand[1].split(enc(ids[1])).join(enc(ids[0]));
  show('forgery: wrapped string rewritten to carry id 1 (changed?)', forged !== perCommand[1]);
  show('proxy-username occurrences of id 2, before / after rewrite', [perCommand[1].split(`srt.${enc(ids[1])}`).length - 1, forged.split(`srt.${enc(ids[1])}`).length - 1]);
  show('command 2 presenting id 1', await sh(forged));

  section('Q2.4(6) workaround: one srt CLI process per call, concurrent, own settings each');
  fs.writeFileSync('/tmp/w-a.json', JSON.stringify(baseConfig({ network: { allowedDomains: ['example.com'] }, filesystem: { denyRead: [A] } })));
  fs.writeFileSync('/tmp/w-b.json', JSON.stringify(baseConfig({ network: { allowedDomains: ['example.org'] }, filesystem: { denyRead: [B] } })));
  fs.writeFileSync('/tmp/w-cmd.sh', `sleep 1; ${both}; ${cat}\n`);
  const srt = '/opt/asrt-probe/node_modules/.bin/srt';
  const [wa, wb] = await Promise.all([sh(`${srt} --settings /tmp/w-a.json -c 'sh /tmp/w-cmd.sh'`), sh(`${srt} --settings /tmp/w-b.json -c 'sh /tmp/w-cmd.sh'`)]);
  show('srt process A (com, deny A)', wa);
  show('srt process B (org, deny B)', wb);
  show('srt CLI stdin passthrough', await sh(`printf 'via-stdin\\n' | ${srt} --settings /tmp/w-a.json -c 'cat'`));
  for (const cmd of ['sh -c true', `${srt} --settings /tmp/w-a.json -c true`]) {
    const t = performance.now();
    for (let i = 0; i < 5; i++) await sh(cmd);
    show(`mean ms over 5: ${cmd.split(' ')[0].split('/').pop()}`, Math.round((performance.now() - t) / 5));
  }
  section('Q2.4(6) killing the per-call srt process');
  const w = spawnCallerCommand({ command: `exec ${srt} --settings /tmp/w-a.json -c 'sleep 61030 & sleep 61031; true'`, cwd: '/tmp' }, context);
  w.stdin.end();
  await sleep(2500);
  show('running', (await survivors('sleep 6103')).stdout);
  w.subprocess.kill('SIGTERM');
  await sleep(4000);
  show('SURVIVORS after SIGTERM to the srt process', (await survivors('sleep 6103')).stdout || '(none)');
  show('srt drain', await drain(w));
  await sh(`pkill -KILL -f 'sleep 6103'`);
}

const cases: Record<string, () => Promise<void>> = { q21, q22, q23, q23env, q24 };
for (const [name, run] of Object.entries(cases)) {
  if (only !== 'all' && only !== name) continue;
  try {
    await run();
  } catch (error) {
    console.log(`PROBE ERROR in ${name}: ${(error as Error).stack?.slice(0, 1500)}`);
  }
}
await SandboxManager.reset();
process.exit(0);
```

</details>

<details>
<summary>.probe2336/q2-target.ts</summary>

```ts
// Recommended composition: the TARGET user runs the srt CLI, driven through the real
// InteractiveProcessManager (run_process) and the real hook gateway. Throwaway (Issue #2336).
import * as fs from 'node:fs';
import { section, show, sleep, sh, baseConfig } from './lib.ts';
import { InteractiveProcessManager } from '../packages/server/src/services/interactive-process-manager.ts';
import { runCallerHookCommand, type CallerCommandContext } from '../packages/server/src/services/caller-command-execution.ts';

const context: CallerCommandContext = { callerKind: 'embedded-agent', originSessionId: 'probe', isDesignatedOrchestrator: false };
const CLI = '/opt/asrt-probe/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js';
const USER2 = 'probeuser';
const WT = '/srv/probe-shared/wt';

await sh(`sudo install -m 0755 ${process.execPath} /usr/local/bin/bun-probe`);
await sh(`sudo -u ${USER2} -i sh -c 'mkdir -p ${WT}; echo TARGET-SECRET > /srv/probe-shared/secret'`);
fs.writeFileSync('/tmp/t.json', JSON.stringify(baseConfig({ filesystem: { denyRead: ['/srv/probe-shared/secret'], allowWrite: [WT] } })));

const cmdFile = (name: string, body: string) => {
  fs.writeFileSync(`/tmp/${name}.sh`, `${body}\n`);
  return `/tmp/${name}.sh`;
};
const plain = (file: string) => `exec sh ${file}`;
const sandboxed = (file: string) => `exec /usr/local/bin/bun-probe ${CLI} --settings /tmp/t.json -c 'sh ${file}'`;
const survivors = async (marker: string) =>
  (await sh(`ps -eo pid,ppid,pgid,user,args | grep -E '${marker}' | grep -v grep | grep -v ' bwrap ' | cut -c1-110`)).stdout || '(none)';

async function waitFor(get: () => string, needle: string) {
  for (let i = 0; i < 100 && !get().includes(needle); i++) await sleep(100);
}

for (const [label, wrap] of [['plain', plain], ['srt as target', sandboxed]] as const) {
  section(`run_process (elevated, real InteractiveProcessManager): stdin round trip + killProcess [${label}]`);
  let output = '';
  const manager = new InteractiveProcessManager((_p, text) => { output += text; }, () => {});
  const file = cmdFile(`rp-${label.split(' ')[0]}`, 'id -un; cat /srv/probe-shared/secret || echo denied; sleep 63001 & while read -r l; do echo "got:$l"; done');
  const started = await manager.runProcess({ sessionId: 's', workerId: 'w', command: wrap(file), requestUser: USER2, timeoutSeconds: 60, context });
  await sleep(2500);
  await manager.writeResponse(started.id, 'hello\n');
  await waitFor(() => output, 'got:hello');
  show('output', output.trim());
  show('running', await survivors('sleep 63001'));
  show('killProcess returned', manager.killProcess(started.id));
  await sleep(4000);
  show('SURVIVORS 4s after killProcess', await survivors('sleep 63001'));
  await sh(`sudo pkill -KILL -f 'sleep 63001'`);

  section(`hook command timeout (elevated, real runCallerHookCommand) [${label}]`);
  const hookFile = cmdFile(`hk-${label.split(' ')[0]}`, 'sleep 63002 & sleep 63003; true');
  const pending = runCallerHookCommand({ command: wrap(hookFile), worktreePath: WT, env: {}, requestUsername: USER2, timeoutMs: 3000, context });
  await sleep(2000);
  show('running', await survivors('sleep 6300[23]'));
  show('result', await pending);
  await sleep(4000);
  show('SURVIVORS 4s later', await survivors('sleep 6300[23]'));
  await sh(`sudo pkill -KILL -f 'sleep 6300'`);
}
process.exit(0);
```

</details>

<details>
<summary>.probe2336/q3-openai.ts</summary>

```ts
// Q3 openai-api: the real runBash from the embedded-agent package, given an ASRT-wrapped command.
// Run with cwd = packages/embedded-agent. Throwaway (Issue #2336).
import * as fs from 'node:fs';
import { SandboxManager, section, show, sleep, sh, baseConfig } from './lib.ts';
import { runBash } from '../packages/embedded-agent/src/tools/bash.ts';
import { buildBashEnv } from '../packages/embedded-agent/src/tools/env-cleaner.ts';

section('Q3 openai-api: import under the embedded-agent workspace Bun invocation');
show('cwd', process.cwd());
show('typeof SandboxManager', typeof SandboxManager);

const secret = `${process.env.HOME}/q3-secret`;
fs.writeFileSync(secret, 'Q3-SECRET\n');
await SandboxManager.initialize(baseConfig({ filesystem: { denyRead: [secret], allowWrite: ['/tmp'] } }));
const opts = { cwd: '/tmp', env: buildBashEnv(), timeoutMs: 20_000 };

show('control: runBash unsandboxed cat secret', await runBash(`cat ${secret}`, opts));
show('allow: sandboxed cat /etc/hostname', await runBash(await SandboxManager.wrapWithSandbox('cat /etc/hostname'), opts));
show('deny: sandboxed cat secret', await runBash(await SandboxManager.wrapWithSandbox(`cat ${secret}`), opts));

for (const sandboxed of [false, true]) {
  fs.rmSync('/tmp/q3-term', { force: true });
  await runBash(sandboxed ? await SandboxManager.wrapWithSandbox('touch /tmp/q3-term') : 'touch /tmp/q3-term', opts);
  show(`control: trap file writable and visible (sandboxed=${sandboxed})`, fs.existsSync('/tmp/q3-term'));
  for (const [label, inner] of [['plain', 'sleep 62001 & sleep 62002; true'], ['TERM trap', 'trap "touch /tmp/q3-term; exit 0" TERM; sleep 62003 & wait']] as const) {
    section(`Q3 runBash timeout kill (${label}) sandboxed=${sandboxed}`);
    fs.rmSync('/tmp/q3-term', { force: true });
    const command = sandboxed ? await SandboxManager.wrapWithSandbox(inner) : inner;
    const r = await runBash(command, { ...opts, timeoutMs: 2000 });
    show('result', { ok: r.ok, exitCode: r.exitCode, timedOut: r.timedOut });
    await sleep(3000);
    show('SURVIVORS', (await sh(`ps -eo pid,ppid,pgid,args | grep -E 'sleep 6200' | grep -v grep`)).stdout || '(none)');
    show('SIGTERM trap file', fs.existsSync('/tmp/q3-term') ? 'present' : 'absent');
    await sh(`pkill -KILL -f 'sleep 6200'`);
  }
}
await SandboxManager.reset();
process.exit(0);
```

</details>

<details>
<summary>.probe2336/q3-claude.ts</summary>

```ts
// Q3 claude-sdk: does the real Claude Code CLI confine its own Bash tool? Throwaway (Issue #2336).
// PROXY: the model is a local scripted stub (ANTHROPIC_BASE_URL), so nothing is billed and no
// credential is used. Real: the SDK, the bundled CLI binary, its Bash/Read tools, its sandbox.
// Run with cwd = packages/embedded-agent.
import * as fs from 'node:fs';
import { query } from '../packages/embedded-agent/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs';

type Call = { name: string; input: Record<string, unknown> };
let script: Call[] = [];
let results: string[] = [];

const sse = (events: Array<[string, unknown]>) =>
  new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method !== 'POST' || !url.pathname.endsWith('/v1/messages')) return Response.json({});
    const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };
    const blocks = body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as Array<Record<string, unknown>>;
    const done = blocks.filter((b) => b.type === 'tool_result');
    if (body.tools?.length) {
      results = done.map((b) => `${b.is_error ? '[is_error] ' : ''}${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}`);
    }
    const next = body.tools?.length ? script[done.length] : undefined;
    const message = { id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    const block = next
      ? { type: 'tool_use', id: `toolu_${done.length}_${crypto.randomUUID().slice(0, 8)}`, name: next.name, input: {} }
      : { type: 'text', text: '' };
    const delta = next ? { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } : { type: 'text_delta', text: 'done' };
    return sse([
      ['message_start', { type: 'message_start', message }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: next ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
  },
});

const HOME = process.env.HOME!;
const secret = `${HOME}/q3c-secret`;
fs.writeFileSync(secret, 'CLAUDE-SECRET-VALUE\n');
const cwd = fs.mkdtempSync('/tmp/q3c-wt-');
fs.writeFileSync(`${cwd}/ok.txt`, 'allowed-content\n');

async function run(label: string, calls: Call[], options: Record<string, unknown>, userSettings?: unknown) {
  script = calls;
  results = [];
  const configDir = fs.mkdtempSync('/tmp/q3c-config-');
  if (userSettings) fs.writeFileSync(`${configDir}/settings.json`, JSON.stringify(userSettings));
  console.log(`\n######## Q3 claude-sdk: ${label}`);
  console.log(`options: ${JSON.stringify(options)}`);
  if (userSettings) console.log(`settings.json: ${JSON.stringify(userSettings)}`);
  const stderr: string[] = [];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90_000);
  try {
    const q = query({
      prompt: 'run the scripted tools',
      options: {
        cwd,
        model: 'claude-sonnet-5',
        executable: 'bun',
        tools: ['Bash', 'Read'],
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: ['user', 'local'],
        abortController: abort,
        stderr: (d: string) => stderr.push(d),
        env: { PATH: process.env.PATH, HOME, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_API_KEY: 'sk-ant-stub-not-a-real-key', CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: '127.0.0.1,localhost' },
        ...options,
      },
    });
    for await (const m of q as AsyncIterable<{ type: string; subtype?: string; errors?: unknown; result?: unknown }>) {
      if (m.type === 'result') console.log(`result message: ${m.subtype} ${JSON.stringify(m.errors ?? m.result ?? '').slice(0, 500)}`);
    }
  } catch (error) {
    console.log(`query threw: ${(error as Error).message.slice(0, 600)}`);
  } finally {
    clearTimeout(timer);
  }
  calls.forEach((c, i) => console.log(`tool ${c.name} ${JSON.stringify(c.input)}\n  -> ${(results[i] ?? '(no tool_result)').slice(0, 600).replaceAll('\n', ' | ')}`));
  if (stderr.length) console.log(`cli stderr: ${stderr.join('').slice(0, 600)}`);
}

const bash = (command: string, extra: Record<string, unknown> = {}): Call => ({ name: 'Bash', input: { command, ...extra } });
const net = "curl -sS -o /dev/null -w '%{http_code}' --max-time 15";
const sandbox = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  filesystem: { denyRead: [secret] },
  network: { allowedDomains: ['example.com'], strictAllowlist: true },
  ...over,
});
const core: Call[] = [
  bash(`cat ${cwd}/ok.txt`),
  bash(`cat ${secret}`),
  bash(`touch ${HOME}/q3c-outside && echo wrote || echo refused`),
  bash(`${net} https://example.com; echo; ${net} https://example.org; echo`),
  { name: 'Read', input: { file_path: secret } },
];
const mode = process.argv[2] ?? 'full';

if (mode === 'full') {
  await run('CONTROL, no sandbox', core, {});
  fs.rmSync(`${HOME}/q3c-outside`, { force: true });
  await run('Options.sandbox', core, { sandbox: sandbox() });
  await run('user settings.json sandbox block (no Options.sandbox)', core, {}, { sandbox: sandbox() });
  await run('Options.sandbox, model asks dangerouslyDisableSandbox, allowUnsandboxedCommands=false', [bash(`cat ${secret}`, { dangerouslyDisableSandbox: true })], { sandbox: sandbox() });
  await run('Options.sandbox, model asks dangerouslyDisableSandbox, allowUnsandboxedCommands left at default', [bash(`cat ${secret}`, { dangerouslyDisableSandbox: true })], { sandbox: sandbox({ allowUnsandboxedCommands: undefined }) });
  await run('Options.sandbox + Read deny rule', [bash(`cat ${secret}`), { name: 'Read', input: { file_path: secret } }], { sandbox: sandbox({ filesystem: {} }), settings: { permissions: { deny: [`Read(/${secret})`] } } });
} else if (mode === 'missing') {
  const dir = '/tmp/no-bwrap-bin';
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync('/usr/bin')) {
    if (name !== 'bwrap') { try { fs.symlinkSync(`/usr/bin/${name}`, `${dir}/${name}`); } catch {} }
  }
  process.env.PATH = dir;
  await run('bwrap missing from PATH; settings.json, failIfUnavailable left unset', [bash(`cat ${secret}`)], {}, { sandbox: { enabled: true, filesystem: { denyRead: [secret] } } });
  await run('bwrap missing from PATH; Options.sandbox, failIfUnavailable left unset', [bash(`cat ${secret}`)], { sandbox: { enabled: true, filesystem: { denyRead: [secret] } } });
  await run('bwrap missing from PATH; settings.json, failIfUnavailable=true', [bash(`cat ${secret}`)], {}, { sandbox: { enabled: true, failIfUnavailable: true, filesystem: { denyRead: [secret] } } });
} else {
  await run('sandbox cannot start; settings.json, failIfUnavailable left unset', [bash(`cat ${secret}`)], {}, { sandbox: { enabled: true, filesystem: { denyRead: [secret] } } });
  await run('sandbox cannot start; Options.sandbox, failIfUnavailable left unset', [bash(`cat ${secret}`)], { sandbox: { enabled: true, filesystem: { denyRead: [secret] } } });
}
server.stop(true);
process.exit(0);
```

</details>
