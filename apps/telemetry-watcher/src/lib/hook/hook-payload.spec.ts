import { describe, expect, it } from 'vitest';

import { MAX_EVENT_DIRECTORIES, parseHookPayload } from './hook-payload';

describe('parseHookPayload', () => {
  it('names every directory of an event, and says when it kept only some', () => {
    const parse = (fields: Record<string, unknown>) =>
      parseHookPayload(
        JSON.stringify({
          hook_event_name: 'Stop',
          session_id: 'abc',
          ...fields,
        }),
      );
    expect(parse({})?.directories).toEqual([]);
    expect(
      parse({ cwd: '/a', workspacePaths: ['/a', '/b', 7, ''] })?.directories,
    ).toEqual(['/a', '/b']);
    const many = parse({
      workspacePaths: Array.from(
        { length: MAX_EVENT_DIRECTORIES + 1 },
        (_, index) => `/w${index}`,
      ),
    });
    expect(many?.directories).toHaveLength(MAX_EVENT_DIRECTORIES);
    expect(many?.directoriesTruncated).toBe(true);
  });

  it('reads the shared fields from a Claude Code payload and ignores bodies', () => {
    const payload = parseHookPayload(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'abc',
        transcript_path: '/t.jsonl',
        cwd: '/w',
        permission_mode: 'bypassPermissions',
        prompt: 'secret body',
      }),
    );
    expect(payload).toEqual({
      hookEventName: 'UserPromptSubmit',
      sessionId: 'abc',
      transcriptPath: '/t.jsonl',
      cwd: '/w',
      directories: ['/w'],
      isSubagent: false,
    });
    expect(JSON.stringify(payload)).not.toContain('secret body');
  });

  it('reads a Codex payload with model and a null transcript path', () => {
    const payload = parseHookPayload(
      JSON.stringify({
        hook_event_name: 'Stop',
        session_id: '01a1284f',
        transcript_path: null,
        cwd: '/w',
        model: 'gpt-6.1-sol',
        turn_id: 't1',
        last_assistant_message: 'body',
      }),
    );
    expect(payload).toMatchObject({
      hookEventName: 'Stop',
      sessionId: '01a1284f',
      model: 'gpt-6.1-sol',
    });
    expect(payload?.transcriptPath).toBeUndefined();
  });

  it('retains documented Codex parent and child identity fields without message bodies', () => {
    const result = parseHookPayload(
      JSON.stringify({
        hook_event_name: 'SubagentStop',
        session_id: 'parent',
        transcript_path: '/parent.jsonl',
        agent_id: 'child',
        agent_transcript_path: '/child.jsonl',
        last_assistant_message: 'private child body',
      }),
    );
    expect(result).toMatchObject({
      sessionId: 'parent',
      transcriptPath: '/parent.jsonl',
      agentId: 'child',
      agentTranscriptPath: '/child.jsonl',
      isSubagent: true,
    });
    expect(JSON.stringify(result)).not.toContain('private child body');
  });

  it('flags subagent payloads and rejects malformed input', () => {
    expect(
      parseHookPayload(
        JSON.stringify({
          hook_event_name: 'Stop',
          session_id: 's',
          agent_id: 'a',
        }),
      )?.isSubagent,
    ).toBe(true);
    expect(parseHookPayload('')).toBeUndefined();
    expect(parseHookPayload('[]')).toBeUndefined();
    expect(
      parseHookPayload(JSON.stringify({ session_id: 's' })),
    ).toBeUndefined();
  });
});
