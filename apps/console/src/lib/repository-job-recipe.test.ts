import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { fileParameterRecipe } from './repository-job-recipe';

const PARAMETER = `parameters:
  - key: steps
    description: steps
    input_type: string
    requirement: required
`;

/** Goose's order of work: fill the template, then parse the YAML. */
function renderedPrompt(recipe: string, steps: string): string {
  const filled = recipe.replace(
    /\{\{-?\s*steps\s*(?:\|\s*indent\((\d+)\)\s*)?-?\}\}/gu,
    (_reference, indent: string | undefined) =>
      steps
        .split('\n')
        .map((line, index) =>
          index && line ? ' '.repeat(Number(indent ?? 0)) + line : line,
        )
        .join('\n'),
  );
  return (parse(filled) as { prompt: string }).prompt;
}

describe('multi-line recipe parameters', () => {
  const steps = '1. Open the page.\n2. Check it loads.\n\n   - and this';

  it.each([
    ['a two-space block', '  ', 'prompt: |\n'],
    ['a deeper block', '      ', 'prompt: |-\n'],
    ['a block after a blank line', '  ', 'prompt: |\n\n'],
  ])('reach the prompt unchanged in %s', (_name, pad, header) => {
    const recipe = `version: 1.0.0\n${PARAMETER}${header}${pad}Steps: {{ steps }}\n${pad}Done.\n`;
    // Before the rewrite the second line ends the block scalar.
    expect(() => renderedPrompt(recipe, steps)).toThrow();
    expect(renderedPrompt(fileParameterRecipe(recipe), steps)).toContain(
      `Steps: ${steps}\nDone.`,
    );
  });

  it('cannot add recipe keys', () => {
    const recipe = `version: 1.0.0\n${PARAMETER}prompt: |\n  {{ steps }}\n`;
    const value = 'first\nextensions: [added]';
    expect(renderedPrompt(fileParameterRecipe(recipe), value)).toBe(
      `${value}\n`,
    );
  });

  it('leaves filtered, undeclared and single-line references as written', () => {
    const prompt =
      'prompt: |\n  {{ steps | indent(4) }}\n  {{ other }}\ntitle: "{{ steps }}"\n';
    expect(fileParameterRecipe(`${PARAMETER}${prompt}`)).toContain(prompt);
  });
});
