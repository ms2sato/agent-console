/**
 * Template expansion utilities for agent commands
 */

import { shellEscape } from '../services/elevation-args.js';

export type ExpandTemplateOptions = {
  template: string;
  prompt?: string;
  cwd: string;
  templateVars?: Record<string, string>;
  /**
   * Path to a file containing the prompt payload. When provided, {{prompt}}
   * is expanded to `"$(cat '<escaped path>')"` instead of the shell-escaped
   * prompt text. Command substitution inside double quotes is
   * never re-parsed by the shell (no word splitting/globbing; quotes,
   * backticks, `$`, and backslashes in the prompt file's contents are
   * inert), so this avoids embedding a long prompt directly on the injected
   * command line, which can exceed the tty's canonical-mode input buffer
   * and silently truncate. Mutually exclusive with `prompt`.
   */
  promptFilePath?: string;
};

export type ExpandTemplateResult = {
  command: string;
  env: Record<string, string>;
};

/**
 * Error thrown when template expansion fails
 */
export class TemplateExpansionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateExpansionError';
  }
}

/**
 * The variables an agent worker gets on top of the account's own environment.
 * Whatever has to see what the worker sees merges them through here.
 */
export function agentWorkerEnvVars(
  repositoryEnvVars: Record<string, string>,
  templateEnv: Record<string, string>,
): Record<string, string> {
  return { ...repositoryEnvVars, ...templateEnv };
}

// No byte of an inserted value is interpreted as a placeholder.
// Only the TEMPLATE's own prefix/default text may nest a reserved placeholder.
const RESERVED_PLACEHOLDER = String.raw`\{\{(?:cwd|prompt)\}\}`;
const MODIFIER_TEXT = `(?:${RESERVED_PLACEHOLDER}|(?!${RESERVED_PLACEHOLDER})[^}])*`;
// Groups: name, optional-argument prefix (`:+`, tried first), default (`:`).
const PLACEHOLDER = new RegExp(
  String.raw`\{\{(\w+)(?::\+(${MODIFIER_TEXT})|:(${MODIFIER_TEXT}))?\}\}`,
  'g',
);
const RESERVED_VARS = new Set(['prompt', 'cwd']);

function assertNoControlCharacter(name: string, value: string): void {
  if (/\p{Cc}/u.test(value)) {
    throw new TemplateExpansionError(
      `The value of ${name} contains a control character and cannot be used in the agent command.`,
    );
  }
}

function quoteValue(name: string, value: string): string {
  assertNoControlCharacter(name, value);
  return shellEscape(value);
}

/**
 * Expand a command template by replacing placeholders
 *
 * Placeholders:
 * - {{prompt}} - Replaced with the shell-escaped prompt string (direct substitution),
 *   or with `"$(cat '<path>')"` when promptFilePath is given
 * - {{cwd}} - Replaced with the shell-escaped working directory path (direct substitution)
 * - {{var}} / {{var:default}} - Custom template variable, optionally overridden via
 *   templateVars; expands to the shell-escaped value (or default, or empty string)
 * - {{var:+prefix}} - Optional-argument form (mirrors POSIX ${var:+word}). Expands to
 *   "<prefix> <shell-escaped value> " (with a trailing space) when templateVars
 *   supplies a non-empty value for var, or to the empty string when var is absent
 *   or empty. Reserved names (prompt, cwd) are not expandable through this form.
 *   e.g. {{model:+--model}}
 *
 * Inserted values are literal. An inserted value or default that contains a
 * control character is refused; the directly embedded `prompt` is exempt,
 * since it may span several lines.
 *
 * @param options - Template expansion options
 * @returns The expanded command and environment variables
 * @throws {TemplateExpansionError} If template is empty or expansion fails
 */
export function expandTemplate(options: ExpandTemplateOptions): ExpandTemplateResult {
  const { template, prompt, cwd, templateVars, promptFilePath } = options;

  if (!template || template.trim().length === 0) {
    throw new TemplateExpansionError('Template is empty');
  }

  if (prompt !== undefined && promptFilePath !== undefined) {
    throw new TemplateExpansionError('prompt and promptFilePath are mutually exclusive');
  }

  const env: Record<string, string> = {};

  // Direct shell-escaped embedding, not env-var indirection: under privilege
  // elevation a `"$VAR"` reference is expanded against the wrong environment.
  // An absent prompt expands to '' so agents can start interactively.
  const expandReserved = (text: string): string =>
    text.replace(/\{\{(cwd|prompt)\}\}/g, (_match, name: string) => {
      if (name === 'cwd') return quoteValue('cwd', cwd);
      if (promptFilePath !== undefined) return `"$(cat ${quoteValue('prompt', promptFilePath)})"`;
      return shellEscape(prompt ?? '');
    });

  // Function-form replacers throughout: a string replacer would reinterpret
  // $$, $&, $` and $' inside the inserted value.
  const command = template.replace(
    PLACEHOLDER,
    (match, name: string, prefix: string | undefined, defaultValue: string | undefined) => {
      // Covers {{cwd}} / {{prompt}}; their `:` and `:+` forms stay literal.
      if (RESERVED_VARS.has(name)) return expandReserved(match);

      const value =
        templateVars && Object.prototype.hasOwnProperty.call(templateVars, name)
          ? templateVars[name]
          : undefined;

      if (prefix !== undefined) {
        // The trailing space lets the placeholder sit directly against the next token.
        return value ? `${expandReserved(prefix)} ${quoteValue(name, value)} ` : '';
      }
      if (value !== undefined) return quoteValue(name, value);
      if (defaultValue !== undefined) {
        // Checked before nesting is expanded, so a multi-line prompt stays allowed.
        assertNoControlCharacter(name, defaultValue);
        return shellEscape(expandReserved(defaultValue));
      }
      return '';
    },
  );

  // Validate result is non-empty
  if (!command.trim()) {
    throw new TemplateExpansionError('Template expansion resulted in empty command');
  }

  return { command, env };
}
