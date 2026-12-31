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
    ['a block after a CRLF blank line', '  ', 'prompt: |\r\n\r\n'],
    ['a block with an indentation indicator', '  ', 'prompt: |2-\n'],
    ['a block with a trailing indicator', '    ', 'prompt: |+4\n'],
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

  it('keeps text the block itself indents', () => {
    const recipe = `${PARAMETER}prompt: |2\n     {{ steps }}\n  end\n`;
    expect(renderedPrompt(fileParameterRecipe(recipe), 'a\nb')).toBe(
      '   a\nb\nend\n',
    );
  });

  it('accepts a reference folded over two lines', () => {
    const recipe = `${PARAMETER}prompt: >-\n  Follow {{\n  steps }}\n`;
    expect(renderedPrompt(fileParameterRecipe(recipe), 'one')).toBe(
      'Follow one',
    );
  });

  it.each([
    '{% raw %}{{ steps }}{% endraw %}',
    '{# {{ steps }} #}',
    '{{ "{{ steps }}" }}',
    "{{ don't }}",
    "{% if x == '{{ steps }}' %}{% endif %}",
  ])('leaves the quoted reference in %s as written', (quoted) => {
    expect(
      fileParameterRecipe(`${PARAMETER}prompt: |\n  ${quoted} {{ steps }}\n`),
    ).toContain(`prompt: |\n  ${quoted} {{ steps | indent(2) }}\n`);
  });

  it.each([
    ['quoted strings', '{{' + '""'.repeat(20_000)],
    ['unbalanced quotes', "{{ ' }}".repeat(10_001)],
    ['openers', '{{ x '.repeat(20_000)],
    ['comments', '{# x '.repeat(20_000)],
    ['raw sections', '{% raw %} x '.repeat(10_000)],
  ])('scans an unclosed region of repeated %s quickly', (_name, text) => {
    const started = performance.now();
    fileParameterRecipe(`${PARAMETER}prompt: |\n  ${text}\n`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('leaves filtered, undeclared and single-line references as written', () => {
    const prompt =
      'prompt: |\n  {{ steps | indent(4) }}\n  {{ other }}\ntitle: "{{ steps }}"\n';
    expect(fileParameterRecipe(`${PARAMETER}${prompt}`)).toContain(prompt);
  });
});
