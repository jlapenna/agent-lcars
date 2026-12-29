import {
  isDispatchPipeline,
  serializedJsonBytes,
} from '@agent-lcars/dispatch-contracts';
import { WORK_TITLE_MAX, workflowPlanSchema } from '@agent-lcars/work';
import { z } from 'zod';

export interface AgentChoice {
  name: string;
  description: string;
  labels: string[];
}
export interface DirectoryEntry {
  repo: string;
  agents: AgentChoice[];
}
const text = z.string().trim().min(1);
const key = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/u);
const title = text.max(WORK_TITLE_MAX);
const proposalSchema = z.strictObject({
  version: z.literal(1),
  title,
  assumptions: z.array(text),
  questions: z.array(text),
  tasks: z
    .array(
      z.strictObject({
        key,
        title,
        description: text,
        acceptance: z.array(text).min(1),
        needs: z.array(key).max(23),
        agent: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
      }),
    )
    .min(1)
    .max(24),
});
export type Proposal = z.infer<typeof proposalSchema>;

/** Accept only data. The controller supplies destination and implementation authority. */
export function readProposal(source: string): Proposal {
  if (new TextEncoder().encode(source).length > 131072)
    throw new Error('Proposal exceeds 128 KiB');
  const proposal = proposalSchema.parse(JSON.parse(source));
  if (serializedJsonBytes(proposal) > 131072)
    throw new Error('Proposal exceeds 128 KiB');
  const keys = new Set(proposal.tasks.map((t) => t.key));
  if (keys.size !== proposal.tasks.length)
    throw new Error('Each task needs a unique key');
  return proposal;
}

export function proposedWorkflow(
  proposal: Proposal,
  destination: DirectoryEntry,
  implement: ReadonlySet<string>,
) {
  const { repo, agents } = destination;
  return workflowPlanSchema.parse({
    title: proposal.title,
    steps: proposal.tasks.map((task) => {
      const { key, needs, title, agent } = task;
      if (!agents.some((choice) => choice.name === agent))
        throw new Error('Select an available agent for ' + key);
      const description =
        task.description +
        '\n\nAcceptance checks\n' +
        task.acceptance.map((check) => '- ' + check).join('\n');
      if (
        !task.description.trim() ||
        !title.trim() ||
        !task.acceptance.every((check) => check.trim())
      )
        throw new Error(
          'Complete the title, description and acceptance checks for ' + key,
        );
      if (implement.has(key)) {
        if (!isDispatchPipeline(agent))
          throw new Error('Implementation requires a coding agent');
        return {
          key,
          needs,
          spec: { title, description, pipeline: agent, target: { repo } },
        };
      }
      return { key, needs, agent, prompt: { repo, title, description } };
    }),
  });
}
