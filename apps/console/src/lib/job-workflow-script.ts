import {
  type Expression,
  parse,
  type Pattern,
  type Token,
  tokTypes,
} from 'acorn';
import { z } from 'zod';

/** What the catalog keeps from a Claude Code workflow script's `meta`. */
export const jobWorkflowSchema = z.object({
  description: z.string().min(1),
  phases: z
    .array(
      z.object({ title: z.string().min(1), detail: z.string().optional() }),
    )
    .default([]),
});

/** The value of a plain literal. Claude Code refuses a computed `meta`, and
 * the catalog never runs a repository's code to read one. */
function literal(node: Expression | Pattern): unknown {
  if (node.type === 'Literal') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0]!.value.cooked;
  if (node.type === 'ArrayExpression')
    return node.elements.map((element) => {
      if (!element || element.type === 'SpreadElement')
        throw new Error('Workflow meta must be a plain literal');
      return literal(element);
    });
  if (node.type === 'ObjectExpression')
    return Object.fromEntries(
      node.properties.map((property) => {
        if (
          property.type !== 'Property' ||
          property.computed ||
          property.kind !== 'init' ||
          (property.key.type !== 'Identifier' &&
            property.key.type !== 'Literal')
        )
          throw new Error('Workflow meta must be a plain literal');
        const key =
          property.key.type === 'Identifier'
            ? property.key.name
            : String(property.key.value);
        return [key, literal(property.value)];
      }),
    );
  throw new Error('Workflow meta must be a plain literal');
}

/** Check a job's `workflow.js` without running it
 * (docs/repository-jobs.md#claude-code-workflow-jobs). */
export function parseWorkflowScript(
  text: string,
): z.output<typeof jobWorkflowSchema> {
  const [first] = parse(text, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowReturnOutsideFunction: true,
  }).body;
  const declaration =
    first?.type === 'ExportNamedDeclaration' ? first.declaration : undefined;
  const meta =
    declaration?.type === 'VariableDeclaration' &&
    declaration.kind === 'const' &&
    declaration.declarations.length === 1
      ? declaration.declarations[0]
      : undefined;
  if (meta?.id.type !== 'Identifier' || meta.id.name !== 'meta' || !meta.init)
    throw new Error('Workflow must start with `export const meta = { … }`');
  // Claude Code runs the rest as the body of an async function, where module
  // syntax such as a second export is an error.
  const tokens: Token[] = [];
  parse(`(async () => {${text.slice(first!.end)}\n})`, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    onToken: tokens,
  });
  // Claude Code also refuses a dynamic import, and only this file is staged.
  if (
    tokens.some(
      ({ type }, index) =>
        type === tokTypes._import &&
        tokens[index - 1]?.type !== tokTypes.dot &&
        tokens[index + 1]?.type === tokTypes.parenL,
    )
  )
    throw new Error('Workflow scripts cannot import other files');
  return jobWorkflowSchema
    .extend({ name: z.string().min(1) })
    .transform(({ description, phases }) => ({ description, phases }))
    .parse(literal(meta.init));
}
