import { valuesSchema } from '@agent-lcars/work';
import { Fragment } from 'react';
import { z } from 'zod';

import { ConsoleMarkdown } from '../console-markdown';

const answerSchema = z.strictObject({
  question: z.string().trim().min(1),
  action: z.string().min(1).optional(),
  values: valuesSchema,
});

export function formAnswer(text: string) {
  try {
    const result = answerSchema.safeParse(JSON.parse(text));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function label(value: string) {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_-]/gu, ' ')
    .replace(/^./u, (letter) => letter.toUpperCase());
}

export function HumanReply({ text }: { text: string }) {
  const answer = formAnswer(text);
  if (!answer) return <ConsoleMarkdown>{text}</ConsoleMarkdown>;
  return (
    <div className="form-answer">
      <ConsoleMarkdown hideImages>{answer.question}</ConsoleMarkdown>
      <dl>
        {answer.action && (
          <>
            <dt>Action</dt>
            <dd>{label(answer.action)}</dd>
          </>
        )}
        {Object.entries(answer.values).map(([key, value]) => (
          <Fragment key={key}>
            <dt>{label(key)}</dt>
            <dd>
              {typeof value === 'boolean'
                ? value
                  ? 'Yes'
                  : 'No'
                : Array.isArray(value)
                  ? value.join(', ') || 'None selected'
                  : String(value) || 'No response'}
            </dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}
