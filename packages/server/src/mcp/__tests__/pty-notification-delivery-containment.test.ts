import { describe, it, expect } from 'bun:test';
import ts from 'typescript';
import { readServerSourceFiles } from '../../__tests__/utils/server-source-files.js';

const BUILD_FUNCTION = 'buildPtyNotificationText';

function calleeName(call: ts.CallExpression): string | undefined {
  if (ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text;
  return ts.isIdentifier(call.expression) ? call.expression.text : undefined;
}

function isUserMessageSend(call: ts.CallExpression): boolean {
  const name = calleeName(call);
  if (name === 'sendEmbeddedAgentUserMessage') return true;
  return name === 'sendUserMessage' && ts.isPropertyAccessExpression(call.expression);
}

function someNode(node: ts.Node, match: (candidate: ts.Node) => boolean): boolean {
  return match(node) || (ts.forEachChild(node, (child) => someNode(child, match) || undefined) ?? false);
}

function callsBuild(node: ts.Node): boolean {
  return someNode(node, (n) => ts.isCallExpression(n) && calleeName(n) === BUILD_FUNCTION);
}

/** A property name (`a.text`, `{ text: x }`) is not a reference to a variable called `text`. */
function isVariableReference(node: ts.Node): node is ts.Identifier {
  if (!ts.isIdentifier(node)) return false;
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  return !(ts.isPropertyAssignment(parent) && parent.name === node);
}

/** Whether `name`, as seen from `from`, is a variable of an enclosing scope made from the build function. */
function isBoundFromBuild(name: string, from: ts.Node): boolean {
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isModuleBlock(scope) && !ts.isCaseOrDefaultClause(scope)) {
      continue;
    }
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
          return declaration.initializer !== undefined && callsBuild(declaration.initializer);
        }
      }
    }
  }
  return false;
}

/**
 * Lines of the user-message sends that carry notification text: the innermost enclosing function
 * (nested callbacks included) builds it, or an argument is the build call or a variable made from it
 * in an enclosing scope.
 *
 * Limits, not detected: text built in one function and passed as a parameter into another function
 * that sends it; text assigned after its declaration (`let t; t = build()`) and sent from a nested
 * callback; and text bound by destructuring (`const { text } = build...`) and sent from a nested
 * callback.
 */
function findNotificationSentAsUserMessage(fileName: string, text: string): number[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isUserMessageSend(node)) {
      let enclosing: ts.Node | undefined = node.parent;
      while (enclosing && !ts.isFunctionLike(enclosing)) enclosing = enclosing.parent;

      const sendsBuiltText = node.arguments.some(
        (argument) =>
          callsBuild(argument) ||
          someNode(argument, (n) => isVariableReference(n) && isBoundFromBuild(n.text, node)),
      );
      if (sendsBuiltText || (enclosing !== undefined && callsBuild(enclosing))) {
        lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
  return lines;
}

/**
 * Containment test (Issue #1351, over the parsed source). Guards the
 * structural migration this Issue performed: composing a PTY notification
 * via `buildPtyNotificationText` and then handing the result to a plain
 * `sendUserMessage`/`sendEmbeddedAgentUserMessage` call is exactly the
 * regression shape `mcp-server.ts`'s send_session_message tool had before
 * this fix -- the notification lost its `notification` marker on the wire
 * because nothing distinguished it from a real user/API message.
 *
 * `EmbeddedAgentWorkerService.sendSystemNotification` (embedded-agent-worker
 * -service.ts) is now the ONLY place allowed to combine
 * `buildPtyNotificationText` with a user-message send -- it is the new
 * method's own internal implementation, and it attaches the `notification`
 * marker. `pty-notification.ts` itself is excluded because it's the
 * function's own defining file.
 */
describe('PTY-notification-to-plain-user-message containment (Issue #1351, source check)', () => {
  const ALLOWED_FILES = new Set(['services/embedded-agent-worker-service.ts', 'lib/pty-notification.ts']);

  it('no file outside the notification method itself sends buildPtyNotificationText output as a user message', async () => {
    const files = await readServerSourceFiles(['services/session-manager.ts', 'mcp/mcp-server.ts']);

    const offenders = files
      .filter((file) => !ALLOWED_FILES.has(file.path))
      .flatMap((file) => findNotificationSentAsUserMessage(file.path, file.text).map((line) => `${file.path}:${line}`));

    expect(offenders).toEqual([]);
  });

  describe('detector', () => {
    const detect = (text: string) => findNotificationSentAsUserMessage('fixture.ts', text);

    it('reports a send in the function that builds the text, including from a nested callback', () => {
      expect(detect('function f() { log(buildPtyNotificationText(p)); s.sendUserMessage(other); }')).toEqual([1]);
      expect(
        detect('async function f() { const t = buildPtyNotificationText(p); await m.sendEmbeddedAgentUserMessage(a, b, t); }'),
      ).toEqual([1]);
      expect(
        detect('function f() {\n  queue(() => w(buildPtyNotificationText(p)));\n  s.sendUserMessage(x);\n}'),
      ).toEqual([3]);
    });

    it('reports a send of a const made from the text in an enclosing scope', () => {
      expect(detect('const t = buildPtyNotificationText(p); const go = () => s.sendUserMessage(t);')).toEqual([1]);
      expect(detect('const t = buildPtyNotificationText(p); function go() { s.sendUserMessage({ t }); }')).toEqual([1]);
      expect(detect('s.sendUserMessage(buildPtyNotificationText(p));')).toEqual([1]);
    });

    it('does not report building and sending in separate functions', () => {
      expect(
        detect('function a() { w(buildPtyNotificationText(p)); }\nfunction b() { s.sendUserMessage(x); }'),
      ).toEqual([]);
      expect(
        detect('const t = buildPtyNotificationText(p);\nfunction b() { s.sendUserMessage(message.t); }'),
      ).toEqual([]);
    });
  });
});

/**
 * Exact-set containment test (Issue #1574, R1). `SessionManager.
 * deliverWorkerNotification` is now the single delivery seam for a
 * structured notification, and its PTY-backed branch is the only place in
 * the "PR A" scope (the notification queue / create_timer / create_
 * conditional_wakeup seam introduced by #1574) allowed to call
 * `writePtyNotification` directly. PR B (#1574) completed the follow-up
 * migration: the interactive-process EXIT notification (`internal-process`,
 * `app-context.ts`) and the stdout content-routing notification
 * (`process-output-router.ts`) both now go through `SessionManager.
 * deliverWorkerNotification` instead of calling `writePtyNotification`
 * directly, as do the inbound-event handler (`services/inbound/handlers.ts`,
 * #1739) and the review-queue route (`routes/review-queue.ts`): a session
 * that is paused, or a worker that must not be typed into yet, is the seam's
 * to handle. As a result, the one DIRECT caller of `writePtyNotification`
 * outside `pty-notification.ts` itself (the function's own defining file,
 * excluded the same way the sibling test above excludes it) and the seam is
 * the file listed below.
 *
 * This is an EXACT-SET assertion, not merely "the app-context.ts callbacks
 * and mcp-server.ts's send_session_message don't call it directly anymore" --
 * a negative-only check would not fail if some new, unrelated file started
 * calling `writePtyNotification` directly. Sorting and diffing the full
 * caller set against a fixed expected list catches ANY new direct caller,
 * which is the actual invariant R1 wants enforced.
 */
describe('writePtyNotification direct-caller exact-set (Issue #1574, R1, source check)', () => {
  const DEFINING_FILE = 'lib/pty-notification.ts';
  // The seam's own implementation (SessionManager.deliverWorkerNotification's
  // PTY-backed branch) -- "outside the seam's own implementation" is the
  // scope this exact-set governs, so this file is excluded the same way
  // DEFINING_FILE is, not counted as a fifth expected entry.
  const SEAM_FILE = 'services/session-manager.ts';

  // `services/conversion-trust-hold.ts` releases what was stored for a held
  // worker. It has to write directly: the seam stores whatever arrives for a
  // held worker, so a release through it would store the digest again instead
  // of typing it.
  const EXPECTED_DIRECT_CALLERS = ['services/conversion-trust-hold.ts'];

  it('the full set of direct writePtyNotification callers outside its own defining file is EXACTLY the one file that must bypass the seam -- no more, no fewer', async () => {
    const expected = [...EXPECTED_DIRECT_CALLERS].sort();
    const files = await readServerSourceFiles([DEFINING_FILE, SEAM_FILE, ...EXPECTED_DIRECT_CALLERS]);
    const actual = files
      .filter((file) => file.path !== DEFINING_FILE && file.path !== SEAM_FILE)
      .filter((file) => /\bwritePtyNotification\(/.test(file.text))
      .map((file) => file.path)
      .sort();

    expect(actual).toEqual(expected);
  });
});
