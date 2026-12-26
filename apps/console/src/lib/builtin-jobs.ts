import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'yaml';
import { z } from 'zod';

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

/** What a repository may write beside `uses`. The expanded job is validated
 * whole by the caller, so overrides are not checked here. */
const useSchema = z.strictObject({
  version: z.literal(1),
  uses: z.string(),
  description: z.unknown().optional(),
  triggers: z.unknown().optional(),
  execution: z
    .strictObject({
      harness: z.unknown(),
      fallbackHarnesses: z.unknown(),
      profile: z.unknown(),
      timeout: z.unknown(),
      maxAttempts: z.unknown(),
    })
    .partial()
    .optional(),
  with: z.record(z.string(), z.string()).default({}),
});

/** The parts of a built-in's own manifest that expansion reads. */
interface BuiltinManifest {
  execution: { harness: string; fallbackHarnesses?: string[] };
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
  const fallbackHarnesses = base.execution.fallbackHarnesses?.filter(
    (harness) => harness !== use.execution?.harness,
  );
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
        ...(fallbackHarnesses ? { fallbackHarnesses } : {}),
        ...use.execution,
      },
      parameters,
    },
  };
}
