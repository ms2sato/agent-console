/**
 * Reads back the shell text an elevated `runAsUser` call without caller stdin
 * put on stdin, so tests can assert on the cwd guard, the exports and the
 * command without repeating the framing.
 */
const PREAMBLE = /^#ac-begin-[0-9a-f]{32}\nexec sh -c ('[\s\S]*')\n#ac-end$/;

/**
 * The inner shell's text with its quoting removed: the `cd` / `export`
 * statements followed by the command, as `buildInnerCommand(command, cwd, env)`
 * writes them. Throws when `stdin` is not exactly one preamble.
 */
export function readElevatedShellText(stdin: Uint8Array): string {
  const match = PREAMBLE.exec(new TextDecoder().decode(stdin));
  if (!match) throw new Error('stdin is not an elevated preamble');
  return match[1]!.slice(1, -1).replaceAll("'\\''", "'");
}
