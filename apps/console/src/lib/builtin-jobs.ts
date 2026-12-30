import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { DISPATCH_PIPELINES } from '@agent-lcars/dispatch-contracts';
import { parse } from 'yaml';
import { z } from 'zod';

import { jobPoolTarget } from './job-agent-pool';

/** The jobs LCARS ships (docs/repository-jobs.md#built-in-jobs). The Console
 * runs from its own directory; tests may run from the workspace root. */
function directory(): string {
  const local = path.join(/* turbopackIgnore: true */ process.cwd());
  return (
    [
      path.join(local, 'builtin-jobs'),
      path.join(local, 'apps/console/builtin-jobs'),
    ].find((candidate) => existsSync(candidate)) ??
    path.join(local, 'builtin-jobs')
  );
}

export function builtinJobNames(): string[] {
  return readdirSync(directory()).sort();
}

// Normalize legacy overrides before merging them into a built-in.
const pipeline = z.enum(DISPATCH_PIPELINES);
const overrides = z
  .strictObject({
    profile: z.unknown(),
    timeout: z.unknown(),
    maxAttempts: z.unknown(),
  })
  .partial();
const useSchema = z.strictObject({
  version: z.literal(1),
  uses: z.string(),
  description: z.unknown().optional(),
  triggers: z.unknown().optional(),
  execution: z
    .union([
      overrides.extend({ agent: jobPoolTarget }),
      overrides.extend({
        agent: pipeline.optional(),
        fallbackAgents: z.array(pipeline).optional(),
      }),
      overrides
        .extend({
          harness: pipeline.optional(),
          fallbackHarnesses: z.array(pipeline).optional(),
        })
        .transform(({ harness, fallbackHarnesses, ...rest }) => ({
          ...rest,
          ...(harness === undefined ? {} : { agent: harness }),
          ...(fallbackHarnesses === undefined
            ? {}
            : { fallbackAgents: fallbackHarnesses }),
        })),
    ])
    .optional(),
  with: z.record(z.string(), z.string()).default({}),
});

/** The parts of a built-in's own manifest that expansion reads. */
interface BuiltinManifest {
  execution: { agent: string | z.infer<typeof jobPoolTarget> };
  parameters?: { key: string; requirement: string; default?: string }[];
}

/** Expand a manifest that names a built-in job into the ordinary job it stands
 * for, or undefined for a manifest that defines its own. */
export function expandBuiltinJob(
  manifest: unknown,
):
  { name: string; manifest: string; job: unknown; prompt: string } | undefined {
  if (typeof manifest !== 'object' || manifest === null) return undefined;
  if (!('uses' in manifest)) return undefined;
  const use = useSchema.parse(manifest);
  const names = builtinJobNames();
  // Only a listed name reaches the file system.
  if (!names.includes(use.uses))
    throw new Error(
      `Unknown built-in job "${use.uses}"; LCARS has ${names.join(', ')}`,
    );
  const read = (file: string) =>
    readFileSync(path.join(directory(), use.uses, file), 'utf8');
  const text = read('job.yaml');
  const base = parse(text) as BuiltinManifest;
  const declared = base.parameters ?? [];
  const unknown = Object.keys(use.with).find(
    (key) => !declared.some((parameter) => parameter.key === key),
  );
  if (unknown !== undefined)
    throw new Error(
      `Built-in job "${use.uses}" has no parameter "${unknown}"; it takes ${declared.map(({ key }) => key).join(', ')}`,
    );
  const parameters = declared.map((parameter) => {
    if (Object.hasOwn(use.with, parameter.key))
      return { ...parameter, default: use.with[parameter.key] };
    if (parameter.requirement === 'required')
      throw new Error(
        `Built-in job "${use.uses}" needs "${parameter.key}" under with`,
      );
    return parameter;
  });
  // These jobs used Codex before pools. A list-only override (even [])
  // still targets that primary with exactly the supplied alternatives.
  const legacyCodex =
    use.execution &&
    'fallbackAgents' in use.execution &&
    use.execution.agent === undefined &&
    ['ci-times', 'dev-speed', 'session-review'].includes(use.uses);
  return {
    name: use.uses,
    manifest: text,
    prompt: read('prompt.md'),
    job: {
      ...base,
      ...(use.description === undefined
        ? {}
        : { description: use.description }),
      ...(use.triggers === undefined ? {} : { triggers: use.triggers }),
      execution: {
        ...base.execution,
        ...(legacyCodex ? { agent: 'codex' } : {}),
        ...use.execution,
      },
      parameters,
    },
  };
}
