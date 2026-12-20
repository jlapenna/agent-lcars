import { ToolbarSelect } from '../console-toolbar';

/** The session archive's Source filter (`source`), on Sessions and Costs. */
export function SessionSourceSelect({ value }: { value?: string }) {
  return (
    <ToolbarSelect
      name="source"
      label="Source"
      value={value ?? ''}
      options={[
        { value: '', label: 'All sources' },
        { value: 'cli', label: 'CLI' },
        { value: 'issue-agent', label: 'Dispatched agent' },
      ]}
    />
  );
}
