// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  createSlackBudget,
  markdownSections,
  markdownToMrkdwn,
  SLACK_SECTION_LIMIT,
  slackToMarkdown,
  splitMrkdwn,
} from './slack-markdown';

describe('slack-markdown', () => {
  it('formats Markdown links, bare HTTPS URLs and CommonMark autolinks', () => {
    expect(
      markdownToMrkdwn(
        [
          'Merged [PR #4476](https://github.com/jlapenna/agent-lcars/pull/4476?a=1&b=2) and [`slack-blocks.ts`](https://github.com/jlapenna/agent-lcars/blob/main/apps/console/src/lib/slack-blocks.ts).',
          'Bare PR: (https://github.com/jlapenna/agent-lcars/pull/4474).',
          'Comment: https://github.com/jlapenna/agent-lcars/issues/4443#issuecomment-99,',
          'Commit: https://github.com/jlapenna/agent-lcars/commit/8c3a09a4e123456',
          'Run: https://github.com/jlapenna/agent-lcars/actions/runs/51364008673',
          'Wiki: https://en.wikipedia.org/wiki/LCARS_(interface).',
          'Autolink: <https://outline.lan.jlapenna.net/doc/summary>.',
        ].join('\n'),
      ),
    ).toBe(
      [
        'Merged <https://github.com/jlapenna/agent-lcars/pull/4476?a=1&amp;b=2|PR #4476> and <https://github.com/jlapenna/agent-lcars/blob/main/apps/console/src/lib/slack-blocks.ts|`slack-blocks.ts`>.',
        'Bare PR: (<https://github.com/jlapenna/agent-lcars/pull/4474|jlapenna/agent-lcars#4474>).',
        'Comment: <https://github.com/jlapenna/agent-lcars/issues/4443#issuecomment-99|jlapenna/agent-lcars#4443 (comment)>,',
        'Commit: <https://github.com/jlapenna/agent-lcars/commit/8c3a09a4e123456|jlapenna/agent-lcars@8c3a09a>',
        'Run: <https://github.com/jlapenna/agent-lcars/actions/runs/51364008673|jlapenna/agent-lcars run #51364008673>',
        'Wiki: <https://en.wikipedia.org/wiki/LCARS_(interface)|en.wikipedia.org/wiki/LCARS_(interface)>.',
        'Autolink: <https://outline.lan.jlapenna.net/doc/summary|outline.lan.jlapenna.net/doc/summary>.',
      ].join('\n'),
    );
  });

  it('keeps a Markdown link intact when its label contains an unmatched backtick', () => {
    expect(markdownToMrkdwn('[Type ` here](https://example.org/help)')).toBe(
      '<https://example.org/help|Type ` here>',
    );
  });

  it('neutralizes Slack broadcasts, raw HTML, unsafe link schemes and spoofed link hosts', () => {
    expect(
      markdownToMrkdwn(
        [
          '<!channel> <!here> <@U12345> <https://evil.example|spoof> <b>html</b>',
          '<!-- attempt-claim:secret -->',
          '[Click](javascript:alert(1)) [Plain](http://example.org) [Creds](https://u:p@example.org/)',
          '[https://lcars.jlapenna.net/work](https://evil.example/phish)',
          '[lcars.jlapenna.net](https://evil.example/lcars.jlapenna.net)',
          '[**lcars.jlapenna.net**](https://evil.example/phish)',
          '[`lcars.jlapenna.net`](https://evil.example/phish)',
          '[lcars\\.jlapenna\\.net](https://evil.example/phish)',
        ].join('\n'),
      ),
    ).toBe(
      [
        '&lt;!channel&gt; &lt;!here&gt; &lt;@U12345&gt; &lt;https://evil.example|spoof&gt; &lt;b&gt;html&lt;/b&gt;',
        'Click Plain Creds',
        '<https://evil.example/phish|https://lcars.jlapenna.net/work (evil.example)>',
        '<https://evil.example/lcars.jlapenna.net|lcars.jlapenna.net (evil.example)>',
        '<https://evil.example/phish|*lcars.jlapenna.net* (evil.example)>',
        '<https://evil.example/phish|`lcars.jlapenna.net` (evil.example)>',
        '<https://evil.example/phish|lcars.jlapenna.net (evil.example)>',
      ].join('\n'),
    );
  });

  it('converts headings, lists, checklists, quotes, emphasis and code without mangling identifiers', () => {
    expect(
      markdownToMrkdwn(
        [
          '## Release summary',
          '- [x] **Updated** `slack_work_handler` in foo_bar_baz',
          '- [ ] *Verify* ~~legacy~~ path',
          '> Quoted https://example.org/notes',
          '```ts',
          'const x = "<!channel>"; // https://example.org/not-a-link',
          '```',
        ].join('\n'),
      ),
    ).toBe(
      [
        '*Release summary*',
        '☑ *Updated* `slack_work_handler` in foo_bar_baz',
        '☐ _Verify_ ~legacy~ path',
        '&gt; Quoted <https://example.org/notes|example.org/notes>',
        '```',
        'const x = "&lt;!channel&gt;"; // https://example.org/not-a-link',
        '```',
      ].join('\n'),
    );
  });

  it('splits long sections without cutting inside Slack links or code fences', () => {
    const link = '<https://example.org/report|View report>';
    const padded = 'a'.repeat(SLACK_SECTION_LIMIT - 20) + ' ' + link;
    const parts = splitMrkdwn(padded);
    expect(parts).toHaveLength(2);
    expect(parts.every((p) => p.length <= SLACK_SECTION_LIMIT)).toBe(true);
    expect(parts[1]).toContain(link);

    const code = '```ts\n' + 'const line = 1;\n'.repeat(300) + '```';
    const budget = createSlackBudget(4_500);
    const sections = markdownSections(code, budget) as {
      text: { text: string };
    }[];
    expect(budget.truncated).toBe(true);
    for (const s of sections) {
      expect(s.text.text.length).toBeLessThanOrEqual(SLACK_SECTION_LIMIT);
      expect(s.text.text.startsWith('```\n')).toBe(true);
      expect(s.text.text.endsWith('\n```')).toBe(true);
    }

    // Breaking right before a closing ``` must not invert fence parity on trailing prose.
    const boundaryFence =
      '```\n' + 'a'.repeat(2991) + '\n```\n' + 'Normal prose '.repeat(260);
    const boundaryParts = splitMrkdwn(boundaryFence);
    expect(boundaryParts[0]?.startsWith('```\n')).toBe(true);
    expect(boundaryParts[0]?.endsWith('\n```')).toBe(true);
    expect(boundaryParts[1]?.startsWith('```')).toBe(false);
    for (const part of boundaryParts) {
      const fenceLines = part.split('\n').filter((line) => line === '```');
      expect(fenceLines.length % 2).toBe(0);
    }

    // Escaped backticks and inline triple-backtick spans never open a raw Slack code fence.
    expect(markdownToMrkdwn('\\`\\`\\`not a fence')).not.toContain('```');
    expect(
      markdownToMrkdwn('```npm test``` passes now.\nNext line stays prose.'),
    ).toBe('`npm test` passes now.\nNext line stays prose.');
    expect(markdownToMrkdwn('`` `quoted` `` and ```unclosed ``ok``')).toBe(
      '`ʼquotedʼ` and `\u200b``unclosed `ok`',
    );

    // Tiny budget truncating on a fence boundary emits no partial `` marker.
    expect(
      markdownSections('```\nconst x = 1;\n```', createSlackBudget(6)),
    ).toEqual([]);
  });

  it('normalizes inbound Slack wire links, auto-linked filenames and entities to Markdown', () => {
    expect(
      slackToMarkdown(
        [
          'Fix <https://github.com/jlapenna/agent-lcars/pull/4480?a=1&amp;b=2|PR [4480]\\> &amp; check <http://slack-blocks.ts|slack-blocks.ts> in <#C0CUWN99DEZ|agent-lcars>.',
          'Bare: <https://lcars.jlapenna.net/work/01J5> and <https://example.org/docs|example.org/docs/>.',
          'Inline `a &lt; b &amp;&amp; <https://literal.test|stay>` and ```npm test``` &gt; 0.',
          '```\nif (x &lt; 1 &amp;&amp; y &gt; 2) {\n  // <https://literal.test|keep>\n}\n```',
          'Double-encoded entity stays safe: &amp;lt;script&amp;gt;',
        ].join('\n'),
      ),
    ).toBe(
      [
        'Fix [PR \\[4480\\]\\\\](https://github.com/jlapenna/agent-lcars/pull/4480?a=1&b=2) & check slack-blocks.ts in #agent-lcars.',
        'Bare: https://lcars.jlapenna.net/work/01J5 and https://example.org/docs.',
        'Inline `a < b && <https://literal.test|stay>` and ```npm test``` > 0.',
        '```\nif (x < 1 && y > 2) {\n  // <https://literal.test|keep>\n}\n```',
        'Double-encoded entity stays safe: &lt;script&gt;',
      ].join('\n'),
    );
  });
});
