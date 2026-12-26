import { z } from 'zod';

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u);
const label = z.string().trim().min(1).max(70);
export const fieldSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/u),
    label,
    kind: z.enum(['text', 'number', 'date', 'boolean', 'choice', 'multiple']),
    options: z.array(label).min(2).max(10).optional(),
    required: z.boolean().default(false),
  })
  .refine(
    (f) =>
      f.kind === 'choice' || f.kind === 'multiple'
        ? f.options !== undefined &&
          new Set(f.options).size === f.options.length
        : f.options === undefined,
    'Provide unique options for choice and multiple only.',
  );
export type WorkField = z.infer<typeof fieldSchema>;
export const formSchema = z
  .strictObject({
    requestId: key,
    prompt: z.string().trim().min(1).max(500),
    fields: z.array(fieldSchema).min(1).max(8),
  })
  .refine(
    (f) => new Set(f.fields.map((field) => field.id)).size === f.fields.length,
    'Field IDs must be unique.',
  );
export const actionSchema = z.strictObject({
  name: key,
  label,
  primary: z.boolean(),
});
/** One button of a screen. A plain form has a single unnamed submit. */
export type QuestionAction = z.infer<typeof actionSchema>;
const valueSchema = z.union([
  z.string().max(500),
  z.number(),
  z.boolean(),
  z.array(label).max(10),
]);
export const valuesSchema = z.record(key, valueSchema);
export type FormValues = z.infer<typeof valuesSchema>;

export function invalidValue(
  field: WorkField,
  value: FormValues[string],
): boolean {
  switch (field.kind) {
    case 'text':
      return typeof value !== 'string' || !value.trim();
    case 'number':
      return typeof value !== 'number' || !Number.isFinite(value);
    case 'date':
      return !z.iso.date().safeParse(value).success;
    case 'boolean':
      return typeof value !== 'boolean';
    case 'choice':
      return typeof value !== 'string' || !field.options?.includes(value);
    case 'multiple':
      return (
        !Array.isArray(value) ||
        !value.length ||
        new Set(value).size !== value.length ||
        value.some((v) => !field.options?.includes(v))
      );
  }
}

interface AnswerableForm {
  fields: readonly WorkField[];
  actions?: readonly QuestionAction[];
}

/** Whether `action` is one this question offers. A plain form offers none. */
export function offersAction(form: AnswerableForm, action?: string): boolean {
  return form.actions
    ? form.actions.some(({ name }) => name === action)
    : action === undefined;
}

/** The first field whose value does not fit, if any. A screen's required
 * fields bind only its primary button, so a person can decline without them. */
export function invalidField(
  form: AnswerableForm,
  values: FormValues,
  action?: string,
): string | undefined {
  const complete =
    !form.actions ||
    form.actions.some(({ name, primary }) => primary && name === action);
  for (const id of Object.keys(values))
    if (!form.fields.some((f) => f.id === id)) return id;
  for (const f of form.fields) {
    const value = Object.hasOwn(values, f.id) ? values[f.id] : undefined;
    if (value === undefined ? f.required && complete : invalidValue(f, value))
      return f.id;
  }
  return undefined;
}
