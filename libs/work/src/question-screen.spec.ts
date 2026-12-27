import { describe, expect, it } from 'vitest';

import { invalidField, offersAction } from './question-form';
import {
  compilePresentation,
  compileScreen,
  PRESENT_CATALOG_ID,
  presentSurfaceSchema,
  QUESTION_CATALOG_ID,
  screenQuestionSchema,
  storedFormSchema,
  summarizePresentation,
} from './question-screen';

const at = (path: string) => ({ '@path': path });
const text = (id: string, value: string) => ({
  id,
  component: 'Text',
  text: value,
});
const button = (name: string, variant?: string) => ({
  id: name,
  component: 'Button',
  child: `${name}-label`,
  ...(variant && { variant }),
  action: { event: { name } },
});
const path = {
  id: 'path',
  component: 'ChoicePicker',
  label: 'Upgrade path',
  options: ['Step', 'Fresh'].map((value) => ({ label: value, value })),
  value: at('/path'),
  '@checks': [
    { condition: { '@call': 'required', args: { value: at('/path') } } },
  ],
};
const buttons = [
  button('go', 'primary'),
  text('go-label', 'Use this path'),
  button('stay'),
  text('stay-label', 'Stay on 7.0'),
];
const root = (...children: string[]) => ({
  id: 'root',
  component: 'Column',
  children,
});
function screen(components: object[], surface: object = {}) {
  return {
    requestId: 'mongo',
    prompt: 'How should it upgrade?',
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'mongo',
        catalogId: QUESTION_CATALOG_ID,
        components,
        ...surface,
      },
    },
  };
}
const complete = [root('path', 'go', 'stay'), path, ...buttons];

describe('agent question screens', () => {
  it('compiles into typed fields, buttons and starting values', () => {
    const form = compileScreen(
      screenQuestionSchema.parse(
        screen(complete, { dataModel: { path: ['Step'] } }),
      ),
    );
    expect(form).toMatchObject({
      requestId: 'mongo',
      prompt: 'How should it upgrade?',
      fields: [
        {
          id: 'path',
          kind: 'choice',
          options: ['Step', 'Fresh'],
          required: true,
        },
      ],
      actions: [
        { name: 'go', label: 'Use this path', primary: true },
        { name: 'stay', label: 'Stay on 7.0', primary: false },
      ],
      screen: { initial: { path: 'Step' } },
    });
    expect(storedFormSchema.parse(form)).toEqual(form);
  });

  it('binds required fields to the primary button only', () => {
    const form = compileScreen(screenQuestionSchema.parse(screen(complete)));
    expect(invalidField(form, {}, 'go')).toBe('path');
    expect(invalidField(form, { path: 'Step' }, 'go')).toBeUndefined();
    expect(invalidField(form, {}, 'stay')).toBeUndefined();
    expect(invalidField(form, { path: 'Other' }, 'stay')).toBe('path');
    expect(offersAction(form, 'go')).toBe(true);
    expect(offersAction(form, 'delete')).toBe(false);
    expect(offersAction(form)).toBe(false);
  });

  it.each([
    [
      'another catalog',
      screen(complete, {
        catalogId:
          'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
      }),
      '',
    ],
    [
      'a component outside the catalog',
      screen([
        root('image', 'go', 'stay'),
        { id: 'image', component: 'Image', url: 'https://example.com/a.png' },
        ...buttons,
      ]),
      '',
    ],
    [
      'a masked field',
      screen([
        root('key', 'go'),
        {
          id: 'key',
          component: 'TextField',
          variant: 'obscured',
          label: 'Key',
          value: at('/key'),
        },
        ...buttons.slice(0, 2),
      ]),
      '',
    ],
    [
      'a script link',
      screen([
        root('link', 'go', 'stay'),
        { id: 'link', component: 'Link', text: 'Open', url: 'javascript:1' },
        ...buttons,
      ]),
      '',
    ],
    [
      'a component cycle',
      screen([
        root('row', 'go', 'stay'),
        { id: 'row', component: 'Row', children: ['root'] },
        ...buttons,
      ]),
      'used twice',
    ],
    [
      'an unreachable component',
      screen([...complete, text('hidden', 'Hidden')]),
      'reachable from root',
    ],
    [
      'an undefined component',
      screen([root('path', 'missing'), path]),
      'not defined',
    ],
    [
      'two inputs on one path',
      screen([
        root('path', 'other', 'go'),
        path,
        { ...path, id: 'other' },
        ...buttons.slice(0, 2),
      ]),
      'bind its own path',
    ],
    ['no button', screen([root('path'), path]), 'one to four buttons'],
    [
      'one button and no input',
      screen([root('go'), ...buttons.slice(0, 2)]),
      'at least two buttons',
    ],
    [
      'a starting value outside the options',
      screen(complete, { dataModel: { path: ['Other'] } }),
      'initial value of /path',
    ],
    [
      'two starting values for one choice',
      screen(complete, { dataModel: { path: ['Step', 'Fresh'] } }),
      'initial value of /path',
    ],
    [
      'a value nothing binds',
      screen(complete, { dataModel: { secret: 'x' } }),
      'No input binds',
    ],
  ])('refuses %s', (_, question, reason) => {
    const result = screenQuestionSchema.safeParse(question);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(reason);
  });
});

describe('agent presentation surfaces', () => {
  const present = (components: object[], surface: object = {}) => ({
    version: '1.0',
    createSurface: {
      surfaceId: 'result',
      catalogId: PRESENT_CATALOG_ID,
      components,
      ...surface,
    },
  });

  it('compiles display components and summarizes the first visible content', () => {
    const surface = presentSurfaceSchema.parse(
      present([
        root('summary', 'checks', 'pr'),
        text('summary', 'Formatted [PR #4476](https://github.com/a/b/pull/1).'),
        {
          id: 'checks',
          component: 'Checklist',
          items: [{ text: 'Unit tests', done: true }],
        },
        {
          id: 'pr',
          component: 'Link',
          text: 'PR #4476',
          url: 'https://github.com/a/b/pull/1',
        },
      ]),
    );
    const compiled = compilePresentation(surface);
    expect(compiled.components).toHaveLength(4);
    expect(summarizePresentation(compiled)).toContain('PR #4476');
  });

  it.each([
    [
      'the question catalog',
      present([root('note'), text('note', 'Hi')], {
        catalogId: QUESTION_CATALOG_ID,
      }),
      '',
    ],
    [
      'interactive buttons in a presentation',
      present([root('go'), ...buttons.slice(0, 2)]),
      '',
    ],
    ['inputs in a presentation', present([root('path'), path]), ''],
    [
      'dataModel in a presentation',
      present([root('note'), text('note', 'Hi')], { dataModel: {} }),
      '',
    ],
    [
      'an unreachable component',
      present([root('note'), text('note', 'Hi'), text('extra', 'Hidden')]),
      'reachable from root',
    ],
  ])('refuses %s', (_, candidate, reason) => {
    const result = presentSurfaceSchema.safeParse(candidate);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(reason);
  });
});
