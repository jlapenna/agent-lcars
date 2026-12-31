export interface HumanDecision {
  ask: string;
  choices: HumanChoice[];
}

export interface HumanChoice {
  kind: 'option' | 'approval';
  label: string;
}

function isSingleLineMarkerComment(trimmedLine: string): boolean {
  return (
    trimmedLine.length >= 7 &&
    trimmedLine.startsWith('<!--') &&
    trimmedLine.endsWith('-->') &&
    !trimmedLine.slice(4, -3).includes('-->')
  );
}

function handoffContentLines(handoff: string, maxLines: number): string[] {
  const lines = handoff.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index]!.trim();
    if (trimmed === '' || isSingleLineMarkerComment(trimmed)) {
      index += 1;
      continue;
    }
    break;
  }
  return lines.slice(index, index + maxLines);
}

function isUnexpandedFileRef(value: string): boolean {
  return /^@(?:\/|\.\/|\.\.\/|~\/)\S*$/.test(value);
}

export function humanAskFromHandoff(handoff?: string): string | undefined {
  if (!handoff) return undefined;
  const firstLine = handoffContentLines(handoff, 1)[0]?.trimStart();
  const ask = firstLine?.match(/^Human ask:[ \t]+(.{1,400})$/i)?.[1]?.trim();
  if (!ask || isUnexpandedFileRef(ask)) return undefined;
  return ask;
}

export function humanDecisionFromHandoff(
  handoff?: string,
): HumanDecision | undefined {
  const ask = humanAskFromHandoff(handoff);
  if (!ask || !handoff) return undefined;
  const choices: HumanDecision['choices'] = [];
  const lines = handoffContentLines(handoff, 6).slice(1);
  for (const line of lines) {
    if (!/^Human (option|approval):/i.test(line)) break;
    const match = line.match(/^Human (option|approval):[ \t]+(.{1,120})$/i);
    const label = match?.[2]?.trim();
    if (!label) return { ask, choices: [] };
    choices.push({
      kind: match?.[1]?.toLowerCase() === 'approval' ? 'approval' : 'option',
      label,
    });
  }
  const valid =
    (choices.length === 1 && choices[0]?.kind === 'approval') ||
    (choices.length >= 2 &&
      choices.length <= 4 &&
      choices.every((choice) => choice.kind === 'option') &&
      new Set(choices.map((choice) => choice.label.toLowerCase())).size ===
        choices.length);
  return { ask, choices: valid ? choices : [] };
}

export function humanDecisionReply(ask: string, choice: HumanChoice): string {
  return `${choice.kind === 'approval' ? 'Approved' : 'Selected'}: ${choice.label}\n\nFor this request: ${ask}`;
}

interface IssueHandoff {
  actionTypes: readonly string[];
  humanDecision?: HumanDecision & { runId: string };
}

export function issueHumanDecision(
  item: IssueHandoff,
): IssueHandoff['humanDecision'] {
  if (!item.actionTypes.includes('needs-human')) return undefined;
  return item.humanDecision;
}

export function issueHumanAsk(item: IssueHandoff): string | undefined {
  return issueHumanDecision(item)?.ask;
}
