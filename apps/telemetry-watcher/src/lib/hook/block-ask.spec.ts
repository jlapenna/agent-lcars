import { describe, expect, it } from 'vitest';

import { blockAsk } from './block-ask';

const options = [{ label: 'A', description: 'first' }, { label: 'B' }];

describe('blockAsk', () => {
  it.each([
    [
      'Claude questions with their choices',
      'PermissionRequest',
      {
        tool_name: 'AskUserQuestion',
        tool_input: {
          questions: [
            { question: 'Which?', header: 'Pick', options },
            { question: 'Why?' },
          ],
        },
      },
      'Which?\nOptions: A · B\n\nWhy?',
    ],
    [
      'Codex questions that do not stop it',
      'PostToolUse',
      {
        tool_name: 'request_user_input_async',
        tool_input: {
          questions: [
            { title: 'North or south?', options: ['North', 'South'] },
            { title: 'Why?' },
          ],
        },
      },
      'North or south?\nOptions: North · South\n\nWhy?',
    ],
    [
      'a command',
      'PermissionRequest',
      {
        tool_name: 'Bash',
        tool_input: { command: 'git push', description: 'Push' },
      },
      'Bash: git push',
    ],
    [
      'a command given as words',
      'PermissionRequest',
      { tool_name: 'shell', tool_input: { command: ['git', 'push'] } },
      'shell: git push',
    ],
    [
      'an edit, by its path and not its content',
      'PermissionRequest',
      { tool_name: 'Write', tool_input: { file_path: '/w/a', content: 'x' } },
      'Write: /w/a',
    ],
    [
      'any other input',
      'PermissionRequest',
      { tool_name: 'mcp__x__y', tool_input: { id: 3 } },
      'mcp__x__y: {"id":3}',
    ],
    ['a tool without input', 'PermissionRequest', { tool_name: 'X' }, 'X'],
    [
      'an OpenCode permission',
      'PermissionRequest',
      { tool_name: 'bash', tool_input: { resources: ['ls', 'pwd'] } },
      'bash: ls pwd',
    ],
    [
      'an OpenCode form',
      'Elicitation',
      {
        form: {
          title: 'Questions',
          fields: [
            { title: 'Pick', description: 'Which?', options },
            { title: 'Name' },
          ],
        },
      },
      'Which?\nOptions: A · B\n\nName',
    ],
    [
      'an OpenCode form without field text',
      'Elicitation',
      { form: { title: 'Sign in', fields: [{ key: 'k' }] } },
      'Sign in',
    ],
    ['a message', 'Elicitation', { message: 'Your name?' }, 'Your name?'],
    ['nothing', 'Elicitation', {}, undefined],
    ['nothing', 'PermissionRequest', {}, undefined],
    ['nothing from another event', 'PostToolUse', { message: 'x' }, undefined],
  ])('reads %s', (_name, event, payload, ask) => {
    expect(blockAsk(event, payload)).toBe(ask);
  });
});
