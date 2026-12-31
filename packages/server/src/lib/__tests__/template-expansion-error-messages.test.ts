/**
 * The message of a `TemplateExpansionError` is shown to the person who started
 * or resumed an agent, so it must not carry a value: every construction in the
 * server source takes a fixed string, or a template that interpolates only the
 * placeholder's `name`.
 */
import { describe, it, expect } from 'bun:test';
import ts from 'typescript';
import * as path from 'node:path';

const SOURCE_ROOT = path.resolve(import.meta.dir, '../..');
const CLASS_NAME = 'TemplateExpansionError';

interface Construction {
  location: string;
  allowed: boolean;
  interpolations: string[];
}

function inspect(fileName: string, text: string): { constructions: Construction[]; subclasses: string[] } {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const constructions: Construction[] = [];
  const subclasses: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && node.expression.getText(source) === CLASS_NAME) {
      const argument = node.arguments?.[0];
      const fixed = !!argument && ts.isStringLiteralLike(argument);
      const interpolations = argument && ts.isTemplateExpression(argument)
        ? argument.templateSpans.map((span) => span.expression.getText(source))
        : [];
      constructions.push({
        location: `${fileName}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`,
        allowed: node.arguments?.length === 1
          && (fixed || (interpolations.length > 0 && interpolations.every((e) => e === 'name'))),
        interpolations,
      });
    }
    if (ts.isExpressionWithTypeArguments(node) && node.expression.getText(source) === CLASS_NAME) {
      subclasses.push(fileName);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { constructions, subclasses };
}

async function inspectServerSource() {
  const constructions: Construction[] = [];
  const subclasses: string[] = [];
  // Bun's own glob and file reads see the real disk even when a test file loaded memfs.
  for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: SOURCE_ROOT })) {
    if (file.includes('__tests__/')) continue;
    const found = inspect(file, await Bun.file(path.join(SOURCE_ROOT, file)).text());
    constructions.push(...found.constructions);
    subclasses.push(...found.subclasses);
  }
  return { constructions, subclasses };
}

describe('TemplateExpansionError messages', () => {
  it('interpolate nothing but the placeholder name', async () => {
    const { constructions, subclasses } = await inspectServerSource();

    // Presence controls: the scan saw the refusal of a value, and fixed messages.
    expect(constructions.some((c) => c.interpolations.includes('name'))).toBe(true);
    expect(constructions.some((c) => c.interpolations.length === 0)).toBe(true);
    expect(constructions.filter((c) => !c.allowed)).toEqual([]);
    expect(subclasses).toEqual([]);
  });

  it('rejects a message that carries a value', () => {
    const { constructions } = inspect(
      'sample.ts',
      'new TemplateExpansionError(`bad ${value}`); new TemplateExpansionError("a " + value); new TemplateExpansionError(message);',
    );

    expect(constructions.map((c) => c.allowed)).toEqual([false, false, false]);
  });
});
