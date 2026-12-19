# Bootstrap Config: declare what must exist at server start

Status: PR 1 in progress (repositories and inbound webhook endpoints); PR 2-4 (sessions, children, timers, restart prompts, multi-user) follow. Issue [#2520](https://github.com/ms2sato/agent-console/issues/2520). Owner-approved 2026-12-19: the v59 DDL, the two env var names, behaviours B1-B3. The README sentence is awaiting the owner's approval.

## 1. Problem

An operator who runs AgentConsole as a long-lived service wants the server to make sure a set of repositories, inbound webhook endpoints, sessions and timers exists at every start, declared in a file, without touching what humans created by hand.

## 2. Terminology

- **Bootstrap config**: the YAML file named by `AGENT_CONSOLE_BOOTSTRAP_FILE`.
- **Bootstrap binding**: a row of `bootstrap_bindings` that ties a config key (`kind` + `key`) to the id of the resource the server created or adopted for it.

## 3. Surfaces (decision table)

Every cell is a decision. There is no undecided cell. The operator-facing cells (the env var names, the README sentence) are owner-approved as noted in the header.

| Operation | Config file | MCP | UI | REST |
|---|---|---|---|---|
| Ensure a repository is registered | do: `repositories[]` | not here: `list_repositories` only reads | not here: the Repositories page registers by hand, unchanged | not here: unchanged |
| Clone a repository | not here: an outside tool clones before start, with its own credentials | not here | not here: existing clone dialog, unchanged | not here: unchanged |
| Ensure an inbound webhook endpoint | do: `inboundWebhooks[]` | not here: no tool | not here: settings page, unchanged | not here: unchanged |
| Rotate an endpoint secret | not here: R2; rotation stays on the settings page | not here | do: existing settings page | do: existing route |
| Ensure a session (and children) | do (PR 2): `sessions[]` | not here: `delegate_to_worktree` unchanged | not here | not here |
| Mark a session as designated Orchestrator | do (PR 2): `orchestrator: true`, at creation only | do: existing `set_orchestrator_session` | not here | not here |
| Ensure a timer | do (PR 2): `sessions[].timers[]` | do: existing `create_timer` (unmanaged timers) | not here: timers have no UI | not here |
| Send a prompt after a server restart | do (PR 3): `prompts.onRestart` | not here | not here | not here |
| See or remove a binding | not here: the start report in the log lists every key and decision; removal is R5 | not here | not here | not here |
| Update an existing resource from the config | not here: R2 | not here: R2 | not here: R2 | not here: R2 |

PR 1 implements only the "do" cells marked without a PR number. The cells marked PR 2 and PR 3 are decided, not yet built.

## 4. Rules

- **R1** Match by key, never by name or title.
- **R2** Exists: not touched (no field is updated, a paused session is not resumed).
- **R3** Missing: created.
- **R4** A binding exists but its resource is gone: created again and the binding repointed, one warn line.
- **R5** In the database but no longer in the config: one info line, nothing deleted, the binding kept.
- **R6** A resource with no binding and no key match is never touched.
- **R7** A failed entry is logged and skipped together with what depends on it; the other entries proceed.
- **R8** Dry run: the same decisions, logged as `would create` / `exists` / `would recreate` / `would adopt` (adopting an already registered repository by its path writes a binding row, so it has its own word), with no write of any kind (no database row, no file, no worktree).
- **R9** Logs carry keys, ids, kinds and counts only: never the file's content, a prompt, an instruction or a secret.

Keys match `^[a-z0-9][a-z0-9._-]{0,63}$` and are unique per kind. Empty lists and an absent section are valid and do nothing. The env var unset means the feature is off, with no log line.

Behaviours (owner-approved):

- **B1** A managed session or timer that someone deleted is created again at the next start while it is still in the config. To stop it, remove it from the config.
- **B2** A broken config file does not stop the server: nothing is applied and one error line is logged (`Bootstrap: config rejected`), so an alarm can match it.
- **B3** Until PR 4, a config with `sessions` is refused when `AUTH_MODE=multi-user` (repositories and endpoints still apply).

## 5. Config shape

YAML parsed with `Bun.YAML`; strict: an unknown field is an error. Only the PR 1 sections are accepted by PR 1; later sections are added by their PRs.

```yaml
version: 1
repositories:
  - key: app
    path: /srv/repos/app            # must already exist; cloning is done by an outside tool before start
inboundWebhooks:
  - id: 7c1f0d1e-2a3b-4c5d-8e9f-001122334455   # the receive URL is /webhooks/in/<id>; the id is the key
    repository: app
    label: alerts
    instruction: |
      ...
    secretFile: /run/secrets/alerts-webhook      # absolute path; an outside tool writes it before start
    replyUrl: https://example.invalid/reply      # optional
```

Identity:

- Repository: its binding, else an already registered repository with the same canonical path is adopted (bound, not changed).
- Endpoint: its `id`. There is no binding row for endpoints.

## 6. Data model

Migration v59 (owner-approved text):

```sql
CREATE TABLE bootstrap_bindings (
  kind TEXT NOT NULL CHECK (kind IN ('repository', 'session', 'timer')),
  key TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, key)
);
CREATE UNIQUE INDEX idx_bootstrap_bindings_resource ON bootstrap_bindings(kind, resource_id);
```

There is no foreign key: `resource_id` points at three tables. A binding whose resource is gone is handled by R4. PR 1 writes only `kind = 'repository'` rows.

`API_SCHEMA_VERSION` does not move in PR 1 or PR 2: no shared schema or type is touched, and the config schema lives in `packages/server`.

## 7. Where it runs

At the end of `createAppContext`, after the inbound integration is initialised, awaited and wrapped so it never throws. Sessions (PR 2) start after `Bun.serve`, because a new agent calls the MCP server, which must be listening.

**I-11 (session lifecycle participation) does not apply:** the bootstrap is a one-shot pass at start, with no per-session scheduler or long-lived per-session resource of its own.

## 8. Decision log

- An endpoint that already exists is not touched, and its secret file is not read (R2).
- A repository whose path is missing or is not a git repository fails its entry; the endpoints that name it are skipped (R7).
- Endpoint validation reuses the settings route's schemas (secret, instruction length, Reply URL); there is no second validator.
- An endpoint's `id` and its `repository` field follow the key pattern; an endpoint is `exists` when any endpoint has that id, whichever repository owns it.
- A repository adopted by canonical path is decided and logged as `adopt` (`would adopt` in a dry run); the other decisions are `create`, `exists` and `recreate`. A binding whose resource is gone and whose path is registered again by hand is `recreate` (the binding is repointed, the row is not touched).
- Repointing a binding (R4) keeps its `created_at`.
- R5 covers bindings, so in PR 1 only repositories: an endpoint has no binding, and one absent from the config cannot be told from one made by hand (R6).
- Two entries that name the same directory: the second fails, and a registered repository already bound to another key is not taken over.
- A secret file loses one trailing line break (LF or CRLF); a second one leaves the value invalid and fails the entry.
- Log levels: `exists` / `created` / `adopted` info, `recreated` / `entry skipped` warn, `entry failed` and `config rejected` error. A rejected config logs a fixed phrase naming the failing field (for example `repositories[0].path: path must be absolute`), never a value. An unknown field is named by its key.
- Logs name no repository path. The one path a line may carry is a secret file's, inside a failure reason.
- A dry run reads the secret files and checks repository paths without registering (registration itself is skipped), so it reports the same failures a real run would.

## 9. Known limits

- **Duplicate YAML mapping keys are not rejected.** `Bun.YAML` keeps the later value of a repeated key, so a populated `repositories:` followed by a second `repositories: []` applies nothing for that section. Detecting it needs a parser that exposes duplicates, and a new dependency is out of scope for this PR; a line scan of the non-indented `key:` lines would find repeated top-level sections (block-scalar content is always indented), and nested duplicates would need a real parser. Recorded for a later PR.
- **A dry run in multi-user mode can report a repository owned by another OS user as failed.** A real run adds the repository to the server's `safe.directory` list before Git reads it; a dry run is read-only and cannot, so Git may refuse the read. The real run is the authority.
- **The default reader checks a file, then reads it by path.** A regular file replaced by a FIFO between the check and the read would block the read and stop the start-up. It needs someone who can already write the config or secret path to swap the file within microseconds, so it is not reachable from outside. The fix is to open the path once with `O_RDONLY | O_NONBLOCK`, check the opened handle with `stat`, and read through that same handle. Recorded for a later PR.
