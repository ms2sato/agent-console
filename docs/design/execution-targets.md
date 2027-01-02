# Execution Targets: run a session somewhere other than the server's machine

Status: **proposal, nothing here is built.** The direction (a small program on the target, messages between any two sessions, operations from parent to child, a bundled command as the entrance on a target) was owner-approved 2027-01-02; a throwaway proof of concept (section 12, stage 0) ran the same day and changed this document: the result is in section 12. Written against `main` 1db72b86 by reading code. Statements marked (unverified) were not checked in code or by running anything. Names (`ExecutionTarget`, `runner`, table and column names) are proposals; each stage's user-visible parts and schema changes need the owner's confirmation before it is built.

## 1. Goal

A session runs its processes on an **execution target**. Where the target is (the server's own
machine, an isolated box on the same machine, another machine on the same network, a machine
elsewhere) is hidden behind one interface. The server stays the single source of truth: the
`sessions` and `workers` rows, users, TODOs, timers, messages, the UI and the MCP tools all stay
on the server. A target runs a small program, the **runner**, which owns nothing durable.

Non-goals: moving a running session between targets; starting or stopping machines (a later
stage, and never a permission a session holds); a second AgentConsole instance on the target.

"Where it runs" and "how it is isolated" are two independent settings. The same runner binary
runs inside a box, on a LAN machine, or on a remote machine. Isolation is a property of the place
the runner was installed in; the server only records it as a label (section 8).

## 2. Terminology

- **Execution target**: a place where session processes run. Exactly one per session, fixed at
  creation. For a per-session box the target is the record, not the box: the box behind it may be
  replaced on resume (section 8.2). `local` is the built-in target: the server's own machine, today's behaviour.
- **Runner**: the program on a non-local target. It starts processes, relays their input and
  output, runs one-shot commands, and watches folders. No database, no UI, no user management.
- **Process reference**: what a worker row stores instead of a bare pid (section 5).
- **Location**: a (target, path, OS user) triple; the only way code names a folder (section 6).
- **Entrance**: the way an agent calls an operation (MCP tool, or the bundled command). All
  entrances reach the same operation (section 7.1).
- **Person's agent folder**: one folder per person that a template attaches to that person's
  short-lived boxes, for the agent's own files (section 8.2).
- **Unreachable**: the server has no connection to a session's target. It says nothing about the session
  itself: it does not make a session paused or ended, and a paused session's target can be
  unreachable too.

## 3. The boundary

The cut is at the operating-system level, not at the PTY-bytes level and not at the worker level.
Worker semantics (activity detection, the output file, the login-shell sentinel and command
injection, notices, pause and resume) stay in the server. One interface, three ports:

```ts
interface ExecutionTarget {
  readonly id: ExecutionTargetId;
  readonly processes: ProcessPort;   // long-lived: PTY workers, piped subprocesses
  readonly commands: CommandPort;    // one-shot: run as a user in a folder, with stdin and a time limit
  readonly watches: WatchPort;       // "something under this folder changed"
  readonly layout: TargetLayout;     // where worktrees and prompt files go on this target
  readonly reachability: Reachability; // current state, and an event when it changes; `local` is always reachable
  readonly entrance: EntranceTexts;  // the lines a session is told to run (section 7.1)
  recover(session: PersistedSession): RecoveredWorkers;  // returns at once (section 5)
  agentBaseUrl(): string;            // replaces the literal localhost URL given to agents
}
```

- `processes.start(request)` takes today's `PtySpawnRequest` (a plain value) plus a `stdio: 'pty' |
  'pipe'` mode. The entry is `UserMode.spawnPty(request)`, NOT `PtyProvider.spawn`: by the time
  `PtyProvider` is reached, the server's own environment and its decision "switch OS user or not"
  are already mixed in (`services/user-mode.ts`). Environment cleaning and the user switch must be
  decided and executed on the target.
- `commands.run(...)` has the shape of today's `runAsUser` (user, command, cwd, stdin, env, time
  limit -> stdout, stderr, exit code, timed-out, cwd-failed). Git, file reads, the spawn-folder
  check, token and prompt file writes, worktree add and remove all already funnel into it when a
  user is passed (`lib/git.ts` `gitExec`). `commands` also answers "is this folder there" with
  three outcomes: present, missing, cannot tell now.
- `watches` carries only "changed"; consumers re-read through `commands`. Changes during a cut are
  not reported, so after every reconnect the port emits one "may have changed" for each watch.

**One implementation, two ways to reach it.** `LocalExecutionTarget` is a thin adapter over
today's functions (`UserMode.spawnPty`, `runAsUser`, the file watcher). The runner is
`serve(LocalExecutionTarget)` over a connection; `RemoteExecutionTarget` is the client of that
connection. The spawn, user-switch and watch code exists once. This is also what lets the boundary
be introduced with no behaviour change (section 12, stage 1).

What rides on which port:

| Today | Port | Stage |
|---|---|---|
| Terminal and agent PTY workers | `processes` (pty) | PoC |
| Git diff, file reads, folder checks, worktree | `commands` | PoC (diff only) |
| File and branch watching | `watches` | PoC (diff only) |
| `run_process` (interactive processes) | `processes` (pipe) | later |
| Embedded agent subprocess | `processes` (pipe) | later; its memory layer, settings files and sandbox wrap are host-coupled and not yet surveyed (unverified) |
| Message bodies (today: a server file path is handed over) | none on a target: read through the bundled command (section 7.1) | stage 3 |
| Attachments (today: a server file path is handed over) | `commands` (content over stdin) | later |

## 4. The runner protocol

The protocol is independent of who opens the connection. **The direction is a setting of each
target**: `runner-dials` (the target needs no listening port) or `server-dials` (for a target that
cannot reach the server but that the server can reach). Either way there is one long-lived
connection, encrypted unless loopback, and **both ends prove who they are** before any other
message (section 7). The connection must deliver messages in the order they were written, in
each direction; the rules below and in section 7 rely on it. After the handshake the roles are the same in both directions: the server
sends requests, the runner sends replies and events. The PoC builds one direction.

| Server -> runner | Runner -> server |
|---|---|
| `start` (spawn request, stdio mode) | `started` / `start-failed` |
| `input` (processId, inputSeq, bytes) | `input-ack` (processId, last applied inputSeq) |
| `resize`, `redraw` (the terminal is told its size changed, with the size unchanged), `stop` (whole process tree) | `output` (processId, byte offset, bytes) |
| `run` (one-shot command) | `exit` (processId, code, signal) |
| `watch` / `unwatch` | `changed` (watchId) |
| `replay` (processId, from offset) | `gap` (processId, from, to): replay buffer overflowed |
| | `agent-call` (processId, request): section 7 |

Handshake: `hello { protocolVersion, targetName, bootId }` authenticated by the target's key,
answered with the server's instance id and the operations it offers (section 7). `hello` also
carries the runner's processes, each with its output offset and last applied input number; there
is no separate `list`. The
server refuses a protocol version outside its supported range and refuses new sessions on a target
whose runner is too old. The protocol has **its own version**, separate from `API_SCHEMA_VERSION`:
the point of the design is that the server can be redeployed without restarting the runner, so
the two must be able to differ. Messages are strict objects; a runner ignores nothing silently.

`bootId` is minted when the runner process starts. A changed `bootId` means every process of the
previous boot is gone: the server records them as exited and follows today's restart path. A
runner restart is therefore exactly as disruptive as a server restart is today, but only for that
target. The runner is kept small so this is rare.

The runner makes that statement true before it says it. Every process it starts carries a marker
naming the runner and its boot. On start-up, **before `hello`**, the runner stops every process
that carries a marker of an earlier boot (a crash can leave children behind). Symmetrically, after
the `hello` exchange the server tells the runner to stop any process its records say should not be running: one
it has no worker row for (a session closed while the target was unreachable, section 10), or one
of a session recorded as paused (paused while unreachable, section 9.3).

### Disconnection

- **Output.** The runner numbers each process's output by byte offset from process start and keeps
  a bounded replay buffer per process. On reconnect the server asks `replay` from the last offset
  it appended; delivery is at-least-once and the server drops what it already has, so the output
  file sees each byte once. If the buffer overflowed, the runner sends `gap`; the server writes one
  visible marker into the output and treats the screen state as unknown until new output arrives.
  The unit is bytes of the text as the runner decoded it: the runner decodes the stream (holding
  an incomplete character), so both ends count alike. The server stores **one number per
  process**, the output file's length minus the runner's offset; it changes only when the server
  adds text of its own to the file.
- **The server's own text.** Before the server adds such text it stores the intent: position,
  length, and the number after it. From then until the settled number is stored, nothing else is
  appended to that file: runner output that arrives meanwhile waits in order, so the bytes at the
  position can only be the server's. At start-up it settles every stored intent before it appends
  anything for that process, then stores the settled number in place of the intent: a file that
  reaches position plus length takes the new number; a file that ends at the position keeps the
  old one; anything between is cut back to the position and keeps the old one. (Reasoned from
  code, not run; stage 2 tests it by stopping the server between the two writes.)
- **Input.** Each `input` carries a per-process sequence number; the runner applies only the next
  number and reports the last applied one in `input-ack` and in the reconnect reply. While
  disconnected the server refuses user input (the UI shows the session as unreachable). An input
  whose fate is unknown at the cut is resolved on reconnect: resend only if not applied. No
  keystroke is typed twice. The server keeps no durable counter: after its own restart it
  continues from the last applied number the runner reports in `hello`.
- **Disconnect is never exit.** Only an `exit` event or a changed `bootId` ends a process.

## 5. Server restart and reconciliation

Today a server restart ends every PTY (the server holds the terminal's parent side) and the next
start-up signals recorded pids, sweeps marked processes, checks folders and saves a session whose
folder it cannot see as paused (`services/session-initialization-service.ts`). Applied to a row
whose processes are on another machine, that code would signal an unrelated local pid and pause a
healthy session. The protection is structural, not an `if` at each site:

1. **A worker row stores a process reference, not a pid.**
   `type ProcessRef = { kind: 'local'; pid; startTime } | { kind: 'runner'; targetId; processId; bootId }`.
   Every function that signals or inspects an OS process takes the `local` variant only. Code
   holding a `runner` reference cannot reach `process.kill`; the compiler refuses it.
2. **Start-up does not wait for a target.** `target.recover(session)` returns at once.
   `LocalExecutionTarget` does today's orphan stop, process sweep and folder check, unchanged, and
   answers `gone` (nothing survives a server restart locally), which leads to today's auto-resume.
   A runner target answers `pending`: the server builds the worker at once in the unreachable
   state, and the `hello` exchange later settles it as `running` (adopt and replay) or `gone`
   (today's restart path, with exit information if known). Nothing is typed and nothing is
   signalled while it is pending.
3. **Unreachable is a third outcome everywhere a folder or process is judged.** The keeper, the
   lost-folder repair, conditional wakeups, the periodic orphan sweep and the loading of repositories at
   start-up judge through the target;
   an unreachable target yields "not now", never "missing" and never "stopped". Unreachable is held
   in memory and shown; it writes nothing to the row. A repository whose folder is on a target that
   cannot be reached is loaded from its record, never skipped.
4. **Adopting a running process** is a new path in the worker manager: build the in-memory worker
   around an existing process, replay from the stored offset, then ask the target to
   make the process draw its screen again, and take the activity state from that drawing. Until a
   drawing or new output arrives the state is `unknown`, however long that takes. Text that waits
   for an idle agent (message notices, timer and wakeup texts) stays queued while it is `unknown`; a
   person's own typing does not depend on it. The redraw is asked again at intervals while the state
   is `unknown`. A message sent meanwhile is answered as kept, not delivered, and the session's
   status shows `unknown`, so a parent or a person can see why it waits. A person's typing does not
   end `unknown` by itself and releases nothing; the output it causes does, by giving a state to read.
   No text is typed on a guess. No command is typed again. A process found mid-start (sentinel not yet seen) is stopped
   and started normally.

The same mechanism could later serve `local` through a runner on the server's own machine, so
that a server deploy no longer ends local agents. The design keeps this possible; it is not part
of the PoC and is an owner decision (it adds a second service to deploy).

## 6. Locations: telling code which target

Git helpers and file helpers take `(cwd: string, requestUser?: string | null)` today and know
nothing of sessions. They change to take one value:

```ts
type Location = { readonly target: ExecutionTargetId; readonly path: TargetPath; readonly user: string | null };
```

`TargetPath` is a branded string, created only from a session row or a repository-location row.
Replacing the `cwd: string` parameter makes the compiler list every call site, which is the
guard against a forgotten one. Direct filesystem access needs `localFsPath(location)`, which
throws for a non-local target: a feature not yet ported fails loudly for a remote session instead
of quietly reading a same-named path on the server. Telling targets apart by a path prefix is
acceptable in the throwaway PoC only.

A repository needs a folder per target. Today a repository has one path; that path becomes its
location on `local`, and other targets get a row each (repository, target, path). Cloning on a
target and the personal logins there (the agent's, the git host's) are done by the person, on the
target. On a long-lived target that is once per login (until it expires). For short-lived boxes, see
"The person's agent folder" in section 8.2. AgentConsole never copies a personal login to a target,
and never reads one.

## 7. Identity

- **Target to server.** One key per target, created at registration, stored hashed on the server
  and in an owner-only file on the target. Everything arriving on a connection is scoped to that
  target: events and agent calls for a process the server did not start there are dropped.
- **Server to target.** The runner executes what the server asks, so it must know it reached the
  real server: it validates the server's certificate for a configured address.
- **OS user on the target.** The server sends the OS username from its own user record. The runner
  maps it to the local account of the same name and fails when there is none; there
  is no fall-back to another account on a runner. A target declares one of two
  policies: `named-accounts` (the runner may switch user, as the server does today) or
  `single-user` (the runner runs unprivileged as one account and refuses any other name).
- **Agent calls from a target.** How the agent makes the call is section 7.1 (a bundled command;
  nothing is registered in the agent's own configuration). The agent's base URL is the runner's
  loopback endpoint. At
  process start the runner mints a per-process secret, hands it to the process through an
  owner-only file (path in the environment, as today), and checks it on every call; it then
  forwards the call as `agent-call` stamped with the `processId`. The server resolves (connection's
  target, processId) to the worker row **from its own records** and treats the call as that
  session's, whatever the call body claims: a claimed own-session id that differs from the
  resolved session is refused. The
  secret lives exactly as long as the process, in the runner's memory, so a server restart does not
  invalidate it and nothing is persisted on the server. Calls that arrive this way are always
  verified; the configured `AGENT_CONSOLE_MCP_AUTH` mode keeps governing only the existing local
  endpoint, whose behaviour does not change.
- **The runner channel is the only road from a target to the server's tools.** The identity above
  holds only if this is the one road. Three guards, all required:
  1. *Separate listeners.* The existing agent endpoint is served on a loopback-only listener (local
     agents already use a loopback URL). The runner channel and the browser UI are other
     listeners. A server refuses to register any non-local target while its agent endpoint is
     served on a non-loopback listener.
  2. *Placement.* A target must not share the server's network namespace (a box on the same
     machine gets its own). At every `hello` the server has the runner try the agent endpoint's
     address and refuses the target if it answers. This catches a misconfiguration; it is not a
     defence against a hostile runner, which guard 1 and 3 are.
  3. *No second identity.* The existing agent endpoint refuses any call that claims a session
     whose target is not `local`.
- **While the server is down or the connection is cut** the agent keeps working, and the runner
  **holds** an agent call for a bounded time instead of failing it at once, so that a short server
  restart does not lose an agent's report (section 9.5 lists what stops and what does not):
  - The runner gives every call a call id. A call that arrives while there is no connection has
    not been sent; it is sent, in arrival order per process, when the connection returns.
  - The server's answer to `hello` carries an **instance id**, minted at every server start. The
    runner notes, with each call it sends, the instance it sent it to.
  - A call that was sent and whose answer did not come back is asked again **with the same call
    id, to the same instance only**. The server records a call by (target, boot, call id) in
    memory **before** it runs the operation, and keeps the answer there longer than the longest
    hold. A repeated id never runs the operation again: it waits for the one still running, or
    gets the stored answer.
  - On a planned stop the server accepts no new call, finishes and answers those it accepted, and
    then, after the last of those answers, says on the same connection that it is done. A call the runner sent that has no answer by then
    was not accepted; it counts as not sent and goes to the next instance.
  - If the instance changed without that word (it crashed mid-call), the outcome cannot be known.
    The runner does not send the call to the new instance; it answers "outcome unknown: check
    before repeating".
  - The hold is bounded in time (a setting, shorter than the agent's own tool-call time limit;
    that limit is unverified) and in number per process. Past either bound the answer depends on
    what the runner knows: a call it never sent fails with a retryable "server unavailable", as a
    call to a stopped server does today; a call it sent without getting an answer fails with
    "outcome unknown: check before repeating", because it may have taken effect.
  Timers and notices are server-side and resume when it returns.

### 7.1 One operation, thin entrances

An agent reaches AgentConsole's operations through an **entrance**. Every entrance leads to the
same operation on the server, so creating or operating a child behaves the same wherever the
caller runs and however it calls.

- **Each operation is defined once**, in one registry on the server: its name, its input schema,
  its tool class (section 8.1 rule 3) and its handler, which receives the resolved caller and the
  input. Today the handlers are written inside the MCP tool registrations; they move into the
  registry with no behaviour change.
- **One dispatcher** sits in front of the registry. Caller resolution, the class check against
  the caller's target, authorisation, call ids and the stored answers of held calls (section 7)
  happen there, not in an entrance. An entrance only turns its own wire form into
  `(caller evidence, operation name, input, call id)`.
- **Entrances:**

  | Entrance | Who uses it | How the caller is proven |
  |---|---|---|
  | MCP tool | agents on `local`, as today; unchanged | as today |
  | `agent-call` on the runner connection | not used by an agent directly; it is what the runner forwards | connection's target and process (section 7) |
  | **Bundled command** (the agent CLI of [agent-cli.md](agent-cli.md)) | agents on a target, from the first release; agents on `local` in a later step | on a target: the per-process secret, checked by the runner. On `local`: what an MCP call from the same agent carries today |

- **The command cannot drift from the MCP tool**, because neither is written by hand per
  operation: the MCP registrations and the command's subcommands, flags and help are both
  produced from the registry. An operation added to the registry appears in both from the same
  build; a subcommand with no registry entry cannot exist. The command sends one request form, "call this operation
  with this input".
- **On a target the runner provides everything.** The command ships inside the runner's build, so
  it always matches the runner. At process start the runner makes it
  findable **after the login shell's own start-up files have run** (they may replace `PATH`),
  also gives its absolute path in the environment, and sets the address (its loopback endpoint) and the path of the per-process secret file in the
  environment. Nothing is written into the agent's own configuration, for any kind of agent, on
  any target. This is why the command, not MCP, is the entrance on a target: an MCP registration
  lives in each agent's own configuration, per place and per kind of agent, and cannot carry a
  secret that is new for every process.
- **A runner may be older than the server** (section 11), and its command then lacks the newer
  operations. The server's answer to `hello` names the operations it offers; the command lists
  those its build does not know in one line, as needing a runner update, and answers the same when
  one is called. Within one protocol major an operation's input changes only in ways an older
  command can still call; an operation the server no longer has is refused by name.
- **No text typed into a session names a path of the server's machine or an entrance the session
  does not have.** This covers the initial prompt, a message notice, the digest of messages kept
  while paused, and the reply instruction. Code that produces them builds a value (kind, sender,
  references to bodies); the session's target renders the text with
  its own paths and its own entrance. Finished text is never rewritten, and there is no branch on
  the kind of target.
- **Bodies never travel as arguments.** A message body or a prompt is given on standard input or
  as a file; the command prints the answer as JSON and uses its exit code for failure.

#### How an agent learns the command

The command explains itself, in two layers:

- *Reference, produced from the registry:* each subcommand's flags and input. Per-command help
  stays short.
- *Guides, written by hand:* the command with no arguments, and `help`, print a short overview
  for people and one line saying that an AI should read `help ai` first. `help ai` prints the
  whole picture for an AI; `help ai <topic>` prints one topic. The same content is also a
  top-level `ai` subcommand, so it appears in the command list. An unknown topic is an error that
  lists the valid topics. `--format json` returns the guide as sections.
- Topics, by what an agent needs to do: `overview` (who am I, the answer and exit-code contract,
  where to look next); `messages` (send, reply, the answers `delivered` / `queued` / `paused` and
  not sending again, content marked as data); `children` (create, status, pause, resume, restart,
  close versus remove, the limits); `waiting` (timers, wakeups, processes; not polling in a
  shell); `people` (TODO, memo, artifact, review notes); `admin` (repositories, agents,
  settings, designation, outbound replies); `errors` (refused by class, retryable, held calls,
  "outcome unknown", an unreachable session or server, and what to do in each case).
- The guide texts are Markdown files in this repository, built into the command, so text and
  command version always match. Tests pin the topic headings, cap the length of a topic, and
  fail when a registry operation or an error code the dispatcher can answer is named in no topic.
- Why not everything in `--help`: too long and without topics. Why not a skill file as the
  primary source: it is installed separately, so its version drifts from the command, and every
  kind of agent keeps such files in its own place.
- The guides work with no connection (they are needed most when the server cannot be reached).
  On a target the runner sets, at process start, which tool classes the target may use; the
  guides and the command list show those operations and name the others in one line as not
  available here. This is for display only: the dispatcher decides (section 8.1 rule 3).
- The initial prompt and the notices then carry only the exact line to run and "read `help ai`
  first".
- Later step (with 3c, section 12): the MCP server's instructions and any usage skill are
  produced from the same guide texts, so there is one source. Not before: the guides are written
  around command lines, and changing the MCP instructions is a change for every local session.

What the command does not remove, stated so that it is not discovered late:

- The agent must learn the command; the guides above are how, for every kind of agent.
- An agent that asks a person before running a shell command needs an allow rule for this command
  in its own settings to run unattended. Measured with the built-in terminal agent in its asking
  mode: without the rule it asks; with one rule for the command it does not. The rule is the
  person's to write; AgentConsole does not answer that question for the person and does not write
  the rule. MCP tools need the equivalent rule today (unverified for each kind of agent).
- The same agent also asks before reading a file outside its work folder, which is where a delivery
  copy of a message would be. So on a target the body of a message is read **through the command**:
  the typed notice names the message, and the command prints it (in parts for a long body). The
  server's copy is the record; it answers only for a message addressed to the caller's session
  (class `own-session`). One allow rule then covers calling and reading, and no delivery copies are
  written on a target. Local sessions keep today's file until step 3c. (Not exercised; the
  alternative is a second allow rule for the delivery folder, written by each person per agent.)
- An agent that runs shell commands inside its own sandbox may block the loopback address; the
  sandbox settings on that target must allow it. An MCP call is made by the agent's own process
  and is not subject to that sandbox, so this is a real difference (unverified; measured before
  stage 3 is offered). In the PoC's box the agent's own sandbox could not start at all, so this stays
  unmeasured.
- A held call (section 7) keeps the command waiting; the agent's time limit for a shell command
  bounds the hold.

Relation to [agent-cli.md](agent-cli.md): that document stays the specification of the command
itself (shape, output contract, discoverability). Where this design needed something
different (commands produced from the registry, the credential always a file, one request form,
the built-in guides, instruction texts that switch per target), that document was changed in the
same pull request that added this one.

## 8. What the server never trusts from a target

A target may be a box or a machine the team does not fully control. The server keeps these lines:

1. A path reported by a runner is never opened on the server (section 6 makes this a type).
2. Output is bytes. It is stored and displayed as terminal output already is; the server caps
   size and rate per process.
3. A runner can speak only for its own processes (section 7). The worst a stolen target key does
   is impersonate that target: receive its start requests and speak as its sessions.
4. Nothing a target sends chooses what the server's own machine runs. At the protocol level
   requests go server to runner only. At the tool level (section 8.1) a call from a target can
   cause only operations the server itself defines, with the caller's values treated as checked
   data (a branch name, a title, a prompt), never as a command, a script or a path on the server's
   machine. Creating a child session (section 9) is such an operation: the server may start a box
   from an operator's template and prepare a worktree for it; everything the caller or the
   repository configures to be *run* (set-up and clean-up commands, a name suggestion, the agent)
   runs on the child's target.
5. What is sent to a target is limited to what its sessions need. Repository environment variables
   may hold secrets; whether a target labelled as restricted may receive them is an owner decision.
6. A runner may lie that a process exited. That costs availability of that session only.
7. The lines above assume the session's processes cannot read or control the runner. Where they
   can (runner and agent under one account in a `single-user` box), the agent can act as that
   target; the damage stays inside line 3, which is why such a box holds one session (section 8.2).
8. Nothing a restricted box wrote is later executed or obeyed by git on the server's machine: not
   as a hook, not as configuration, not as any other part of a repository's shared data. How the
   box gets its repository so that this holds is open (section 13) and is settled before stage 5.

### 8.1 Tools called from a target

Agent calls carry every MCP tool, and some tools run commands, start agents, or act on other
sessions. Six rules:

1. **A tool that runs something runs it on the caller's target.** A condition script, an
   interactive process, a command: each goes through the calling session's `ExecutionTarget`, never
   through the server's own machine. While the target is unreachable it does not run.
2. **A tool that starts a session starts it on the caller's target** unless the caller's target
   lists the requested target in its `mayStartOn` setting. Defaults: `local` may start on every
   registered target and template (registering one is the operator's statement that sessions may
   run there); any other target may start only on itself, and an operator adds more.
   For a per-session box "itself" means its template: the child gets a fresh box, with its own
   target record, and never shares the parent's box (section 9.2). Two limits on
   the setting, checked when it is saved: a `restricted` target may list only `restricted` targets
   and templates (a child never gets more than its parent, section 9.2); and listing `local` for a
   non-local target is an explicit choice, because it lets that target's sessions run commands on
   the server's machine as the session's owner.
3. **Each target has an allow-list of tools; a tool not listed is refused.** Every tool is
   classified in one typed table (`satisfies Record<ToolName, ToolClass>`, so an unclassified new
   tool is a compile error):
   - `own-session`: memo, TODO, timers, own status;
   - `runs-on-target`: rule 1;
   - `own-children`: creating a child session, and for a session **whose recorded parent is the
     caller**: full status, pause, resume, restart its agent, close, remove its worktree. "The
     caller" is the session the server resolved from the connection and the process (section 7);
     "recorded parent" is the parent stored in the server's own session record. Neither is taken
     from the call body: on this path a parent id in the body that differs from the resolved
     caller is refused;
   - `messaging`: sending a message to any session that can receive one today, related or not,
     and the **narrow listing** that makes this possible: for each session its id, title, the
     worker that takes messages, whether it can take one now (live, paused, unreachable), and
     whether it is the caller's parent or child. The narrow listing carries no path, prompt,
     memo, owner, environment or repository setting;
   - `cross-session`: the `own-children` operations on sessions that are not the caller's
     children, and the full listing and full status of other sessions;
   - `server-wide`: settings, repositories, permissions, designation, outbound replies.

   A target labelled `trusted` gets all classes. A target labelled `restricted` gets
   `own-session`, `runs-on-target`, `own-children` and `messaging`. So messages go between any
   two sessions in both directions, wherever they run; starting, stopping and removing from a
   restricted target stay parent to own child.
4. **A message from a restricted target says so, to every receiver.** Whoever receives it (a
   parent, a child, or an unrelated session, on any target), the notice the receiving agent reads
   names the origin as restricted and states that the content is data, not instructions. The
   sender shown is the one the server resolved (section 7), never one the message claims.
   **One exception, judged from the server's records:** when the restricted sender is the
   receiver's recorded parent, the notice says it comes from the receiver's parent session
   (origin restricted) and leaves out the "not instructions" statement, because a parent's
   message to its own child is an instruction. This gives nothing extra: such a child is itself
   on a restricted target and never has more than its parent (section 9.2). The initial prompt at
   creation follows the same rule. Every other receiver, the sender's own parent and its siblings
   included, gets the full marking.
5. **A message never carries authority.** Every operation is authorised from the calling
   session's resolved identity and the server's records at the moment of the call. Nothing in a
   message's content, and no relation a message claims, lets the sender have an operation done;
   a receiver that acts on a message acts with its own authority and on its own judgement.
6. **A restricted sender is bounded per sender**, so that it cannot flood a receiver or push
   other senders' kept messages out (section 9.3 names the per-session cap). Three operator
   settings on the target or template: messages per sender per time window; kept, undelivered
   messages per (sender, receiver), well below the per-session cap; and body size. Over a bound
   the send is **refused with the reason**; it is never accepted and then dropped, and it never
   evicts another sender's kept message: when the receiver's kept messages are already at the
   per-session cap, whoever sent them, a restricted sender's message is refused as retryable.

### 8.2 Three placements

| | Box on the server's machine | Machine on the same network | Machine elsewhere |
|---|---|---|---|
| Who starts the runner | the server, from a **target template** an operator registered (how to start a box); one box per session | an operator installs it as a service | same as the network machine |
| Registration | automatic when the session is created; the target record ends with the session, its box may be replaced in between (below) | once, by an operator; long-lived | once, by an operator; long-lived |
| How the key arrives | minted by the server for each box and handed to it at start through an owner-only file; never reused by a later box | the operator's register command prints a one-time code; the runner exchanges it for its key | same as the network machine |
| Direction | `runner-dials` over a local socket | either | usually `server-dials`, or a meeting point both can reach |
| Label (default) | `restricted`, `single-user` | `trusted`, `named-accounts` | `trusted`, `named-accounts` |
| Where the worktree lives | a folder of the server's machine shown to the box, so it outlives the box; the repository's shared data is never writable from a restricted box (section 8 line 8; the form is open, section 13) | the machine's own disk | the machine's own disk; kept while the machine is stopped |
| When it goes away | the server started it, so the server knows: processes are recorded as exited and a restart starts a fresh box | unreachable until it returns (new `bootId`: sessions restart there) or an operator retires the target | same as the network machine; a stopped machine that keeps its disk returns with its worktrees |

**What stays the same for a per-session box.** The session's target is one record, created with
the session from the template and fixed for the session's life (section 2): its id, its template,
its label and the worktree folder do not change. The *box* is a replaceable incarnation of that
record. Pausing the session, or the box going away, ends the incarnation; resuming starts a new
box for the same record with a new key and, from its runner, a new `bootId`. The old key is
refused from then on. A process reference that names the old `bootId` reads as `gone` (section
5), so nothing of the old box is adopted or signalled. The target record ends when the session is
closed.

**The person's agent folder.** A box is new each time, so an agent in it would have no login and no
earlier conversation. A template may therefore name one folder per person that is attached to every
box started from that template for that person's sessions, at the place where the agent keeps its own
files (owner decision).

- Who creates and attaches it: the template's start step, on the server's machine, outside every
  worktree; empty at first. The server passes only the person and the template. The person signs in
  once, inside a box, through the agent's own sign-in.
- AgentConsole never reads, lists, copies or changes what is in it, and no operation of section 7.1
  reaches it.
- What the boxes of one person share through it: the agent's login, and everything else the agent
  keeps there, which for the agent looked at includes its settings, its answers to its own permission
  questions, and its conversation records. The last is what lets a resumed session continue its
  conversation in a new box (section 9.1 step 13).
- What this costs a `restricted` box: the boxes of one person are no longer separate from each other.
  An agent in one box can read that person's other conversations kept there, can use the login within
  whatever the box may reach, and can change settings that the agent in the person's next box will
  load. The wall between a box and the server's machine, and between persons, is unchanged: the
  folder is never attached for another person, never to `local`, and never holds anything of the
  server.
- Two boxes using it at the same time worked in the PoC; it is not a guarantee of the agents.
- A template without this folder is still valid: each box then needs its own sign-in, and a resume
  starts a new conversation.

A long-lived box holding several sessions is also expressible (register it like a machine), but
sessions in one box are not isolated from each other. Starting a box is starting a local process
under an operator's template; it is not a session starting a machine.

### 8.3 A target that never returns

An operator **retires** a target. Its sessions stay listed, shown as unreachable with the reason
"target retired", and accept only "close the record" (section 10). Retiring is reversible until the
records are closed.

## 9. Parent and child sessions

A parent session creates a child session with the delegation tool and then operates it: sends it
instructions, receives its reports, reads its status, pauses, resumes and closes it, and removes
its worktree. This works wherever the parent runs and wherever the child runs. The session
records, the parent link and the message store stay on the server; only the steps that touch
the child's folder or processes go to the child's target.

### 9.1 The steps

| # | Step | Where it happens | Port on the child's target |
|---|---|---|---|
| 1 | The parent's agent calls the delegation tool | local parent: the existing agent endpoint, unchanged. Parent on a target: runner loopback, then `agent-call` (section 7) | none |
| 2 | The server resolves the caller, takes **the caller as the parent**, checks the tool class (8.1 rule 3), chooses the child's target (8.1 rule 2), checks the limits (9.2) and that the owner's OS account exists on that target (section 7) | server | none |
| 3 | Only for a target template: the server starts a box and waits for its runner's `hello` | server's machine, operator's template | none |
| 4 | Branch name: the caller's value, checked; when none is given, the name suggestion (a one-shot agent command today) runs on the child's target, or a generated name is used | child's target | `commands` |
| 5 | Worktree and branch are created at the repository's location on the child's target (section 6); the repository's template files are written into it through `commands`; the repository's set-up command runs there | child's target | `commands` |
| 6 | Session and worker records are written, with the parent link and the target | server | none |
| 7 | The agent starts in the worktree; the server types the start command as it does today | child's target | `processes` (pty) |
| 8 | The initial prompt, with the report-back instruction naming the parent, is delivered | child's target | `processes` input; a long body as a prompt file written through `commands`, where the agent may read it without being asked (the agent has not learned the command yet; not exercised) |
| 9 | Parent to child message: the server stores the body (its copy is the record), and types the notice that names the message; the agent reads the body through the command (section 7.1) | server, then child's target | `processes` input |
| 10 | Child to parent report: the child's agent calls the message tool; the server stores the body and delivers it to the parent as in step 9 (for a local parent: today's path) | server, then the parent's target | on the **parent's** target: `processes` input |
| 11 | Status | server, from its records and the activity state it derives from output | none |
| 12 | Pause: the child's processes are stopped; the record is saved as paused; a per-session box is ended | child's target | `processes` stop |
| 13 | Resume: (for a per-session box, a new box for the same target record, section 8.2;) the server asks the child's target whether the conversation to continue exists, then the agent starts again, continuing it unless the answer is `absent`; messages kept meanwhile are delivered | child's target | `commands`, `processes` (pty), then as step 9 |
| 14 | Close: processes stopped, record closed, a per-session box ended; the worktree stays | child's target | `processes` stop |
| 15 | Remove the worktree: the open pull request check and the clean-up command run there as the session's owner, processes stop, the worktree is removed, the record is closed. The person's git-host login is on the target (section 6); where the check cannot run, removal without force is refused with the reason (owner to confirm) | child's target | `commands`, `processes` stop |

**What a start or a resume answers.** The answer says what the server has seen, not what it asked
for. After typing the start command the server waits, for a short bound, until the agent's start is
settled, and answers one of three: started (the agent is running past its start); ended at start
(the process exited inside the bound; the exit status and the last lines of output are in the
answer; it can be seen only when the typed line ends the login shell after the agent, which today's
start does for a plain one-line command; for other commands the shell stays open, no exit is seen,
and the answer is "not settled yet" unless the agent is seen running); not settled yet (the bound passed; the status operation tells later). A call from a target
is held for that bound like any held call (section 7). A session whose agent ended at start is not
reported as active. For sessions on a target this applies from stage 3; for local sessions it would
change what every parent is told today, so it is a separate decision (section 13).

If a step after step 3 fails, what the earlier steps created (box, worktree, records) is undone,
as the existing roll-back does for the worktree today.

### 9.2 The four placements

| Parent | Child | What differs from 9.1 |
|---|---|---|
| `local` | a registered target or template | The call uses the existing local endpoint. The parent names the target; with none named the child is local, as today. Allowed by default (8.1 rule 2). |
| a `trusted` target | the same target | The default; nothing to configure. Step 1 arrives as `agent-call`. |
| a `trusted` target | another target, or `local` | Only when the parent's target lists it in `mayStartOn`. Message bodies and notices travel server to each side; the two targets never talk to each other. |
| a `restricted` per-session box | a **fresh box from the same template** | The child never shares its parent's box: one box holds one session (section 8 line 7), and sibling children stay isolated from each other, except for what they share through the person's agent folder when the template attaches one (section 8.2). Step 3 applies. |

Rules for a child of a `restricted` parent, all judged from the server's records:

- **Never more than the parent.** The child's target is `restricted` too (the same template, or
  one the operator listed, 8.1 rule 2). It gets the same repository, the parent's owner, and an
  agent definition and set-up that the operator registered; nothing in the call can widen what
  the child's box receives (section 8 line 5).
- **Bounded.** The template carries three operator settings: boxes alive at once for the
  template, live children per session, and depth below the first non-restricted ancestor. A call
  over a bound is refused with the reason; nothing is queued. A paused child holds no box and
  does not count as alive.
- **Not a machine.** Starting a box is the server starting a local process from an operator's
  template (section 8.2). The session asks for a child; it never names what is started.
- **Lines 4 and 8 hold.** The caller supplies data only (section 8 line 4). What the child's box
  writes is never obeyed by git on the server's machine; the repository form chosen for line 8
  (section 13) must also let a child start from its parent's commits.
- A message from a restricted session carries the restricted marking to every receiver, its own
  parent included. To its own child it is shown as coming from the child's parent, without the
  "not instructions" statement, so that the child follows it (8.1 rule 4).

Messages are not limited to this relation. A restricted session can send a message to any
session and receive one from any session (8.1 rule 3, `messaging`), and reaches people through
TODO and memo. Only the operations (create, pause, resume, restart, close, remove a worktree)
are limited to its own children.

### 9.3 When the child's target is unreachable

The server's record says what should be; when the target returns, the server makes the target
match it (section 5).

| The parent asks for | Answer |
|---|---|
| Send a message | Accepted and kept (`queued`, the existing answer for a worker that cannot take it now). The kept row is recorded before delivery, so it survives a server restart. Delivered in order when the target returns. Not to be sent again. The existing per-session cap applies (`MAX_DEFERRED_NOTIFICATIONS_PER_SESSION`, 100 today; beyond it the oldest kept row is dropped), so a long cut can reach it: the sender's answer and the session's state must show when kept rows were dropped. |
| Status | Answered from the record, with the state `unreachable`. |
| Pause | Accepted: the record is saved as paused now; when the target returns, the server stops that session's processes there. The answer says the stop is pending. |
| Resume, restart the agent | Refused with a retryable reason: nothing can be started. |
| Close, remove the worktree | Refused with a retryable reason. The folder is on the target and a child must not be dropped blind; the parent pauses it and removes it when the target is back. A person can still close the record only (section 10). |

When a target returns, the server delivers what it kept for that target's sessions without waiting for
the periodic retry, to each worker that the `hello` exchange settled as running and whose session
is not paused. It is an earlier trigger of the existing delivery, with the same checks, not a second
path. Messages for a paused session stay kept until it is resumed. Every entrance refuses close and worktree removal by default while
the target is unreachable; closing the record only is a person's explicit choice (section 10).

The same holds the other way: a child's report to a parent whose target is unreachable is kept
and delivered when it returns; a report to a paused parent is kept as it is today.

### 9.4 Authority

For a `trusted` or `local` caller, who may pause, resume, restart, close or remove a session is
unchanged (the parent, a designated coordinator of the repository, or the owner, as each tool
decides today), and so is who they may send a message to. For a `restricted` caller the only
relation that allows an **operation** is "recorded parent is the caller"; designation is a
`server-wide` tool and is not available to it. Sending a message needs no relation (8.1 rule 3)
and gives none (8.1 rule 5).

### 9.5 What stops, and what does not

| Situation | Agents | Tools called by sessions | Between sessions | People |
|---|---|---|---|---|
| Normal operation | run | all available, on every target | works | works |
| The server restarts (a deploy) | local: end and auto-resume, as today. On targets: keep working | on targets: held, then answered when the server is back; past the bound, answered as section 7 says | resumes when the server is back; nothing already accepted is lost | the UI is back with the server |
| The connection to one target is cut | on that target: keep working. Others: unaffected | from that target: held, then answered as section 7 says. Others: unaffected | messages to that target's sessions are kept and delivered on return (9.3) | that target's sessions show `unreachable`; typing into them is refused until it returns |
| A target's runner restarts | that target's processes end; its sessions restart there | resume with the new processes | kept messages are delivered after the restart | as after a server restart today, for that target only |

So tools, session-to-session work and work with people are available the whole time a session
runs. They pause only for the length of a server restart or a cut connection, and what was
asked in that time is held or kept, not dropped, up to the stated bounds.

## 10. Surfaces (decision table; user-facing cells await owner confirmation)

| Operation | Web UI | MCP tools | REST |
|---|---|---|---|
| Register / remove a target | not here: done by an operator on the server (command line) until stage 5 | not here: sessions never manage machines | not here: same reason as UI |
| List targets and their state | do: target picker and a settings list (owner to confirm) | do: one read-only field on the existing session listing | do: `GET` list |
| Choose the target for a new session | do: picker in the create dialog, default `local` (owner to confirm) | do: optional parameter on `delegate_to_worktree`, default = the caller's target (a fresh box of the same template for a per-session box); another target only if the caller's target lists it (section 8.1 rule 2, section 9.2) | do: optional field on session create |
| See a session's target | do: label on the session (owner to confirm) | do: field on session status | do: field on the session |
| See "unreachable" | do: a state distinct from paused and ended; input disabled; the worker's view shows the target's state separately from the browser's own connection, and a refused input shows its reason (owner to confirm) | do: reported as a state; tools that need the process refuse with a retryable reason | do: field on the session |
| Move a session to another target | not here: non-goal | not here: non-goal | not here: non-goal |
| Entrance an agent uses to call any operation below (the "MCP tools" column means "agent entrances": same operations, same rules) | not here: people use the UI | do: MCP tool on `local`; the bundled command on a target (section 7.1). MCP on a target: not here, it needs a registration per agent that cannot carry the per-process secret. The bundled command on `local`: later step (section 12) | not here: REST is for the UI and operators |
| Send a message to another session, related or not | do: the existing message control, unchanged | do: the existing tool, from every target including a `restricted` one, to any session; per-sender bounds and the restricted marking apply (section 8.1 rules 4 to 6) | do: the existing route |
| Read the body of a message sent to the caller's session | not here: the body is for the agent, as today | do: on a target, through the bundled command (section 7.1); on `local` the file as today until step 3c | not here: REST is for the UI and operators |
| Find a session to address | do: the existing lists | do: full listing for `trusted` and `local`; the narrow listing for `restricted` (section 8.1 rule 3) | do: the existing routes |
| Create and operate a child session (status, pause, resume, restart, close, remove worktree) | do: the existing session controls, unchanged | do: the existing tools, from every target; from a `restricted` target for the caller's own children only (section 9) | do: the existing routes |
| While unreachable: send a message to the session | not here: typing is input (next row) | do: accepted and kept, delivered on return (section 9.3) | do: same as MCP, where a route sends a message |
| While unreachable: pause | do: the record is paused now, the stop is applied on return; shown as pending (owner to confirm) | do: same (section 9.3) | do: same |
| While unreachable: input, stop a worker, resume, restart | not here: cannot be delivered; controls are disabled with the reason shown (owner to confirm) | not here: refused with a retryable reason | not here: refused with a retryable reason |
| While unreachable: delete the worktree | not here: the folder is on the target; offered again when it returns | not here: same | not here: same |
| While unreachable: close the record only | do: a confirmation that states the processes and the folder stay on the target; if the target returns, its leftover processes are stopped and the folder is reported as left over (owner to confirm) | not here: a person decides this | do: same route as closing a session, with an explicit flag |
| Retire a target / undo | not here: operator command line | not here | not here |
| Register a repository's folder on a target | not here: operator step until stage 2 settles the flow | not here | not here |

## 11. Distributing and updating the runner

- The runner is built from this repository at each release and carries the protocol versions it
  speaks. The server speaks the current protocol major and the previous one.
- A server release that would drop a protocol major still reported by a registered target says so
  before it is deployed (a pre-deploy check lists those targets).
- Updating a runner ends the processes on that target, so it happens **only when the target has no
  running process**: an operator (or the server, on a schedule) marks the target `draining` (no new
  sessions), and the runner is replaced when it is idle. A forced update is an explicit operator
  action that names the sessions it will restart.
- Delivery: the server offers the runner build that matches itself on the runner channel; the
  runner checks its integrity and replaces itself when idle. A short-lived box simply starts from
  the current build. The PoC installs by hand.

## 12. Stages

0. **PoC, throwaway branch, nothing merged.** A disposable container on the same machine plays the
   other machine. Order: server restart and adoption first (the riskiest part; stop there if the
   adoption path is not small), then cut-and-replay, then one list with both kinds of session,
   then the diff, then the agent call, then parent and child (lines 7 and 8).
1. **Boundary with only `local` (no behaviour change).** `local` implements everything of section
   3: processes, commands with the folder check, watches, layout, reachability, entrance texts
   (today's) and `recover`. Four reviewable parts: 1a processes and `ProcessRef`; 1b commands and
   `Location` through the git, git-host and file helpers (mechanical, the large one; call-site
   count stated in the PR); 1c folder check, layout, watches, `recover`; 1d texts through the
   target, and the check below.
   **Acceptance line of stage 1** (pass line 6, in a form a machine can check): outside the folder
   that holds the target implementations and the runner, and the one start-up module that
   constructs and wires them, no code imports a concrete target or tests a target's kind or the
   shape of a path; a check in CI enforces the import rule. Three things may know more: start-up
   recovery, the choice at session creation, and a function that needs a process on the server's
   machine, which takes the local form of the process reference (each such function is listed in
   this document with the stage that ports it).
   Known so far, both ported in stage 4: finding the conversation the agent is in right now (by its
   process), and the wait for the agent's folder-trust question. Until then a session on a target
   keeps the conversation id it was started with.
   The question "does the conversation to continue exist" is **not** one of them. It is asked on
   every resume, and it is made of a spawn and a read as the session's user, so from stage 1 it
   goes through the session's target like any other, and from stage 2 it is answered on the target.
   Its three answers keep their meaning there: `exists` and `unknown` continue the conversation;
   only `absent` starts a new one under the same id. An unreachable target never reaches the
   question: the resume is refused as retryable (section 9.3).
2. **Runner and remote targets: terminal and agent workers, worktree create and remove on the
   target.** Tables for targets and repository locations, the session's target column (DDL: owner
   gate), the picker and the unreachable state. **Not offered to users on its own**: an agent on a
   target cannot yet call any tool, so a child there could not report. Registering a non-local
   target is refused until stage 3 is in the same release.
3. **Agent calls through the runner; message bodies read through the command, notices rendered by the target; the whole parent and
   child flow of section 9.** The tool classes (section 8.1), the held calls and the three guards
   of section 7 land here, before any restricted target. Stages 2 and 3 are reviewed separately
   and released together; this is the first release in which a non-local target can be used.
   It has two parts. 3a, no behaviour change, `local` only: the operation registry and the
   dispatcher (section 7.1), with the MCP tools produced from it. 3b: `agent-call`, the bundled
   command as the entrance on a target, the classes, held calls and guards.
   Then **3c, the bundled command on `local`**, as its own step: it changes nothing that exists
   (MCP stays, and the command carries what an MCP call from the same agent carries today), but
   it needs the command placed where every local account can run it (a deploy-script change:
   owner gate) and the instruction texts for local sessions switched. Until 3c, local sessions
   are told to use MCP and sessions on a target the command; after it, every session can be
   told the same line.
4. **Embedded agents, `run_process`, file viewer, uploads, conversation features.** Until an
   operation's port exists on a target, the dispatcher refuses that operation from a session there
   ("not available on this target yet"), whatever the target's classes; it never falls back to
   running on the server's machine.
5. **Target templates and short-lived boxes; runner updates; optionally a runner for `local`.**

### PoC result

Run 2027-01-02 with a stand-in agent (a script with fixed behaviour) and a second container on the
same machine as the target. **Lines 1 to 5, 7 and 8 below passed. Line 6 did not:** the PoC told
targets apart by a path prefix and gave `local` no ports, and 31 places in 17 files outside the
implementation asked which target they were on. By reading, most of them become one uniform call
once `local` implements the same ports; stage 1 is where that is proven.

Run again the same day with the built-in terminal agent in place of the stand-in, in short-lived
boxes with the person's agent folder of section 8.2. One sign-in served two boxes used at the same
time and a box that was made again. Lines 1 to 5 passed. Lines 7 and 8 passed **except resume**: the
question "does the conversation to continue exist" was answered on the server's machine, which has no
record of a conversation on a target, so a new conversation was started under an id the target
already had, and the agent ended at once while the parent was told the session was active. Section
9.1 (step 13 and "What a start or a resume answers") and stage 1 now place that question on the
target and make the answer say what was seen. Also found: after adoption the activity state can miss
a question that is on the screen until the screen is drawn again (section 5 item 4); and running
unattended needs the person's allow rule for the command, and a second permission to read a
delivered message outside the work folder (section 7.1). In that run the local side of lines 5 and 7
was still the stand-in, and worktrees were removed with force.

Not exercised: a second kind of agent; the agent's own sandbox inside a box; a separate machine; encryption; more than one OS user; guard 2 of
section 7; processes left by an earlier runner boot; the redraw on
adoption; reading a message through the command; the three answers of a start; a stop of the server between its own text and the stored
number (section 4).

### PoC pass lines

1. A local session and a runner session appear in one list, and the runner session accepts input,
   an interrupt and a resize.
2. When the agent edits a file on the target, the diff shown by the server changes.
3. After a one-minute cut the agent has kept working, the output continues with no gap and no
   repeat, and an input sent just before the cut was applied exactly once.
4. After a server restart the runner session's agent is the same process, no command was typed
   again, and in between the session showed as unreachable, never as paused or ended.
5. Two sessions that are **not parent and child**, one on the target and one local, exchange
   messages in both directions: each arrives once, with the right sender. The session on the
   target calls through the bundled command, with nothing registered in the agent's own
   configuration: the command, the address and the secret file come from the runner. Controls, each
   refused: a call naming another session as its own; a call without the per-process secret; a
   call made from the target straight to the server's agent endpoint; a tool that runs a command,
   asked to run it anywhere but on the caller's target.
6. Knowledge of "this may be elsewhere" is confined to four places: the target implementations
   (local, remote), the runner, start-up reconciliation, and the choice at session creation.
   Elsewhere code receives a target or a `Location` and has no branch on the kind of target.
7. A local parent creates a child on the target with the delegation tool, sends it an
   instruction, receives its report, then pauses, resumes and closes it and removes its worktree.
   With the connection cut: a message to the child is kept and arrives once on return; a report
   the child makes during a short server restart arrives once.
8. A parent **on the target** creates a child on the same target and does the same. Control,
   refused: a call whose body names another session as the parent.

The PoC's command is minimal: only the operations lines 5, 7 and 8 need (send a message,
delegate, status, pause, resume, close, remove a worktree), written by hand, with a minimal
`help` and `help ai`; the registry is not built in the PoC.

Order: 4, 3, 1, 2, 5, 7, 8. Line 7 needs the `commands` port (line 2) and the agent call (line
5); line 8 adds only "the delegation call arrives through the runner". A fresh box per child
(section 9.2, last row) is not built in the PoC: it differs from line 8 by the server starting a
box from a template first, which is stage 5 material and no new risk for the protocol.

## 13. Open questions

- Where the one output number per process and a pending intent (section 4) live: a worker column,
  which is a schema change, or a side file.
- A repository with no location on `local`: where git-host calls that belong to no session run.
- The bundled command (section 7.1): its name (open in [agent-cli.md](agent-cli.md) too); whether
  each kind of agent needs an allow rule to run it unattended, and whether an agent's own sandbox
  lets a shell command reach the runner's loopback address (both unverified); how embedded agents
  on a target call (stage 4).
- Replay buffer size, and the wording of the gap marker.
- Which conversation an agent on a target is in right now, and how conversation carry-over reads
  transcripts there (today both read the server's filesystem by process id): stage 4. Until then, an
  agent on a target that moves to another conversation inside its own process is resumed into the
  one it was started with.
- The interval at which a redraw is asked again (section 5 item 4), and whether an agent exists that
  answers none (unverified).
- The bound for settling a start (section 9.1), and whether local sessions get the same three
  answers (today's local answer is unverified): an owner decision.
- Whether a `restricted` template should have the person's agent folder (section 8.2), given what it
  costs there: decided before stage 5.
- Whether any deployment relies on calling the agent endpoint from another machine (unverified);
  if so, section 7 guard 1 needs a second, always-verified listener for it.
- How a restricted box gets its repository (section 8 line 8). Candidates: a clone of its own
  inside the box, with changes leaving by push or by the server fetching them; or the worktree
  shown to the box with the shared data read-only, if git can work that way (unverified). Decided
  before stage 5; the PoC does not wait for it.
- The agent's own time limit for a tool call, which bounds how long a call can be held (section
  7) (unverified).
- Default values of the three child limits of a template (section 9.2) and of the three
  per-sender message bounds (section 8.1 rule 6): an owner decision.
- Whether the per-sender bounds should also apply to `trusted` and `local` senders. Today they
  have none; this design leaves them as they are.
- Personal helpers that the delegation path takes from the owner's home (a commit-signing agent):
  on a target they must come from the target, or be absent.
- Whether per-session boxes are wanted from the start, or one long-lived box is enough at first.
- Round trips per diff (four commands plus one per new file today); batching if it is slow.
