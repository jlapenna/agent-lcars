import { formatPacificTime } from './format';

export function PacificTime({ value }: { value: string | null | undefined }) {
  if (!value) return <>Time not reported</>;
  return <time dateTime={value}>{formatPacificTime(value)}</time>;
}
