import { ConsoleMarkdown } from '../console-markdown';
import { FormAnswer, formAnswer } from '../form-answer';

export function HumanReply({
  text,
  showOriginal = false,
}: {
  text: string;
  showOriginal?: boolean;
}) {
  const answer = formAnswer(text);
  if (!answer) return <ConsoleMarkdown>{text}</ConsoleMarkdown>;
  return (
    <>
      <FormAnswer answer={answer}>
        <ConsoleMarkdown hideImages>{answer.question}</ConsoleMarkdown>
      </FormAnswer>
      {showOriginal && (
        <details className="form-answer__original">
          <summary>Original reply</summary>
          <pre>{text}</pre>
        </details>
      )}
    </>
  );
}
