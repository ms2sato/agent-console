/**
 * Server-level `instructions` sent to every MCP client at `initialize`.
 * Without this, an agent learns how to use AgentConsole only
 * from the individual tool descriptions, with nothing telling it
 * which AgentConsole feature (memo / TODO / artifact / timer) fits which
 * situation.
 *
 * Placement rule: a fact about ONE tool goes in that tool's own description;
 * a rule for choosing BETWEEN features goes here.
 *
 * `MCP_SERVER_INSTRUCTIONS_MAX_CHARS` is the instructions-specific budget
 * (2000), tighter than the per-tool-description budget of 4096 enforced
 * elsewhere -- `instructions` is upfront text some MCP clients truncate more
 * aggressively (older clients cut at 2048).
 */

export const MCP_SERVER_INSTRUCTIONS_MAX_CHARS = 2000;

export const MCP_SERVER_INSTRUCTIONS: string = `When you run on AgentConsole, use its own features for anything a human should see or answer, instead of printing to the terminal or writing a loose file.

For status a human should see at a glance, use \`write_memo\`. There is one memo per session; each call replaces the whole memo. The UI updates only through this tool -- editing the file it returned does not update it.

For a question that needs a human's answer, or an action a human must carry out, use \`create_todo\`, not the memo and not terminal output. Put a shell command meant for the human in a fenced code block tagged \`terminal\` in the TODO body or the memo.

For a page or report a human should look at, use \`create_html_artifact\` instead of writing an HTML file and reporting its path.

For waiting: use \`create_conditional_wakeup\` to wait on a condition, and \`create_timer\` for a periodic check or, with \`fireAt\`, a one-time reminder; the output of \`run_process\` arrives on its own. Do not poll with sleep in a shell.

A notification tagged \`[internal:message]\` carries a file \`path\`; read that file, then answer with \`send_session_message\`.

A terminal agent's own ids are in the environment variables AGENT_CONSOLE_SESSION_ID and AGENT_CONSOLE_WORKER_ID.`;
